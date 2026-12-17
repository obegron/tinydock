/*
 * tdwarm: warm connections for snapshotted database servers.
 *
 * PostgreSQL starts a new backend process for every connection. Under CPU
 * emulation that costs ~170 ms. tdwarm runs next to the server, opens
 * backends ahead of time ("warming"), and is captured in the snapshot with
 * them. A restored VM then hands each new client an already-started backend.
 *
 * Clients see the same protocol as a direct connection:
 *   - tdwarm authenticates the client itself with SCRAM-SHA-256, using the
 *     role's stored verifier and the pg_hba.conf rule the server would apply.
 *   - It then gives the client a backend that was started with byte-for-byte
 *     the same startup packet and has never been used, or opens one now.
 *     Every backend serves exactly one client, so session state, startup
 *     parameters, RESET ALL and cancel keys behave as usual.
 *   - Anything it cannot reproduce exactly (SSL, GSS, other auth methods,
 *     unknown roles, replication, newer protocol versions) is forwarded
 *     unchanged to the server's non-loopback address, so the server's own
 *     rules apply.
 * Warm backends are opened over loopback, which must use "trust" (the
 * official image's default). Backends see 127.0.0.1 as their client address.
 *
 *   tdwarm serve --listen 0.0.0.0:6432 --control /tmp/tdwarm.sock
 *                [--upstream 127.0.0.1:5432] [--external IP:PORT]
 *                [--netns /proc/PID/ns/net] [--port-file PATH] [--learn]
 *   tdwarm ctl /tmp/tdwarm.sock "warm 4" | "learn off" | "stats"
 *   tdwarm selftest
 *
 * With --learn, tdwarm records the startup packet of each client (forwarding
 * the connection unchanged). "warm N" then opens N idle backends for every
 * recorded packet.
 *
 * In Tinydock, tdwarm runs in the guest. It binds its listener in the guest's
 * network namespace, then joins the database container's namespace (--netns)
 * so that "loopback" and the forwarding address are the container's own.
 * Port 0 picks a free port; --port-file reports it once it is listening.
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <ifaddrs.h>
#include <sched.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/random.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#define MAX_STARTUP 10000
#define MAX_MESSAGE (1 << 20)
#define MAX_KEYS 16

/* ---------------------------------------------------------------- SHA-256 */

typedef struct {
  uint32_t h[8];
  uint64_t bytes;
  uint8_t buf[64];
  size_t n;
} sha256_ctx;

static const uint32_t K256[64] = {
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
};

#define ROR(x, n) (((x) >> (n)) | ((x) << (32 - (n))))

static void sha256_block(sha256_ctx *c, const uint8_t *p) {
  uint32_t w[64], a, b, d, e, f, g, h, cc;
  for (int i = 0; i < 16; i++)
    w[i] = (uint32_t)p[4 * i] << 24 | (uint32_t)p[4 * i + 1] << 16 | (uint32_t)p[4 * i + 2] << 8 | p[4 * i + 3];
  for (int i = 16; i < 64; i++) {
    uint32_t s0 = ROR(w[i - 15], 7) ^ ROR(w[i - 15], 18) ^ (w[i - 15] >> 3);
    uint32_t s1 = ROR(w[i - 2], 17) ^ ROR(w[i - 2], 19) ^ (w[i - 2] >> 10);
    w[i] = w[i - 16] + s0 + w[i - 7] + s1;
  }
  a = c->h[0]; b = c->h[1]; cc = c->h[2]; d = c->h[3];
  e = c->h[4]; f = c->h[5]; g = c->h[6]; h = c->h[7];
  for (int i = 0; i < 64; i++) {
    uint32_t t1 = h + (ROR(e, 6) ^ ROR(e, 11) ^ ROR(e, 25)) + ((e & f) ^ (~e & g)) + K256[i] + w[i];
    uint32_t t2 = (ROR(a, 2) ^ ROR(a, 13) ^ ROR(a, 22)) + ((a & b) ^ (a & cc) ^ (b & cc));
    h = g; g = f; f = e; e = d + t1; d = cc; cc = b; b = a; a = t1 + t2;
  }
  c->h[0] += a; c->h[1] += b; c->h[2] += cc; c->h[3] += d;
  c->h[4] += e; c->h[5] += f; c->h[6] += g; c->h[7] += h;
}

static void sha256_init(sha256_ctx *c) {
  static const uint32_t iv[8] = {0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
                                 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19};
  memcpy(c->h, iv, sizeof iv);
  c->bytes = 0;
  c->n = 0;
}

static void sha256_update(sha256_ctx *c, const void *data, size_t len) {
  const uint8_t *p = data;
  c->bytes += len;
  while (len) {
    size_t take = 64 - c->n < len ? 64 - c->n : len;
    memcpy(c->buf + c->n, p, take);
    c->n += take; p += take; len -= take;
    if (c->n == 64) { sha256_block(c, c->buf); c->n = 0; }
  }
}

static void sha256_final(sha256_ctx *c, uint8_t out[32]) {
  uint64_t bits = c->bytes * 8;
  uint8_t pad = 0x80, zero = 0, len[8];
  sha256_update(c, &pad, 1);
  while (c->n != 56) sha256_update(c, &zero, 1);
  for (int i = 0; i < 8; i++) len[i] = (uint8_t)(bits >> (56 - 8 * i));
  sha256_update(c, len, 8);
  for (int i = 0; i < 8; i++) {
    out[4 * i] = (uint8_t)(c->h[i] >> 24); out[4 * i + 1] = (uint8_t)(c->h[i] >> 16);
    out[4 * i + 2] = (uint8_t)(c->h[i] >> 8); out[4 * i + 3] = (uint8_t)c->h[i];
  }
}

static void sha256(const void *data, size_t len, uint8_t out[32]) {
  sha256_ctx c;
  sha256_init(&c);
  sha256_update(&c, data, len);
  sha256_final(&c, out);
}

static void hmac_sha256(const uint8_t *key, size_t klen, const void *msg, size_t mlen, uint8_t out[32]) {
  uint8_t k[64] = {0}, ipad[64], opad[64], inner[32];
  if (klen > 64) sha256(key, klen, k); else memcpy(k, key, klen);
  for (int i = 0; i < 64; i++) { ipad[i] = k[i] ^ 0x36; opad[i] = k[i] ^ 0x5c; }
  sha256_ctx c;
  sha256_init(&c); sha256_update(&c, ipad, 64); sha256_update(&c, msg, mlen); sha256_final(&c, inner);
  sha256_init(&c); sha256_update(&c, opad, 64); sha256_update(&c, inner, 32); sha256_final(&c, out);
}

/* ----------------------------------------------------------------- base64 */

static const char B64[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static void b64enc(const uint8_t *in, size_t n, char *out) {
  size_t o = 0;
  for (size_t i = 0; i < n; i += 3) {
    uint32_t v = (uint32_t)in[i] << 16 | (i + 1 < n ? (uint32_t)in[i + 1] << 8 : 0) | (i + 2 < n ? in[i + 2] : 0);
    out[o++] = B64[v >> 18 & 63];
    out[o++] = B64[v >> 12 & 63];
    out[o++] = i + 1 < n ? B64[v >> 6 & 63] : '=';
    out[o++] = i + 2 < n ? B64[v & 63] : '=';
  }
  out[o] = 0;
}

/* Returns the decoded length, or -1 if the input is not valid base64. */
static long b64dec(const char *in, size_t n, uint8_t *out, size_t cap) {
  if (n % 4) return -1;
  size_t o = 0;
  for (size_t i = 0; i < n; i += 4) {
    int v[4];
    for (int j = 0; j < 4; j++) {
      const char *p = in[i + j] == '=' ? NULL : memchr(B64, in[i + j], 64);
      if (in[i + j] == '=' && i + 4 == n && j >= 2) v[j] = -1;
      else if (!p || !in[i + j]) return -1;
      else v[j] = (int)(p - B64);
    }
    if (v[2] < 0 && v[3] >= 0) return -1;
    uint32_t x = (uint32_t)v[0] << 18 | (uint32_t)v[1] << 12 | (uint32_t)(v[2] < 0 ? 0 : v[2]) << 6 | (uint32_t)(v[3] < 0 ? 0 : v[3]);
    size_t take = v[2] < 0 ? 1 : v[3] < 0 ? 2 : 3;
    if (o + take > cap) return -1;
    out[o++] = (uint8_t)(x >> 16);
    if (take > 1) out[o++] = (uint8_t)(x >> 8);
    if (take > 2) out[o++] = (uint8_t)x;
  }
  return (long)o;
}

/* ------------------------------------------------------------- buffers/IO */

typedef struct {
  uint8_t *p;
  size_t n, cap;
} buf_t;

static void buf_put(buf_t *b, const void *data, size_t n) {
  if (b->n + n > b->cap) {
    size_t cap = b->cap ? b->cap * 2 : 256;
    while (cap < b->n + n) cap *= 2;
    uint8_t *p = realloc(b->p, cap);
    if (!p) abort();
    b->p = p;
    b->cap = cap;
  }
  memcpy(b->p + b->n, data, n);
  b->n += n;
}

static void buf_u8(buf_t *b, uint8_t v) { buf_put(b, &v, 1); }
static void buf_u32(buf_t *b, uint32_t v) {
  uint8_t x[4] = {(uint8_t)(v >> 24), (uint8_t)(v >> 16), (uint8_t)(v >> 8), (uint8_t)v};
  buf_put(b, x, 4);
}
static void buf_str(buf_t *b, const char *s) { buf_put(b, s, strlen(s) + 1); }
static void buf_free(buf_t *b) { free(b->p); b->p = NULL; b->n = b->cap = 0; }

static uint32_t be32(const uint8_t *p) {
  return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3];
}

/* Begins a typed protocol message; msg_end() fills in its length. */
static size_t msg_begin(buf_t *b, char type) {
  buf_u8(b, (uint8_t)type);
  size_t at = b->n;
  buf_u32(b, 0);
  return at;
}

static void msg_end(buf_t *b, size_t at) {
  uint32_t len = (uint32_t)(b->n - at);
  b->p[at] = (uint8_t)(len >> 24); b->p[at + 1] = (uint8_t)(len >> 16);
  b->p[at + 2] = (uint8_t)(len >> 8); b->p[at + 3] = (uint8_t)len;
}

static int read_full(int fd, void *data, size_t n) {
  uint8_t *p = data;
  while (n) {
    ssize_t r = read(fd, p, n);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) return -1;
    p += r; n -= (size_t)r;
  }
  return 0;
}

static int write_full(int fd, const void *data, size_t n) {
  const uint8_t *p = data;
  while (n) {
    ssize_t r = send(fd, p, n, MSG_NOSIGNAL);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0) return -1;
    p += r; n -= (size_t)r;
  }
  return 0;
}

/* Reads one typed message into *raw (type byte, length and body). */
static int read_message(int fd, buf_t *raw) {
  uint8_t head[5];
  if (read_full(fd, head, 5)) return -1;
  uint32_t len = be32(head + 1);
  if (len < 4 || len > MAX_MESSAGE) return -1;
  raw->n = 0;
  buf_put(raw, head, 5);
  if (len > 4) {
    uint8_t *tmp = malloc(len - 4);
    if (!tmp) return -1;
    int rc = read_full(fd, tmp, len - 4);
    if (!rc) buf_put(raw, tmp, len - 4);
    free(tmp);
    if (rc) return -1;
  }
  return 0;
}

static void logf_(const char *fmt, ...) {
  va_list ap;
  va_start(ap, fmt);
  fprintf(stderr, "tdwarm: ");
  vfprintf(stderr, fmt, ap);
  fputc('\n', stderr);
  va_end(ap);
}

/* ------------------------------------------------------------------ state */

typedef struct backend {
  int fd;
  buf_t pre;  /* messages before AuthenticationOk (NegotiateProtocolVersion) */
  buf_t post; /* messages after AuthenticationOk, through ReadyForQuery */
  int failed; /* post ends with the backend's ErrorResponse */
  struct backend *next;
} backend_t;

typedef struct {
  uint8_t *packet; /* startup packet including its length word */
  uint32_t len;
  char user[128], database[128];
  int plain;       /* protocol 3.0 without _pq_ options or replication */
  backend_t *idle;
  int idle_count;
} key_t_;

typedef struct {
  char name[128];
  int iterations;
  uint8_t salt[64];
  size_t salt_len;
  uint8_t stored_key[32], server_key[32];
} role_t;

typedef struct {
  int local;       /* "local" rule (Unix socket); never matches TCP */
  int ssl_only;    /* "hostssl" */
  int gss_only;    /* "hostgssenc" */
  char **databases, **users;
  int ndatabases, nusers;
  int addr_kind;   /* 0 all, 1 IPv4 network, 2 cannot evaluate */
  uint32_t addr, mask;
  char method[32];
} hba_rule_t;

static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
static key_t_ keys[MAX_KEYS];
static int nkeys;
static role_t roles[MAX_KEYS];
static int nroles;
static hba_rule_t *rules;
static int nrules, hba_loaded;
static int ssl_off = -1;
static int learning;
static struct sockaddr_in upstream, external;
static unsigned long stat_warm, stat_opened, stat_forwarded, stat_rejected;

/* ------------------------------------------------------------ connections */

static int connect_to(const struct sockaddr_in *addr) {
  int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return -1;
  int one = 1;
  setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
  if (connect(fd, (const struct sockaddr *)addr, sizeof *addr)) {
    close(fd);
    return -1;
  }
  return fd;
}

struct pump { int from, to; };

static void *pump_thread(void *arg) {
  struct pump *p = arg;
  uint8_t data[65536];
  for (;;) {
    ssize_t r = read(p->from, data, sizeof data);
    if (r < 0 && errno == EINTR) continue;
    if (r <= 0 || write_full(p->to, data, (size_t)r)) break;
  }
  shutdown(p->to, SHUT_WR);
  return NULL;
}

/* Copies both directions until both sides finish, then closes both. */
static void splice_close(int a, int b) {
  struct pump back = {b, a}, forward = {a, b};
  pthread_t t;
  pthread_attr_t attr;
  pthread_attr_init(&attr);
  pthread_attr_setstacksize(&attr, 128 * 1024);
  if (pthread_create(&t, &attr, pump_thread, &back) == 0) {
    pump_thread(&forward);
    pthread_join(t, NULL);
  }
  pthread_attr_destroy(&attr);
  close(a);
  close(b);
}

/* Forwards a connection unchanged, starting with bytes already read. */
static void forward_raw(int client, const struct sockaddr_in *to, const uint8_t *sent, size_t n) {
  int up = connect_to(to);
  __atomic_add_fetch(&stat_forwarded, 1, __ATOMIC_RELAXED);
  if (up < 0 || (n && write_full(up, sent, n))) {
    if (up >= 0) close(up);
    close(client);
    return;
  }
  splice_close(client, up);
}

/* Starts a backend with a startup packet over the trusted upstream. On
 * success, b->post ends with ReadyForQuery or an ErrorResponse from the
 * backend's initialization (such as a missing database). */
static int open_backend(const uint8_t *packet, uint32_t len, backend_t *b) {
  memset(b, 0, sizeof *b);
  b->fd = connect_to(&upstream);
  if (b->fd < 0) return -1;
  buf_t raw = {0};
  int authed = 0, rc = -1;
  if (write_full(b->fd, packet, len)) goto out;
  while (!read_message(b->fd, &raw)) {
    char type = (char)raw.p[0];
    if (!authed) {
      if (type == 'R' && raw.n >= 9 && be32(raw.p + 5) == 0) { authed = 1; continue; }
      if (type == 'v') { buf_put(&b->pre, raw.p, raw.n); continue; }
      break; /* an auth request or error: the upstream is not "trust" */
    }
    buf_put(&b->post, raw.p, raw.n);
    if (type == 'Z' || type == 'E') { b->failed = type == 'E'; rc = 0; break; }
  }
out:
  buf_free(&raw);
  if (rc) {
    close(b->fd);
    buf_free(&b->pre);
    buf_free(&b->post);
    b->fd = -1;
  }
  return rc;
}

static void backend_free(backend_t *b) {
  if (b->fd >= 0) close(b->fd);
  buf_free(&b->pre);
  buf_free(&b->post);
  free(b);
}

/* Runs one simple query on an open backend. Calls row() per DataRow with
 * the column values (NULL for SQL NULL). Returns -1 on any error. */
static int simple_query(int fd, const char *sql, void (*row)(char **cols, int n, void *ctx), void *ctx) {
  buf_t q = {0}, raw = {0};
  size_t at = msg_begin(&q, 'Q');
  buf_str(&q, sql);
  msg_end(&q, at);
  int rc = write_full(fd, q.p, q.n) ? -1 : 0, failed = 0;
  buf_free(&q);
  while (!rc && !read_message(fd, &raw)) {
    char type = (char)raw.p[0];
    if (type == 'E') failed = 1;
    if (type == 'D' && row && raw.n >= 7) {
      int n = raw.p[5] << 8 | raw.p[6], ok = 1;
      char **cols = calloc((size_t)n, sizeof *cols);
      size_t off = 7;
      for (int i = 0; i < n && ok; i++) {
        if (off + 4 > raw.n) { ok = 0; break; }
        int32_t l = (int32_t)be32(raw.p + off);
        off += 4;
        if (l < 0) continue;
        if (off + (size_t)l > raw.n) { ok = 0; break; }
        cols[i] = strndup((char *)raw.p + off, (size_t)l);
        off += (size_t)l;
      }
      if (ok) row(cols, n, ctx); else failed = 1;
      for (int i = 0; i < n; i++) free(cols[i]);
      free(cols);
    }
    if (type == 'Z') { buf_free(&raw); return failed ? -1 : 0; }
  }
  buf_free(&raw);
  return -1;
}

/* ---------------------------------------------------------- startup parse */

static int parse_startup(const uint8_t *p, uint32_t len, key_t_ *k) {
  memset(k, 0, sizeof *k);
  uint32_t version = be32(p + 4);
  if (version >> 16 != 3) return -1;
  k->plain = version == 196608;
  size_t off = 8;
  while (off < len && p[off]) {
    const char *name = (const char *)p + off;
    size_t nl = strnlen(name, len - off);
    if (off + nl + 1 >= len) return -1;
    const char *value = name + nl + 1;
    size_t vl = strnlen(value, len - off - nl - 1);
    if (off + nl + 1 + vl + 1 > len) return -1;
    if (!strcmp(name, "user")) snprintf(k->user, sizeof k->user, "%s", value);
    else if (!strcmp(name, "database")) snprintf(k->database, sizeof k->database, "%s", value);
    else if (!strcmp(name, "replication") || !strncmp(name, "_pq_.", 5)) k->plain = 0;
    off += nl + 1 + vl + 1;
  }
  if (!k->user[0]) return -1;
  if (!k->database[0]) snprintf(k->database, sizeof k->database, "%s", k->user);
  return 0;
}

static key_t_ *find_key(const uint8_t *packet, uint32_t len) {
  for (int i = 0; i < nkeys; i++)
    if (keys[i].len == len && !memcmp(keys[i].packet, packet, len)) return &keys[i];
  return NULL;
}

static role_t *find_role(const char *name) {
  for (int i = 0; i < nroles; i++)
    if (!strcmp(roles[i].name, name)) return &roles[i];
  return NULL;
}

/* ---------------------------------------------------------------- pg_hba */

/* Returns the auth method of the first pg_hba.conf rule matching a TCP
 * connection without SSL or GSS, "unknown" if a rule cannot be evaluated
 * here, or "reject" if none matches (as the server would). */
static const char *hba_method(uint32_t addr, const char *database, const char *user) {
  if (!hba_loaded) return "unknown";
  for (int i = 0; i < nrules; i++) {
    hba_rule_t *r = &rules[i];
    if (r->local || r->ssl_only || r->gss_only) continue;
    int db_ok = 0, user_ok = 0;
    for (int j = 0; j < r->ndatabases; j++) {
      const char *d = r->databases[j];
      if (!strcmp(d, "all") || !strcmp(d, database) || (!strcmp(d, "sameuser") && !strcmp(database, user))) db_ok = 1;
      else if (!strcmp(d, "samerole") || !strcmp(d, "samegroup") || d[0] == '@') return "unknown";
    }
    for (int j = 0; j < r->nusers; j++) {
      const char *u = r->users[j];
      if (!strcmp(u, "all") || !strcmp(u, user)) user_ok = 1;
      else if (u[0] == '+' || u[0] == '@') return "unknown";
    }
    if (!db_ok || !user_ok) continue;
    if (r->addr_kind == 2) return "unknown";
    if (r->addr_kind == 1 && (addr & r->mask) != (r->addr & r->mask)) continue;
    return r->method;
  }
  return "reject";
}

static char **split_list(const char *s, int *n) {
  *n = 0;
  if (!s || !*s) return NULL;
  char **out = NULL;
  const char *p = s;
  for (;;) {
    const char *end = strchr(p, '\x1f');
    size_t l = end ? (size_t)(end - p) : strlen(p);
    out = realloc(out, sizeof *out * (size_t)(*n + 1));
    out[(*n)++] = strndup(p, l);
    if (!end) break;
    p = end + 1;
  }
  return out;
}

struct hba_load { hba_rule_t *rules; int n, bad; };

static void hba_row(char **c, int n, void *ctx) {
  struct hba_load *h = ctx;
  if (n < 8) { h->bad = 1; return; }
  if (c[7] && c[7][0]) { h->bad = 1; return; } /* a rule the server could not parse */
  h->rules = realloc(h->rules, sizeof *h->rules * (size_t)(h->n + 1));
  hba_rule_t *r = &h->rules[h->n++];
  memset(r, 0, sizeof *r);
  const char *type = c[0] ? c[0] : "";
  r->local = !strcmp(type, "local");
  r->ssl_only = !strcmp(type, "hostssl");
  r->gss_only = !strcmp(type, "hostgssenc");
  r->databases = split_list(c[1], &r->ndatabases);
  r->users = split_list(c[2], &r->nusers);
  const char *address = c[3] ? c[3] : "", *mask = c[4] ? c[4] : "";
  struct in_addr a, m;
  if (r->local) r->addr_kind = 0;
  else if (!strcmp(address, "all")) r->addr_kind = 0;
  else if (inet_pton(AF_INET, address, &a) == 1 && inet_pton(AF_INET, mask, &m) == 1) {
    r->addr_kind = 1;
    r->addr = ntohl(a.s_addr);
    r->mask = ntohl(m.s_addr);
  } else if (strchr(address, ':')) {
    r->local = 1; /* an IPv6 rule never matches an IPv4 client: skip it */
  } else r->addr_kind = 2; /* samehost, samenet or a host name */
  snprintf(r->method, sizeof r->method, "%s", c[6] ? c[6] : "");
}

static void ssl_row(char **c, int n, void *ctx) {
  (void)ctx;
  if (n >= 1 && c[0]) ssl_off = strcmp(c[0], "off") == 0;
}

struct role_load { role_t role; int found; };

static void role_row(char **c, int n, void *ctx) {
  struct role_load *rl = ctx;
  if (n < 1 || !c[0]) return;
  /* SCRAM-SHA-256$<iterations>:<salt>$<StoredKey>:<ServerKey> */
  char *v = c[0];
  if (strncmp(v, "SCRAM-SHA-256$", 14)) return;
  char *iter = v + 14, *salt = strchr(iter, ':'), *keys_ = salt ? strchr(salt, '$') : NULL;
  char *server = keys_ ? strchr(keys_, ':') : NULL;
  if (!salt || !keys_ || !server) return;
  rl->role.iterations = atoi(iter);
  long sl = b64dec(salt + 1, (size_t)(keys_ - salt - 1), rl->role.salt, sizeof rl->role.salt);
  uint8_t tmp[64];
  long kl = b64dec(keys_ + 1, (size_t)(server - keys_ - 1), tmp, sizeof tmp);
  if (sl <= 0 || kl != 32 || rl->role.iterations <= 0) return;
  memcpy(rl->role.stored_key, tmp, 32);
  if (b64dec(server + 1, strlen(server + 1), tmp, sizeof tmp) != 32) return;
  memcpy(rl->role.server_key, tmp, 32);
  rl->role.salt_len = (size_t)sl;
  rl->found = 1;
}

/* ------------------------------------------------------------------ warm */

/* Loads the role verifier, SSL setting and pg_hba rules through a backend
 * started with the key's packet, then opens backends until n are idle. */
static int warm_key(key_t_ *k, int n, char *msg, size_t msglen) {
  backend_t admin;
  if (open_backend(k->packet, k->len, &admin) || admin.failed) {
    if (admin.fd >= 0) { close(admin.fd); buf_free(&admin.pre); buf_free(&admin.post); }
    snprintf(msg, msglen, "cannot open a trusted backend for user %s database %s", k->user, k->database);
    return -1;
  }
  struct role_load rl = {0};
  struct hba_load hl = {0};
  snprintf(rl.role.name, sizeof rl.role.name, "%s", k->user);
  int rc = simple_query(admin.fd, "SELECT rolpassword FROM pg_authid WHERE rolname = current_user", role_row, &rl);
  if (!rc) rc = simple_query(admin.fd, "SHOW ssl", ssl_row, NULL);
  if (!rc) rc = simple_query(admin.fd,
    "SELECT type, array_to_string(database, E'\\x1f'), array_to_string(user_name, E'\\x1f'), "
    "coalesce(address, ''), coalesce(netmask, ''), line_number, auth_method, coalesce(error, '') "
    "FROM pg_hba_file_rules ORDER BY line_number", hba_row, &hl);
  write_full(admin.fd, "X\0\0\0\4", 5);
  close(admin.fd);
  buf_free(&admin.pre);
  buf_free(&admin.post);
  if (rc || hl.bad) {
    snprintf(msg, msglen, "cannot read pg_authid, ssl or pg_hba_file_rules as %s (needs superuser)", k->user);
    return -1;
  }
  pthread_mutex_lock(&mu);
  rules = hl.rules; /* superseded rule sets are kept: threads may be reading them */
  nrules = hl.n;
  hba_loaded = 1;
  if (rl.found && !find_role(k->user) && nroles < MAX_KEYS) roles[nroles++] = rl.role;
  pthread_mutex_unlock(&mu);
  if (!rl.found) {
    snprintf(msg, msglen, "role %s has no SCRAM-SHA-256 password; connections are forwarded", k->user);
    return -1;
  }
  int opened = 0;
  for (;;) {
    pthread_mutex_lock(&mu);
    int have = k->idle_count;
    pthread_mutex_unlock(&mu);
    if (have >= n) break;
    backend_t *b = malloc(sizeof *b);
    if (!b || open_backend(k->packet, k->len, b)) { free(b); break; }
    if (b->failed) { backend_free(b); break; }
    pthread_mutex_lock(&mu);
    b->next = k->idle;
    k->idle = b;
    k->idle_count++;
    pthread_mutex_unlock(&mu);
    opened++;
  }
  snprintf(msg, msglen, "user=%s database=%s idle=%d opened=%d", k->user, k->database, k->idle_count, opened);
  return k->idle_count >= n ? 0 : -1;
}

/* -------------------------------------------------------------- SCRAM/auth */

static void send_error(int fd, const char *code, const char *text) {
  buf_t b = {0};
  size_t at = msg_begin(&b, 'E');
  buf_u8(&b, 'S'); buf_str(&b, "FATAL");
  buf_u8(&b, 'V'); buf_str(&b, "FATAL");
  buf_u8(&b, 'C'); buf_str(&b, code);
  buf_u8(&b, 'M'); buf_str(&b, text);
  buf_u8(&b, 0);
  msg_end(&b, at);
  write_full(fd, b.p, b.n);
  buf_free(&b);
}

static void send_auth(int fd, uint32_t code, const void *data, size_t n) {
  buf_t b = {0};
  size_t at = msg_begin(&b, 'R');
  buf_u32(&b, code);
  if (n) buf_put(&b, data, n);
  msg_end(&b, at);
  write_full(fd, b.p, b.n);
  buf_free(&b);
}

/* Finds "<attr>=" at the start of a comma-separated SCRAM field list. */
static const char *scram_attr(const char *s, char attr, size_t *len) {
  const char *p = s;
  while (p && *p) {
    if (p[0] == attr && p[1] == '=') {
      const char *end = strchr(p + 2, ',');
      *len = end ? (size_t)(end - p - 2) : strlen(p + 2);
      return p + 2;
    }
    p = strchr(p, ',');
    if (p) p++;
  }
  return NULL;
}

/* Runs the server side of SCRAM-SHA-256. Returns 1 if the client proved
 * the password, 0 if it failed (error already sent), -1 if it went away. */
static int scram_server(int fd, const role_t *role, const char *user, char *server_final, size_t sflen) {
  static const char mechanisms[] = "SCRAM-SHA-256\0";
  send_auth(fd, 10, mechanisms, sizeof mechanisms);
  buf_t raw = {0};
  int result = -1;
  if (read_message(fd, &raw)) goto out;
  if (raw.p[0] != 'p') { send_error(fd, "08P01", "expected SASL response"); result = 0; goto out; }
  /* SASLInitialResponse: mechanism\0, int32 length, client-first-message */
  size_t off = 5, end = raw.n;
  const char *mech = (const char *)raw.p + off;
  size_t ml = strnlen(mech, end - off);
  if (off + ml + 1 + 4 > end || strcmp(mech, "SCRAM-SHA-256")) {
    send_error(fd, "08P01", "client selected an invalid SASL authentication mechanism");
    result = 0;
    goto out;
  }
  off += ml + 1;
  int32_t cl = (int32_t)be32(raw.p + off);
  off += 4;
  if (cl < 0 || off + (size_t)cl > end) { send_error(fd, "08P01", "malformed SCRAM message"); result = 0; goto out; }
  char *client_first = strndup((char *)raw.p + off, (size_t)cl);
  /* gs2 header: "n,," or "y,," (no channel binding without SSL) */
  if (strncmp(client_first, "n,", 2) && strncmp(client_first, "y,", 2)) {
    free(client_first);
    send_error(fd, "08P01", "malformed SCRAM message");
    result = 0;
    goto out;
  }
  char *bare = strchr(client_first + 2, ',');
  size_t cnl;
  const char *cnonce = bare ? scram_attr(bare + 1, 'r', &cnl) : NULL;
  if (!bare || !cnonce) {
    free(client_first);
    send_error(fd, "08P01", "malformed SCRAM message");
    result = 0;
    goto out;
  }
  bare++;
  size_t gs2_len = (size_t)(bare - client_first);
  uint8_t rnd[18];
  if (getrandom(rnd, sizeof rnd, 0) != sizeof rnd) { free(client_first); goto out; }
  char snonce[32], salt64[100], server_first[512];
  b64enc(rnd, sizeof rnd, snonce);
  b64enc(role->salt, role->salt_len, salt64);
  snprintf(server_first, sizeof server_first, "r=%.*s%s,s=%s,i=%d", (int)cnl, cnonce, snonce, salt64, role->iterations);
  send_auth(fd, 11, server_first, strlen(server_first));

  if (read_message(fd, &raw)) { free(client_first); goto out; }
  if (raw.p[0] != 'p') { free(client_first); send_error(fd, "08P01", "expected SASL response"); result = 0; goto out; }
  char *client_final = strndup((char *)raw.p + 5, raw.n - 5);
  char *proof_at = strstr(client_final, ",p=");
  size_t nl, cbl;
  const char *nonce = scram_attr(client_final, 'r', &nl);
  const char *cbind = scram_attr(client_final, 'c', &cbl);
  char expected_nonce[256], gs2_64[128];
  snprintf(expected_nonce, sizeof expected_nonce, "%.*s%s", (int)cnl, cnonce, snonce);
  b64enc((uint8_t *)client_first, gs2_len, gs2_64);
  uint8_t proof[64];
  long pl = proof_at ? b64dec(proof_at + 3, strlen(proof_at + 3), proof, sizeof proof) : -1;
  if (!proof_at || !nonce || !cbind || pl != 32 || nl != strlen(expected_nonce) ||
      memcmp(nonce, expected_nonce, nl) || cbl != strlen(gs2_64) || memcmp(cbind, gs2_64, cbl)) {
    free(client_first);
    free(client_final);
    send_error(fd, "08P01", "malformed SCRAM message");
    result = 0;
    goto out;
  }
  buf_t auth = {0};
  buf_put(&auth, bare, strlen(bare));
  buf_put(&auth, ",", 1);
  buf_put(&auth, server_first, strlen(server_first));
  buf_put(&auth, ",", 1);
  buf_put(&auth, client_final, (size_t)(proof_at - client_final));
  uint8_t signature[32], client_key[32], check[32], server_sig[32];
  hmac_sha256(role->stored_key, 32, auth.p, auth.n, signature);
  for (int i = 0; i < 32; i++) client_key[i] = proof[i] ^ signature[i];
  sha256(client_key, 32, check);
  int ok = !memcmp(check, role->stored_key, 32);
  if (ok) {
    hmac_sha256(role->server_key, 32, auth.p, auth.n, server_sig);
    char sig64[64];
    b64enc(server_sig, 32, sig64);
    snprintf(server_final, sflen, "v=%s", sig64);
    result = 1;
  } else {
    char text[256];
    snprintf(text, sizeof text, "password authentication failed for user \"%s\"", user);
    send_error(fd, "28P01", text);
    __atomic_add_fetch(&stat_rejected, 1, __ATOMIC_RELAXED);
    result = 0;
  }
  buf_free(&auth);
  free(client_first);
  free(client_final);
out:
  buf_free(&raw);
  return result;
}

/* ---------------------------------------------------------------- clients */

struct client { int fd; struct sockaddr_in peer; };

static void *client_thread(void *arg) {
  struct client *c = arg;
  int fd = c->fd;
  uint32_t peer = ntohl(c->peer.sin_addr.s_addr);
  free(c);
  uint8_t head[4];
  uint8_t *packet = NULL;
  for (;;) {
    if (read_full(fd, head, 4)) { close(fd); return NULL; }
    uint32_t len = be32(head);
    if (len < 8 || len > MAX_STARTUP) { close(fd); return NULL; }
    packet = malloc(len);
    memcpy(packet, head, 4);
    if (read_full(fd, packet + 4, len - 4)) { free(packet); close(fd); return NULL; }
    uint32_t code = be32(packet + 4);
    if (code == 80877103 && ssl_off == 1) { /* SSLRequest: the server has SSL off */
      free(packet);
      packet = NULL;
      if (write_full(fd, "N", 1)) { close(fd); return NULL; }
      continue;
    }
    break;
  }
  uint32_t len = be32(packet), code = be32(packet + 4);
  key_t_ parsed;
  if (code == 80877102) { /* CancelRequest: the server needs no authentication */
    forward_raw(fd, &upstream, packet, len);
    free(packet);
    return NULL;
  }
  if (code >> 16 != 3 || parse_startup(packet, len, &parsed)) {
    forward_raw(fd, &external, packet, len);
    free(packet);
    return NULL;
  }

  pthread_mutex_lock(&mu);
  key_t_ *k = find_key(packet, len);
  if (!k && learning && nkeys < MAX_KEYS) {
    k = &keys[nkeys++];
    *k = parsed;
    k->packet = malloc(len);
    memcpy(k->packet, packet, len);
    k->len = len;
  }
  const role_t *role = find_role(parsed.user);
  role_t role_copy;
  if (role) role_copy = *role;
  const char *remote_method = hba_method(peer, parsed.database, parsed.user);
  const char *local_method = hba_method(ntohl(upstream.sin_addr.s_addr), parsed.database, parsed.user);
  backend_t *warm = NULL;
  int handled = role && ssl_off == 1 && !strcmp(remote_method, "scram-sha-256") && !strcmp(local_method, "trust");
  if (handled && k && k->idle) {
    warm = k->idle;
    k->idle = warm->next;
    k->idle_count--;
  }
  /* A newer protocol version needs the server's NegotiateProtocolVersion,
   * which only a warm backend has already received. */
  if (handled && !parsed.plain && !warm) handled = 0;
  pthread_mutex_unlock(&mu);

  if (!handled) {
    forward_raw(fd, &external, packet, len);
    free(packet);
    return NULL;
  }

  if (warm && warm->pre.n) write_full(fd, warm->pre.p, warm->pre.n);
  char server_final[128];
  int auth = scram_server(fd, &role_copy, parsed.user, server_final, sizeof server_final);
  if (auth != 1) {
    if (warm) { /* unused: back to the pool */
      pthread_mutex_lock(&mu);
      warm->next = k->idle;
      k->idle = warm;
      k->idle_count++;
      pthread_mutex_unlock(&mu);
    }
    free(packet);
    close(fd);
    return NULL;
  }

  backend_t *b = warm;
  if (!b) {
    b = malloc(sizeof *b);
    if (!b || open_backend(packet, len, b)) {
      free(b);
      send_error(fd, "08006", "could not connect to the database server");
      free(packet);
      close(fd);
      return NULL;
    }
    __atomic_add_fetch(&stat_opened, 1, __ATOMIC_RELAXED);
  } else {
    __atomic_add_fetch(&stat_warm, 1, __ATOMIC_RELAXED);
  }
  free(packet);
  send_auth(fd, 12, server_final, strlen(server_final));
  send_auth(fd, 0, NULL, 0);
  int backend_fd = b->fd;
  int ok = !write_full(fd, b->post.p, b->post.n);
  b->fd = -1;
  backend_free(b);
  if (!ok) { close(fd); close(backend_fd); return NULL; }
  splice_close(fd, backend_fd);
  return NULL;
}

/* --------------------------------------------------------------- control */

static void *control_thread(void *arg) {
  int ls = (int)(intptr_t)arg;
  for (;;) {
    int fd = accept4(ls, NULL, NULL, SOCK_CLOEXEC);
    if (fd < 0) continue;
    char line[256] = {0};
    ssize_t r = read(fd, line, sizeof line - 1);
    if (r > 0) {
      line[strcspn(line, "\r\n")] = 0;
      buf_t out = {0};
      char msg[512];
      int n;
      if (sscanf(line, "warm %d", &n) == 1 && n >= 0 && n <= 64) {
        pthread_mutex_lock(&mu);
        int count = nkeys;
        pthread_mutex_unlock(&mu);
        int failed = 0;
        for (int i = 0; i < count; i++) {
          int rc = warm_key(&keys[i], n, msg, sizeof msg);
          failed |= rc != 0;
          buf_put(&out, rc ? "error " : "ok ", rc ? 6 : 3);
          buf_put(&out, msg, strlen(msg));
          buf_put(&out, "\n", 1);
        }
        if (!count) buf_put(&out, "error no startup packets learned\n", 33);
        buf_put(&out, failed || !count ? "done error\n" : "done ok\n", failed || !count ? 11 : 8);
      } else if (!strcmp(line, "learn off") || !strcmp(line, "learn on")) {
        learning = !strcmp(line, "learn on");
        buf_put(&out, "done ok\n", 8);
      } else if (!strcmp(line, "stats")) {
        pthread_mutex_lock(&mu);
        snprintf(msg, sizeof msg, "keys=%d warm_used=%lu opened=%lu forwarded=%lu rejected=%lu learning=%d ssl_off=%d\n",
                 nkeys, stat_warm, stat_opened, stat_forwarded, stat_rejected, learning, ssl_off);
        buf_put(&out, msg, strlen(msg));
        for (int i = 0; i < nkeys; i++) {
          snprintf(msg, sizeof msg, "key %d user=%s database=%s idle=%d\n", i, keys[i].user, keys[i].database, keys[i].idle_count);
          buf_put(&out, msg, strlen(msg));
        }
        pthread_mutex_unlock(&mu);
        buf_put(&out, "done ok\n", 8);
      } else {
        buf_put(&out, "done error unknown command\n", 27);
      }
      write_full(fd, out.p, out.n);
      buf_free(&out);
    }
    close(fd);
  }
  return NULL;
}

/* ------------------------------------------------------------------ main */

static int parse_addr_port(const char *s, struct sockaddr_in *out, int allow_zero) {
  char host[64];
  const char *colon = strrchr(s, ':');
  if (!colon || (size_t)(colon - s) >= sizeof host) return -1;
  memcpy(host, s, (size_t)(colon - s));
  host[colon - s] = 0;
  memset(out, 0, sizeof *out);
  out->sin_family = AF_INET;
  out->sin_port = htons((uint16_t)atoi(colon + 1));
  return inet_pton(AF_INET, host, &out->sin_addr) == 1 && (out->sin_port || allow_zero) ? 0 : -1;
}

static int parse_addr(const char *s, struct sockaddr_in *out) { return parse_addr_port(s, out, 0); }

/* Known-answer tests for the SCRAM primitives (RFC 6234, RFC 4231, RFC 4648). */
static int selftest(void) {
  uint8_t out[32];
  char hex[65], b64[64];
  int failed = 0;
  sha256("abc", 3, out);
  for (int i = 0; i < 32; i++) sprintf(hex + 2 * i, "%02x", out[i]);
  failed |= strcmp(hex, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad") != 0;
  const char *million = "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq";
  sha256(million, strlen(million), out);
  for (int i = 0; i < 32; i++) sprintf(hex + 2 * i, "%02x", out[i]);
  failed |= strcmp(hex, "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1") != 0;
  uint8_t key[20];
  memset(key, 0x0b, sizeof key);
  hmac_sha256(key, sizeof key, "Hi There", 8, out);
  for (int i = 0; i < 32; i++) sprintf(hex + 2 * i, "%02x", out[i]);
  failed |= strcmp(hex, "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7") != 0;
  uint8_t long_key[131];
  memset(long_key, 0xaa, sizeof long_key);
  const char *msg = "Test Using Larger Than Block-Size Key - Hash Key First";
  hmac_sha256(long_key, sizeof long_key, msg, strlen(msg), out);
  for (int i = 0; i < 32; i++) sprintf(hex + 2 * i, "%02x", out[i]);
  failed |= strcmp(hex, "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54") != 0;
  const char *vectors[][2] = {{"", ""}, {"f", "Zg=="}, {"fo", "Zm8="}, {"foo", "Zm9v"}, {"foob", "Zm9vYg=="},
                              {"fooba", "Zm9vYmE="}, {"foobar", "Zm9vYmFy"}};
  for (size_t i = 0; i < sizeof vectors / sizeof vectors[0]; i++) {
    uint8_t back[16];
    b64enc((const uint8_t *)vectors[i][0], strlen(vectors[i][0]), b64);
    failed |= strcmp(b64, vectors[i][1]) != 0;
    long n = b64dec(vectors[i][1], strlen(vectors[i][1]), back, sizeof back);
    failed |= n != (long)strlen(vectors[i][0]) || memcmp(back, vectors[i][0], (size_t)n);
  }
  failed |= b64dec("Zm9v!", 5, out, sizeof out) != -1 || b64dec("Zg=a", 4, out, sizeof out) != -1;
  puts(failed ? "selftest failed" : "selftest ok");
  return failed;
}

/* The first non-loopback IPv4 address: the server's address for clients
 * that do not connect over loopback. */
static int detect_external(uint16_t port, struct sockaddr_in *out) {
  struct ifaddrs *list, *i;
  if (getifaddrs(&list)) return -1;
  int found = -1;
  for (i = list; i; i = i->ifa_next) {
    if (!i->ifa_addr || i->ifa_addr->sa_family != AF_INET) continue;
    struct sockaddr_in *a = (struct sockaddr_in *)i->ifa_addr;
    if ((ntohl(a->sin_addr.s_addr) >> 24) == 127) continue;
    memset(out, 0, sizeof *out);
    out->sin_family = AF_INET;
    out->sin_addr = a->sin_addr;
    out->sin_port = htons(port);
    found = 0;
    break;
  }
  freeifaddrs(list);
  return found;
}

static int ctl(const char *path, const char *command) {
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  struct sockaddr_un a = {.sun_family = AF_UNIX};
  snprintf(a.sun_path, sizeof a.sun_path, "%s", path);
  if (fd < 0 || connect(fd, (struct sockaddr *)&a, sizeof a)) { perror("tdwarm ctl"); return 2; }
  write_full(fd, command, strlen(command));
  write_full(fd, "\n", 1);
  shutdown(fd, SHUT_WR);
  char data[4096];
  buf_t all = {0};
  ssize_t r;
  while ((r = read(fd, data, sizeof data)) > 0) buf_put(&all, data, (size_t)r);
  buf_put(&all, "", 1);
  fputs((char *)all.p, stdout);
  int ok = strstr((char *)all.p, "done ok") != NULL;
  buf_free(&all);
  return ok ? 0 : 1;
}

static void usage(void) {
  fprintf(stderr,
    "usage: tdwarm serve --listen ADDR:PORT --control PATH [--upstream 127.0.0.1:5432]\n"
    "                    [--external ADDR:PORT] [--netns PATH] [--port-file PATH] [--learn]\n"
    "       tdwarm ctl PATH \"warm N\" | \"learn on\" | \"learn off\" | \"stats\"\n"
    "       tdwarm selftest\n");
  exit(2);
}

int main(int argc, char **argv) {
  if (argc >= 4 && !strcmp(argv[1], "ctl")) return ctl(argv[2], argv[3]);
  if (argc == 2 && !strcmp(argv[1], "selftest")) return selftest();
  if (argc < 2 || strcmp(argv[1], "serve")) usage();
  const char *listen_at = NULL, *control = NULL, *up = "127.0.0.1:5432", *ext = NULL;
  const char *netns = NULL, *port_file = NULL;
  for (int i = 2; i < argc; i++) {
    if (!strcmp(argv[i], "--listen") && i + 1 < argc) listen_at = argv[++i];
    else if (!strcmp(argv[i], "--control") && i + 1 < argc) control = argv[++i];
    else if (!strcmp(argv[i], "--upstream") && i + 1 < argc) up = argv[++i];
    else if (!strcmp(argv[i], "--external") && i + 1 < argc) ext = argv[++i];
    else if (!strcmp(argv[i], "--netns") && i + 1 < argc) netns = argv[++i];
    else if (!strcmp(argv[i], "--port-file") && i + 1 < argc) port_file = argv[++i];
    else if (!strcmp(argv[i], "--learn")) learning = 1;
    else usage();
  }
  struct sockaddr_in listen_addr;
  if (!listen_at || !control || parse_addr_port(listen_at, &listen_addr, 1) || parse_addr(up, &upstream)) usage();
  signal(SIGPIPE, SIG_IGN);

  int ls = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0), one = 1;
  setsockopt(ls, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
  if (ls < 0 || bind(ls, (struct sockaddr *)&listen_addr, sizeof listen_addr) || listen(ls, 128)) {
    logf_("cannot listen on %s: %s", listen_at, strerror(errno));
    return 1;
  }
  /* The listener stays in the current namespace. Sockets created from now on,
   * including all upstream connections, belong to the server's namespace. */
  if (netns) {
    int fd = open(netns, O_RDONLY | O_CLOEXEC);
    if (fd < 0 || setns(fd, CLONE_NEWNET)) {
      logf_("cannot join network namespace %s: %s", netns, strerror(errno));
      return 1;
    }
    close(fd);
  }
  if (ext ? parse_addr(ext, &external) : detect_external(ntohs(upstream.sin_port), &external)) {
    logf_("cannot determine the server's non-loopback address; pass --external");
    return 1;
  }
  int cs = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  struct sockaddr_un ca = {.sun_family = AF_UNIX};
  snprintf(ca.sun_path, sizeof ca.sun_path, "%s", control);
  unlink(control);
  if (cs < 0 || bind(cs, (struct sockaddr *)&ca, sizeof ca) || listen(cs, 8)) {
    logf_("cannot listen on %s: %s", control, strerror(errno));
    return 1;
  }

  pthread_attr_t attr;
  pthread_attr_init(&attr);
  pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
  pthread_attr_setstacksize(&attr, 256 * 1024);
  pthread_t t;
  if (pthread_create(&t, &attr, control_thread, (void *)(intptr_t)cs)) return 1;
  struct sockaddr_in bound;
  socklen_t bl = sizeof bound;
  getsockname(ls, (struct sockaddr *)&bound, &bl);
  char ext_text[32];
  inet_ntop(AF_INET, &external.sin_addr, ext_text, sizeof ext_text);
  logf_("listening on port %d, warm upstream %s, forwarding to %s:%d", ntohs(bound.sin_port), up, ext_text,
        ntohs(external.sin_port));
  if (port_file) { /* written last: its presence means tdwarm is serving */
    char tmp[4096], text[16];
    snprintf(tmp, sizeof tmp, "%s.tmp", port_file);
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    int n = snprintf(text, sizeof text, "%d\n", ntohs(bound.sin_port));
    if (fd < 0 || write(fd, text, (size_t)n) != n || close(fd) || rename(tmp, port_file)) {
      logf_("cannot write %s: %s", port_file, strerror(errno));
      return 1;
    }
  }
  for (;;) {
    struct client *c = malloc(sizeof *c);
    socklen_t sl = sizeof c->peer;
    c->fd = accept4(ls, (struct sockaddr *)&c->peer, &sl, SOCK_CLOEXEC);
    if (c->fd < 0) { free(c); continue; }
    setsockopt(c->fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one);
    if (pthread_create(&t, &attr, client_thread, c)) { close(c->fd); free(c); }
  }
}
