/*
 * tdio: fast host <-> guest I/O for tinydock, through the TinyEMU 9p ".fscmd"
 * channel instead of the (slow, CPU-bound) emulated network.
 *
 * The emulator's 9p server implements a command file, /.fscmd. Writing
 *     xhr "<url>" "<user>" "<pwd>" "<post-file>" "<out-file>" "<aes-key>" <flags>
 * makes the emulator issue an HTTP request (POSTing <post-file> if given) and
 * store the response in <out-file>; reading /.fscmd later returns a 4-byte
 * status (0 = ok). Paths are relative to the 9p root. In tinydock the
 * launcher answers http://tinydock.local/ requests itself, so this is a private,
 * ~30 MB/s pipe to the host.
 *
 *   tdio gzip | gunzip               stream stdin through host zlib to stdout
 *   tdio nbd /dev/nbd0 <size-bytes>   serve a block device backed by the host disk image
 *   tdio cat <path> [chunk-bytes]     stream host file http://tinydock.local/<path> to stdout
 *   tdio agent <poll-path>           receive and supervise guest shell jobs
 *   tdio get <path> <out-file>        one request, response to a file (9p-relative path)
 *   tdio post <path>                  POST stdin to http://tinydock.local/<path>, print reply
 *   tdio share <mountpoint>           FUSE mount of the launcher's --share directory
 *   tdio exec <token>                 run a command for `tinydock exec` (PTY, exit code)
 *   tdio socket <path> <ip> <port>    unix socket whose connections go to ip:port
 *   tdio clock [min-step-ms]          set the wall clock from the launcher's clock
 *   tdio reseed                       reseed the kernel RNG (after a restore)
 */
#define _GNU_SOURCE
#define FUSE_USE_VERSION 31
#include <fuse.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <linux/nbd.h>
#include <linux/random.h>
#include <arpa/inet.h>
#include <net/if.h>
#include <net/ethernet.h>
#include <netpacket/packet.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <pty.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#include <endian.h>

#define BASE_URL "http://tinydock.local/"
#define WORK_DIR ".td"             /* relative to the 9p root */
#define WORK_ABS "/.td"

static void die(const char *fmt, ...)
{
    va_list ap;
    va_start(ap, fmt);
    fprintf(stderr, "tdio: ");
    vfprintf(stderr, fmt, ap);
    fprintf(stderr, "\n");
    va_end(ap);
    exit(1);
}

static void nap(long ns)
{
    struct timespec ts = { 0, ns };
    nanosleep(&ts, NULL);
}

/* Issue one request through /.fscmd; returns the emulator status (0 = ok). */
static int fscmd_xhr(const char *path, const char *post_rel, const char *out_rel)
{
    char cmd[1536];
    int fd, n, len;
    long wait = 50000; /* 50 us, doubling up to 2 ms */
    unsigned char rc[4];

    len = snprintf(cmd, sizeof(cmd), "xhr \"" BASE_URL "%s\" \"\" \"\" \"%s\" \"%s\" \"\" 0",
                   path, post_rel ? post_rel : "", out_rel);
    if (len >= (int)sizeof(cmd))
        die("request path too long");
    fd = open("/.fscmd", O_RDWR);
    if (fd < 0)
        die("open /.fscmd: %s", strerror(errno));
    if (write(fd, cmd, len) != len) {
        int e = errno;
        close(fd);
        errno = e;
        return -1;
    }
    /* Until the request completes, reads fail (ENODATA) or return nothing. */
    for (long waited = 0;;) {
        n = pread(fd, rc, 4, 0);
        if (n == 4)
            break;
        if (waited > 600L * 1000000000L) { /* 10 min: the host side is gone */
            close(fd);
            errno = ETIMEDOUT;
            return -1;
        }
        nap(wait);
        waited += wait;
        if (wait < 2000000)
            wait *= 2;
    }
    close(fd);
    return (int)(rc[0] | rc[1] << 8 | rc[2] << 16 | (uint32_t)rc[3] << 24);
}

static int read_full(int fd, void *buf, size_t len)
{
    char *p = buf;
    while (len > 0) {
        ssize_t n = read(fd, p, len);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0)
            return -1;
        p += n;
        len -= n;
    }
    return 0;
}

static int write_full(int fd, const void *buf, size_t len)
{
    const char *p = buf;
    while (len > 0) {
        ssize_t n = write(fd, p, len);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0)
            return -1;
        p += n;
        len -= n;
    }
    return 0;
}

/* The emulator replaces responses outside the Linux VFS. With 9p
 * metadata caching a second open can still find the old inode. Unlink
 * reusable scratch responses through Linux while the fd holds the data. */
static int open_response(const char *abs)
{
    int fd = open(abs, O_RDONLY);
    if (fd >= 0 && unlink(abs) < 0) {
        close(fd);
        return -1;
    }
    return fd;
}

/* Consume a 9p response into buf; return its size or -1. */
static ssize_t slurp(const char *abs, void *buf, size_t max)
{
    int fd = open_response(abs);
    ssize_t total = 0, n;
    if (fd < 0)
        return -1;
    while ((size_t)total < max) {
        n = read(fd, (char *)buf + total, max - total);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0) {
            if (n < 0)
                total = -1;
            break;
        }
        total += n;
    }
    close(fd);
    return total;
}

static void setup_workdir(const char *tag, char *rel, char *abs, size_t sz)
{
    mkdir(WORK_ABS, 0700);
    snprintf(rel, sz, WORK_DIR "/%s.%d", tag, (int)getpid());
    snprintf(abs, sz, "/%s", rel);
}

/* ---- tdio cat / get / post ------------------------------------------------ */

static int cmd_cat(const char *path, size_t chunk)
{
    char rel[256], abs[256], url[1024];
    char *buf = malloc(chunk);
    uint64_t off = 0;
    if (!buf)
        die("out of memory");
    setup_workdir("cat", rel, abs, sizeof(rel));
    for (;;) {
        snprintf(url, sizeof(url), "%s%coff=%" PRIu64 "&len=%zu", path,
                 strchr(path, '?') ? '&' : '?', off, chunk);
        int rc = fscmd_xhr(url, NULL, rel);
        if (rc != 0)
            die("cat %s: request failed at offset %" PRIu64 " (status %d, errno %s)", path, off, rc, strerror(errno));
        ssize_t n = slurp(abs, buf, chunk);
        if (n < 0)
            die("cat: read %s: %s", abs, strerror(errno));
        if (n > 0 && write_full(1, buf, n) < 0)
            die("cat: write: %s", strerror(errno));
        off += n;
        if ((size_t)n < chunk)
            break;
    }
    free(buf);
    return 0;
}

/* ---- tdio clock ----------------------------------------------------------
 * hwclock -s reads the emulated RTC, which has whole-second resolution, so
 * each resync stepped the clock by up to a second. Ask the launcher for its
 * time in milliseconds instead and assume the reply took half the round
 * trip. Steps smaller than min_step_ms are skipped to avoid jitter. */
static double now_ms(clockid_t id)
{
    struct timespec t;
    clock_gettime(id, &t);
    return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

static int cmd_clock(double min_step_ms)
{
    char rel[256], abs[256], buf[64];
    setup_workdir("clock", rel, abs, sizeof(rel));
    double start = now_ms(CLOCK_MONOTONIC);
    int rc = fscmd_xhr("clock", NULL, rel);
    double rtt = now_ms(CLOCK_MONOTONIC) - start;
    ssize_t n = rc == 0 ? slurp(abs, buf, sizeof(buf) - 1) : -1;
    if (rc) unlink(abs);
    if (n <= 0)
        return 1;
    buf[n] = 0;
    char *end;
    double host = strtod(buf, &end);
    if (end == buf || *end || !(host >= 1e12 && host < 1e13))
        return 1;
    double target = host + rtt / 2;
    double step = target - now_ms(CLOCK_REALTIME);
    if (step > -min_step_ms && step < min_step_ms)
        return 0;
    struct timespec ts = { .tv_sec = (time_t)(target / 1e3) };
    ts.tv_nsec = (long)((target - ts.tv_sec * 1e3) * 1e6);
    if (clock_settime(CLOCK_REALTIME, &ts) != 0) {
        fprintf(stderr, "tdio: clock_settime: %s\n", strerror(errno));
        return 1;
    }
    return 0;
}

/* ---- guest agent ---------------------------------------------------------
 * Keep the long poll in one process. A child supervises each independent
 * shell, so slow jobs do not block receipt of new work. The response file
 * is already on 9p and can be posted directly, even for large outputs. */
static void agent_done(const char *id, int rc, const char *output)
{
    char path[128], rel[128], abs[128];
    setup_workdir("done", rel, abs, sizeof(rel));
    snprintf(path, sizeof(path), "agent/done?id=%s&rc=%d", id, rc);
    if (fscmd_xhr(path, output, rel))
        fprintf(stderr, "tdio: failed to return agent job %s\n", id);
    unlink(abs);
}

static void agent_job(const char *job, const char *id)
{
    char rel[128], abs[128];
    setup_workdir("output", rel, abs, sizeof(rel));
    int out = open(abs, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    int rc = 125, status;
    signal(SIGCHLD, SIG_DFL);
    if (out >= 0) {
        pid_t pid = fork();
        if (pid == 0) {
            if (dup2(out, STDOUT_FILENO) < 0 || dup2(out, STDERR_FILENO) < 0)
                _exit(125);
            close(out);
            execl("/bin/sh", "sh", job, (char *)NULL);
            _exit(126);
        }
        close(out);
        if (pid > 0) {
            pid_t done;
            do { done = waitpid(pid, &status, 0); } while (done < 0 && errno == EINTR);
            if (done == pid) {
                if (WIFEXITED(status)) rc = WEXITSTATUS(status);
                else if (WIFSIGNALED(status)) rc = 128 + WTERMSIG(status);
            }
        }
    }
    unlink(job);
    agent_done(id, rc, out >= 0 ? rel : NULL);
    unlink(abs);
}

/* Announce the retained lease to the new relay without starting BusyBox.
 * SOCK_DGRAM supplies the Ethernet header. Use byte arrays for the fixed
 * Ethernet/IPv4 ARP payload so the wire format needs no packed accesses. */
static int announce_lease(void)
{
    struct arp {
        uint8_t header[8], sender_mac[6], sender_ip[4], target_mac[6], target_ip[4];
    } request = {
        .header = { 0, 1, 8, 0, 6, 4, 0, 1 },
        .sender_ip = { 10, 0, 2, 15 }, .target_ip = { 10, 0, 2, 2 }
    }, reply;
    struct sockaddr_ll dst = {
        .sll_family = AF_PACKET, .sll_protocol = htons(ETH_P_ARP), .sll_halen = ETH_ALEN
    }, src;
    struct ifreq iface = { .ifr_name = "eth0" };
    int fd = socket(AF_PACKET, SOCK_DGRAM | SOCK_CLOEXEC, dst.sll_protocol);
    if (fd < 0) return 1;
    int rc = 1;
    if (ioctl(fd, SIOCGIFINDEX, &iface)) goto out;
    dst.sll_ifindex = iface.ifr_ifindex;
    if (ioctl(fd, SIOCGIFADDR, &iface)) goto out;
    if (memcmp(&((struct sockaddr_in *)&iface.ifr_addr)->sin_addr, request.sender_ip, 4)) goto out;
    if (ioctl(fd, SIOCGIFHWADDR, &iface)) goto out;
    memcpy(request.sender_mac, iface.ifr_hwaddr.sa_data, ETH_ALEN);
    memset(dst.sll_addr, 0xff, ETH_ALEN);
    if (sendto(fd, &request, sizeof(request), 0, (struct sockaddr *)&dst, sizeof(dst))
        != sizeof(request)) goto out;

    struct pollfd pfd = { .fd = fd, .events = POLLIN };
    double deadline = now_ms(CLOCK_MONOTONIC) + 1000;
    for (;;) {
        int left = (int)(deadline - now_ms(CLOCK_MONOTONIC));
        if (left <= 0 || poll(&pfd, 1, left) <= 0) break;
        socklen_t len = sizeof(src);
        ssize_t n = recvfrom(fd, &reply, sizeof(reply), MSG_DONTWAIT, (struct sockaddr *)&src, &len);
        if (n < 0) break;
        if (n == sizeof(reply) && src.sll_ifindex == dst.sll_ifindex &&
            !memcmp(reply.header, request.header, 7) && reply.header[7] == 2 &&
            !memcmp(reply.sender_ip, request.target_ip, 4) &&
            !memcmp(reply.target_ip, request.sender_ip, 4) &&
            !memcmp(reply.target_mac, request.sender_mac, ETH_ALEN)) {
            rc = 0;
            break;
        }
    }
out:
    close(fd);
    return rc;
}

/* Every VM restored from one snapshot starts with the same kernel RNG
 * state. Force a reseed before any other job runs: the kernel then mixes in
 * RDRAND/RDSEED, which tinydock-bochs serves from the host's secure RNG. */
static int cmd_reseed(void)
{
    int fd = open("/dev/urandom", O_RDONLY | O_CLOEXEC);
    if (fd < 0) return 1;
    int rc = ioctl(fd, RNDRESEEDCRNG) ? 1 : 0;
    close(fd);
    return rc;
}

/* Replace a file atomically: restored VMs may be read by other processes
 * at any moment. */
static int replace_file(const char *path, const char *text)
{
    char tmp[128];
    snprintf(tmp, sizeof(tmp), "%s.td", path);
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
    if (fd < 0) return 1;
    int rc = write_full(fd, text, strlen(text)) || fsync(fd);
    close(fd);
    if (rc || rename(tmp, path)) {
        unlink(tmp);
        return 1;
    }
    return 0;
}

/* The restoring host's DNS: "nameserver A.B.C.D\n" and an optional
 * "search ...\n" line, as the launcher validated them. Check the shape again
 * and keep the search list in udhcpc.conf, which Alpine's lease script reads
 * on every renewal. */
static int install_dns(const char *conf)
{
    if (strncmp(conf, "nameserver ", 11) || strspn(conf, "abcdefghijklmnopqrstuvwxyz"
            "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ._-\n") != strlen(conf))
        return 1;
    const char *search = strstr(conf, "\nsearch ");
    char udhcpc[600];
    if (search) {
        search += 8;
        size_t len = strcspn(search, "\n");
        if (len > 512) return 1;
        snprintf(udhcpc, sizeof(udhcpc), "search=\"%.*s\"\n", (int)len, search);
    }
    if (replace_file("/etc/resolv.conf", conf)) return 1;
    if (!search) return unlink("/etc/udhcpc/udhcpc.conf") && errno != ENOENT;
    mkdir("/etc/udhcpc", 0755);
    return replace_file("/etc/udhcpc/udhcpc.conf", udhcpc);
}

/* Only restore uses these synchronous jobs. Keep the same network checks
 * as lib/snapshot/network.mjs and let the launcher fall back to the full
 * shell script on any mismatch, failed clock step or missing ARP reply.
 * With dns, the guest takes the restoring host's DNS; without it (older
 * launchers), it must still have the capture-time 8.8.8.8. */
static int resume_guest(int network, const char *dns)
{
    if (cmd_reseed() || cmd_clock(0))
        return 1;
    if (!network)
        return 0;

    char line[256];
    FILE *f;
    int ok;
    if (*dns) {
        if (install_dns(dns)) return 1;
    } else {
        f = fopen("/etc/resolv.conf", "r");
        if (!f) return 1;
        ok = fgets(line, sizeof(line), f) && !strcmp(line, "nameserver 8.8.8.8\n");
        fclose(f);
        if (!ok) return 1;
    }
    f = fopen("/sys/class/net/eth0/mtu", "r");
    if (!f) return 1;
    ok = fgets(line, sizeof(line), f) && !strcmp(line, "1500\n");
    fclose(f);
    if (!ok) return 1;
    f = fopen("/proc/net/route", "r");
    if (!f) return 1;
    ok = 0;
    while (fgets(line, sizeof(line), f)) {
        char iface[16], dest[16], gateway[16];
        if (sscanf(line, "%15s %15s %15s", iface, dest, gateway) == 3 &&
            !strcmp(iface, "eth0") && !strcmp(dest, "00000000") && !strcmp(gateway, "0202000A")) {
            ok = 1;
            break;
        }
    }
    fclose(f);
    if (!ok) return 1;

    return announce_lease();
}

static int cmd_agent(const char *poll)
{
    char rel[96], abs[128], id[37];
    signal(SIGCHLD, SIG_IGN);
    for (unsigned n = 1;; n++) {
        snprintf(rel, sizeof(rel), WORK_DIR "/agent/run.%u.sh", n);
        snprintf(abs, sizeof(abs), "/%s", rel);
        if (fscmd_xhr(poll, NULL, rel)) {
            unlink(abs);
            sleep(1);
            continue;
        }
        poll = "agent/poll";
        // Turn the UUID header into a shell comment in place. No copying
        // or command-line length limit, and stdin stays separate.
        int fd = open(abs, O_RDWR);
        int valid = fd >= 0 && !read_full(fd, id, 37);
        char op = valid ? id[36] : 0;
        if (valid) {
            id[36] = 0;
            valid = strspn(id, "0123456789abcdef-") == 36;
        }
        // A UUID followed by C (clock) or N (clock and network) is
        // distinct from shell jobs, which always use a newline.
        if (valid && (op == 'C' || op == 'N')) {
            // An N job may carry the restoring host's resolv.conf after the op.
            char dns[1024];
            ssize_t got = op == 'N' ? read(fd, dns, sizeof(dns) - 1) : 0;
            dns[got > 0 && got < (ssize_t)sizeof(dns) - 1 ? got : 0] = 0;
            close(fd);
            unlink(abs);
            int rc = resume_guest(op == 'N', dns);
            agent_done(id, rc, NULL);
            continue;
        }
        int ready = valid && op == '\n' && pwrite(fd, "#", 1, 0) == 1;
        if (fd >= 0) close(fd);
        if (ready) {
            pid_t pid = fork();
            if (pid == 0) {
                agent_job(abs, id);
                _exit(0);
            }
            if (pid > 0) continue;
        }
        unlink(abs);
        if (valid) agent_done(id, 125, NULL);
    }
}

static int cmd_get(const char *path, const char *out_rel)
{
    /* Publish through the VFS so a cached destination is replaced too. */
    char rel[256], abs[256], dest[4096];
    if (snprintf(dest, sizeof(dest), "/%s", out_rel) >= (int)sizeof(dest))
        return 1;
    setup_workdir("get", rel, abs, sizeof(rel));
    if (fscmd_xhr(path, NULL, rel) || rename(abs, dest)) {
        unlink(abs);
        return 1;
    }
    return 0;
}

static int cmd_post(const char *path)
{
    char rel[256], abs[256], orel[256], oabs[256], buf[65536];
    ssize_t n;
    int fd, rc;
    setup_workdir("post", rel, abs, sizeof(rel));
    setup_workdir("reply", orel, oabs, sizeof(orel));
    fd = open(abs, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (fd < 0)
        die("post: %s: %s", abs, strerror(errno));
    while ((n = read(0, buf, sizeof(buf))) > 0)
        if (write_full(fd, buf, n) < 0)
            die("post: write: %s", strerror(errno));
    close(fd);
    rc = fscmd_xhr(path, rel, orel);
    unlink(abs);
    n = slurp(oabs, buf, sizeof(buf));
    if (n > 0)
        write_full(1, buf, n);
    return rc == 0 ? 0 : 1;
}

/* One request at a time. The reply starts with I (send more input),
 * M (drain more output) or D (finished). Only the 9p scratch files cross
 * the guest boundary. No filenames from the command line go to the host. */
#define FILTER_CHUNK (512u << 10)

static int cmd_filter(const char *mode)
{
    char q[256], qa[256], r[256], ra[256], url[128], id[37] = {0};
    unsigned char *buf = malloc(FILTER_CHUNK + 2);
    int status = 1, eof = 0, draining = 0;
    const char *error = "cannot start host stream";
    if (!buf)
        die("out of memory");
    setup_workdir("filter-in", q, qa, sizeof(q));
    setup_workdir("filter-out", r, ra, sizeof(r));
    snprintf(url, sizeof(url), "filter?op=%s", mode);
    if (fscmd_xhr(url, NULL, r) || slurp(ra, buf, 37) != 36)
        goto done;
    memcpy(id, buf, 36);
    signal(SIGPIPE, SIG_IGN);
    for (;;) {
        size_t used = 0;
        if (!draining) {
            error = "stdin read failed";
            while (used < FILTER_CHUNK) {
                // Don't hold data back from a slow producer. Send what
                // arrived after a 1 s pause, and keep the host stream
                // alive with an empty write every 30 s of silence.
                struct pollfd in = { .fd = 0, .events = POLLIN };
                int ready = poll(&in, 1, used ? 1000 : 30000);
                if (ready < 0 && errno == EINTR)
                    continue;
                if (ready < 0)
                    goto cancel;
                if (!ready)
                    break;
                ssize_t n = read(0, buf + used, FILTER_CHUNK - used);
                if (n < 0 && errno == EINTR)
                    continue;
                if (n < 0)
                    goto cancel;
                if (!n) {
                    eof = 1;
                    break;
                }
                used += n;
            }
        }
        if (used) {
            error = "cannot stage input";
            int fd = open(qa, O_WRONLY | O_CREAT | O_TRUNC, 0600);
            if (fd < 0)
                goto cancel;
            int rc = write_full(fd, buf, used);
            if (close(fd) || rc)
                goto cancel;
        }
        snprintf(url, sizeof(url), "filter?id=%s&op=%s", id,
                 draining ? "drain" : eof ? "end" : "write");
        error = "host stream failed (invalid input or expired stream)";
        int rc = fscmd_xhr(url, used ? q : NULL, r);
        if (used)
            unlink(qa);
        if (rc)
            goto cancel;
        ssize_t n = slurp(ra, buf, FILTER_CHUNK + 2);
        if (n < 1 || n > FILTER_CHUNK + 1 ||
            (buf[0] != 'M' && buf[0] != (eof ? 'D' : 'I')))
            goto cancel;
        error = "stdout write failed";
        if (write_full(1, buf + 1, n - 1))
            goto cancel;
        if (buf[0] == 'D') {
            status = 0;
            goto done;
        }
        draining = buf[0] == 'M';
    }
cancel:
    snprintf(url, sizeof(url), "filter?id=%s&op=cancel", id);
    fscmd_xhr(url, NULL, r);
done:
    unlink(qa);
    unlink(ra);
    free(buf);
    if (status)
        fprintf(stderr, "tdio %s: %s\n", mode, error);
    return status;
}

/* ---- tdio nbd ------------------------------------------------------------ */

static volatile sig_atomic_t stop;
static void on_signal(int sig) { (void)sig; stop = 1; }

static int serve_nbd(int sock)
{
    char rrel[256], rabs[256], wrel[256], wabs[256], url[256];
    size_t cap = 1 << 20;
    char *buf = malloc(cap);
    setup_workdir("nbd-r", rrel, rabs, sizeof(rrel));
    setup_workdir("nbd-w", wrel, wabs, sizeof(wrel));

    while (!stop) {
        struct nbd_request req;
        struct nbd_reply rep;
        uint32_t type, len;
        uint64_t from;
        int err = 0;

        if (read_full(sock, &req, sizeof(req)) < 0)
            break;
        if (be32toh(req.magic) != NBD_REQUEST_MAGIC)
            die("nbd: bad request magic");
        type = be32toh(req.type) & 0xffff;
        len = be32toh(req.len);
        from = be64toh(req.from);
        rep.magic = htobe32(NBD_REPLY_MAGIC);
        memcpy(rep.handle, req.handle, sizeof(rep.handle));

        if (len > cap) {
            free(buf);
            cap = len;
            buf = malloc(cap);
            if (!buf)
                die("nbd: out of memory (%u)", len);
        }
        switch (type) {
        case NBD_CMD_READ:
            snprintf(url, sizeof(url), "disk?op=read&off=%" PRIu64 "&len=%u", from, len);
            if (fscmd_xhr(url, NULL, rrel) != 0 || slurp(rabs, buf, len) != (ssize_t)len)
                err = EIO;
            rep.error = htobe32(err);
            if (write_full(sock, &rep, sizeof(rep)) < 0 ||
                (!err && write_full(sock, buf, len) < 0))
                return 1;
            continue;
        case NBD_CMD_WRITE: {
            int fd;
            if (read_full(sock, buf, len) < 0)
                return 1;
            fd = open(wabs, O_WRONLY | O_CREAT | O_TRUNC, 0600);
            if (fd < 0 || write_full(fd, buf, len) < 0)
                err = EIO;
            if (fd >= 0)
                close(fd);
            snprintf(url, sizeof(url), "disk?op=write&off=%" PRIu64 "&len=%u", from, len);
            if (!err && fscmd_xhr(url, wrel, rrel) != 0)
                err = EIO;
            break;
        }
        case NBD_CMD_FLUSH:
            if (fscmd_xhr("disk?op=flush", NULL, rrel) != 0)
                err = EIO;
            break;
        case NBD_CMD_TRIM:
            snprintf(url, sizeof(url), "disk?op=trim&off=%" PRIu64 "&len=%u", from, len);
            if (fscmd_xhr(url, NULL, rrel) != 0)
                err = EIO;
            break;
        case NBD_CMD_DISC:
            return 0;
        default:
            err = EINVAL;
        }
        rep.error = htobe32(err);
        if (write_full(sock, &rep, sizeof(rep)) < 0)
            return 1;
    }
    return 0;
}

static int cmd_nbd(const char *dev, uint64_t size)
{
    int sv[2], nbd;
    pid_t pid;

    /* Read-only fd: a writer would block mounting (BLK_DEV_WRITE_MOUNTED=n). */
    nbd = open(dev, O_RDONLY);
    if (nbd < 0)
        die("open %s: %s", dev, strerror(errno));
    if (socketpair(AF_UNIX, SOCK_STREAM, 0, sv) < 0)
        die("socketpair: %s", strerror(errno));
    ioctl(nbd, NBD_CLEAR_SOCK);
    if (ioctl(nbd, NBD_SET_BLKSIZE, 4096UL) < 0 ||
        ioctl(nbd, NBD_SET_SIZE_BLOCKS, (unsigned long)(size / 4096)) < 0)
        die("nbd size: %s", strerror(errno));
    ioctl(nbd, NBD_SET_FLAGS, (unsigned long)(NBD_FLAG_HAS_FLAGS | NBD_FLAG_SEND_FLUSH));
    ioctl(nbd, NBD_SET_TIMEOUT, 0UL);
    if (ioctl(nbd, NBD_SET_SOCK, sv[0]) < 0)
        die("NBD_SET_SOCK: %s", strerror(errno));

    pid = fork();
    if (pid < 0)
        die("fork: %s", strerror(errno));
    if (pid == 0) {
        /* Kernel side: blocks until disconnect. */
        close(sv[1]);
        if (ioctl(nbd, NBD_DO_IT) < 0 && errno != EPIPE)
            fprintf(stderr, "tdio: NBD_DO_IT: %s\n", strerror(errno));
        ioctl(nbd, NBD_CLEAR_QUE);
        ioctl(nbd, NBD_CLEAR_SOCK);
        _exit(0);
    }
    close(sv[0]);
    signal(SIGTERM, on_signal);
    signal(SIGINT, on_signal);
    signal(SIGPIPE, SIG_IGN);
    /* Tell the parent shell we are up (it can now mount). */
    fprintf(stderr, "tdio: %s ready (%" PRIu64 " bytes)\n", dev, size);
    int rc = serve_nbd(sv[1]);
    ioctl(nbd, NBD_DISCONNECT);
    close(sv[1]);
    waitpid(pid, NULL, 0);
    return rc;
}

/* ---- tdio share: FUSE filesystem backed by the host --share directory ------
 *
 * Every operation is one request: share?op=<op>&path=<path>[&...], with the
 * data of a write as the POST body. The reply is a little-endian int32
 * (0, or -errno; for read/write the byte count) followed by the payload.
 * Single-threaded (-s): one request in flight, one pair of work files.
 */

static char sh_qrel[256], sh_qabs[256], sh_rrel[256], sh_rabs[256];
static char *sh_buf;
static size_t sh_cap;

static void urlenc(char *out, size_t max, const char *in)
{
    static const char hex[] = "0123456789ABCDEF";
    size_t o = 0;
    for (; *in && o + 4 < max; in++) {
        unsigned char c = *in;
        if ((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
            c == '/' || c == '-' || c == '_' || c == '.' || c == '~') {
            out[o++] = c;
        } else {
            out[o++] = '%';
            out[o++] = hex[c >> 4];
            out[o++] = hex[c & 15];
        }
    }
    out[o] = 0;
}

/* Returns the status word; payload and plen point into sh_buf. */
static int sh_call(const char *op, const char *path, const char *extra,
                   const void *body, size_t blen, char **payload, size_t *plen)
{
    char url[3072], epath[2048];
    struct stat st;
    int fd, rc;
    urlenc(epath, sizeof(epath), path);
    snprintf(url, sizeof(url), "share?op=%s&path=%s%s", op, epath, extra ? extra : "");
    if (body) {
        fd = open(sh_qabs, O_WRONLY | O_CREAT | O_TRUNC, 0600);
        if (fd < 0 || write_full(fd, body, blen) < 0) {
            if (fd >= 0)
                close(fd);
            return -EIO;
        }
        close(fd);
    }
    if (fscmd_xhr(url, body ? sh_qrel : NULL, sh_rrel) != 0)
        return -EIO;
    fd = open_response(sh_rabs);
    if (fd < 0 || fstat(fd, &st) < 0 || st.st_size < 4) {
        if (fd >= 0)
            close(fd);
        return -EIO;
    }
    if ((size_t)st.st_size + 1 > sh_cap) {
        free(sh_buf);
        sh_cap = st.st_size + 1;
        sh_buf = malloc(sh_cap);
    }
    rc = read_full(fd, sh_buf, st.st_size);
    close(fd);
    if (rc < 0)
        return -EIO;
    sh_buf[st.st_size] = 0;
    rc = (int)((unsigned char)sh_buf[0] | (unsigned char)sh_buf[1] << 8 |
               (unsigned char)sh_buf[2] << 16 | (uint32_t)(unsigned char)sh_buf[3] << 24);
    if (payload)
        *payload = sh_buf + 4;
    if (plen)
        *plen = st.st_size - 4;
    return rc;
}

/* "mode size mtime_s mtime_ns atime_s ctime_s nlink" */
static void sh_parse_stat(const char *p, struct stat *st)
{
    unsigned mode = 0;
    unsigned long long size = 0, nlink = 1;
    long long mt = 0, mtn = 0, at = 0, ct = 0;
    sscanf(p, "%o %llu %lld %lld %lld %lld %llu", &mode, &size, &mt, &mtn, &at, &ct, &nlink);
    memset(st, 0, sizeof(*st));
    st->st_mode = mode;
    st->st_size = size;
    st->st_nlink = nlink;
    st->st_blksize = 4096;
    st->st_blocks = (size + 511) / 512;
    st->st_mtim.tv_sec = mt;
    st->st_mtim.tv_nsec = mtn;
    st->st_atim.tv_sec = at;
    st->st_ctim.tv_sec = ct;
}

static int sh_getattr(const char *path, struct stat *st, struct fuse_file_info *fi)
{
    char *p;
    (void)fi;
    int rc = sh_call("getattr", path, NULL, NULL, 0, &p, NULL);
    if (rc == 0)
        sh_parse_stat(p, st);
    return rc;
}

static int hexval(int c) { return c <= '9' ? c - '0' : (c | 32) - 'a' + 10; }

static int sh_readdir(const char *path, void *dbuf, fuse_fill_dir_t fill, off_t off,
                      struct fuse_file_info *fi, enum fuse_readdir_flags flags)
{
    char *p, *line, *save, name[1024];
    size_t len;
    (void)off; (void)fi; (void)flags;
    int rc = sh_call("readdir", path, NULL, NULL, 0, &p, &len);
    if (rc != 0)
        return rc;
    fill(dbuf, ".", NULL, 0, 0);
    fill(dbuf, "..", NULL, 0, 0);
    /* lines: "<url-encoded name> <stat fields>" */
    for (line = strtok_r(p, "\n", &save); line; line = strtok_r(NULL, "\n", &save)) {
        char *sp = strchr(line, ' ');
        struct stat st;
        size_t o = 0;
        if (!sp)
            continue;
        for (char *c = line; c < sp && o + 1 < sizeof(name); c++) {
            if (*c == '%' && c + 2 < sp) {
                name[o++] = hexval(c[1]) << 4 | hexval(c[2]);
                c += 2;
            } else {
                name[o++] = *c;
            }
        }
        name[o] = 0;
        sh_parse_stat(sp + 1, &st);
        fill(dbuf, name, &st, 0, FUSE_FILL_DIR_PLUS);
    }
    return 0;
}

static int sh_readlink(const char *path, char *out, size_t size)
{
    char *p;
    size_t len;
    int rc = sh_call("readlink", path, NULL, NULL, 0, &p, &len);
    if (rc != 0)
        return rc;
    if (len >= size)
        len = size - 1;
    memcpy(out, p, len);
    out[len] = 0;
    return 0;
}

static int sh_open(const char *path, struct fuse_file_info *fi)
{
    char extra[64];
    /* The kernel leaves it to us to empty a file that is opened with O_TRUNC. */
    snprintf(extra, sizeof(extra), "&flags=%d%s", fi->flags & O_ACCMODE, fi->flags & O_TRUNC ? "&trunc=1" : "");
    return sh_call("open", path, extra, NULL, 0, NULL, NULL);
}

static int sh_read(const char *path, char *buf, size_t size, off_t off, struct fuse_file_info *fi)
{
    char extra[96], *p;
    size_t len;
    (void)fi;
    snprintf(extra, sizeof(extra), "&off=%lld&len=%zu", (long long)off, size);
    int rc = sh_call("read", path, extra, NULL, 0, &p, &len);
    if (rc < 0)
        return rc;
    if (len > size)
        len = size;
    memcpy(buf, p, len);
    return (int)len;
}

static int sh_write(const char *path, const char *buf, size_t size, off_t off, struct fuse_file_info *fi)
{
    char extra[96];
    (void)fi;
    snprintf(extra, sizeof(extra), "&off=%lld&len=%zu", (long long)off, size);
    return sh_call("write", path, extra, buf, size, NULL, NULL);
}

static int sh_mode_op(const char *op, const char *path, mode_t mode)
{
    char extra[32];
    snprintf(extra, sizeof(extra), "&mode=%o", (unsigned)mode & 07777);
    return sh_call(op, path, extra, NULL, 0, NULL, NULL);
}

static int sh_create(const char *path, mode_t mode, struct fuse_file_info *fi)
{
    char extra[64];
    /* The host can have made the file since the kernel looked. */
    snprintf(extra, sizeof(extra), "&mode=%o%s%s", (unsigned)mode & 07777,
             fi->flags & O_TRUNC ? "&trunc=1" : "", fi->flags & O_EXCL ? "&excl=1" : "");
    return sh_call("create", path, extra, NULL, 0, NULL, NULL);
}
static int sh_mkdir(const char *path, mode_t mode) { return sh_mode_op("mkdir", path, mode); }
static int sh_chmod(const char *path, mode_t mode, struct fuse_file_info *fi)
{
    (void)fi;
    return sh_mode_op("chmod", path, mode);
}
static int sh_unlink(const char *path) { return sh_call("unlink", path, NULL, NULL, 0, NULL, NULL); }
static int sh_rmdir(const char *path) { return sh_call("rmdir", path, NULL, NULL, 0, NULL, NULL); }

static int sh_rename(const char *from, const char *to, unsigned int flags)
{
    char extra[2100], eto[2048];
    if (flags)
        return -EINVAL;
    urlenc(eto, sizeof(eto), to);
    snprintf(extra, sizeof(extra), "&to=%s", eto);
    return sh_call("rename", from, extra, NULL, 0, NULL, NULL);
}

static int sh_symlink(const char *target, const char *path)
{
    char extra[2100], et[2048];
    urlenc(et, sizeof(et), target);
    snprintf(extra, sizeof(extra), "&target=%s", et);
    return sh_call("symlink", path, extra, NULL, 0, NULL, NULL);
}

static int sh_truncate(const char *path, off_t size, struct fuse_file_info *fi)
{
    char extra[64];
    /* fi: ftruncate(), of a file that was opened for writing */
    snprintf(extra, sizeof(extra), "&size=%lld%s", (long long)size, fi ? "&opened=1" : "");
    return sh_call("truncate", path, extra, NULL, 0, NULL, NULL);
}

static long long ts_ns(const struct timespec *t)
{
    if (t->tv_nsec == UTIME_OMIT)
        return -2;
    if (t->tv_nsec == UTIME_NOW) {
        struct timespec now;
        clock_gettime(CLOCK_REALTIME, &now);
        return now.tv_sec * 1000000000LL + now.tv_nsec;
    }
    return t->tv_sec * 1000000000LL + t->tv_nsec;
}

static int sh_utimens(const char *path, const struct timespec tv[2], struct fuse_file_info *fi)
{
    char extra[96];
    (void)fi;
    if (!tv)
        return sh_call("utimens", path, "&atime=-1&mtime=-1", NULL, 0, NULL, NULL);
    snprintf(extra, sizeof(extra), "&atime=%lld&mtime=%lld", ts_ns(&tv[0]), ts_ns(&tv[1]));
    return sh_call("utimens", path, extra, NULL, 0, NULL, NULL);
}

static int sh_chown(const char *path, uid_t uid, gid_t gid, struct fuse_file_info *fi)
{
    (void)path; (void)uid; (void)gid; (void)fi;
    return 0; /* host files keep the launcher user's ownership */
}

static int sh_statfs(const char *path, struct statvfs *sv)
{
    char *p;
    unsigned long long bsize = 4096, blocks = 0, bfree = 0, bavail = 0;
    int rc = sh_call("statfs", path, NULL, NULL, 0, &p, NULL);
    if (rc != 0)
        return rc;
    sscanf(p, "%llu %llu %llu %llu", &bsize, &blocks, &bfree, &bavail);
    memset(sv, 0, sizeof(*sv));
    sv->f_bsize = sv->f_frsize = bsize;
    sv->f_blocks = blocks;
    sv->f_bfree = bfree;
    sv->f_bavail = bavail;
    sv->f_namemax = 255;
    return 0;
}

static int sh_fsync(const char *path, int datasync, struct fuse_file_info *fi)
{
    (void)path; (void)datasync; (void)fi;
    return 0; /* every write already reached the host */
}

static void *sh_init(struct fuse_conn_info *conn, struct fuse_config *cfg)
{
    /* Large transfers: each request is one round trip to the host. */
    conn->max_read = 1 << 20;
    conn->max_write = 1 << 20;
    /* Short caches: the host side may change the directory at any time. */
    cfg->entry_timeout = 1;
    cfg->attr_timeout = 1;
    cfg->negative_timeout = 0;
    cfg->use_ino = 0;
    cfg->direct_io = 0;
    cfg->kernel_cache = 0;
    cfg->auto_cache = 1;
    return NULL;
}

static const struct fuse_operations sh_ops = {
    .init = sh_init,
    .getattr = sh_getattr,
    .readdir = sh_readdir,
    .readlink = sh_readlink,
    .open = sh_open,
    .read = sh_read,
    .write = sh_write,
    .create = sh_create,
    .mkdir = sh_mkdir,
    .unlink = sh_unlink,
    .rmdir = sh_rmdir,
    .rename = sh_rename,
    .symlink = sh_symlink,
    .truncate = sh_truncate,
    .chmod = sh_chmod,
    .chown = sh_chown,
    .utimens = sh_utimens,
    .statfs = sh_statfs,
    .fsync = sh_fsync,
};

static int cmd_share(const char *mnt)
{
    char *args[] = {
        "tdio-share", (char *)mnt, "-f", "-s", "-o",
        "fsname=host,subtype=tinydock,allow_other,max_read=1048576", NULL,
    };
    setup_workdir("share-q", sh_qrel, sh_qabs, sizeof(sh_qrel));
    setup_workdir("share-r", sh_rrel, sh_rabs, sizeof(sh_rrel));
    return fuse_main(6, args, &sh_ops, NULL);
}

/* Copy one way until the end, and pass the end on: docker attach sends its
 * own while output still comes. */
static void copy_way(int from, int to)
{
    char buf[65536];
    ssize_t n;
    while ((n = read(from, buf, sizeof(buf))) > 0 || (n < 0 && errno == EINTR))
        if (n > 0 && write_full(to, buf, n))
            break;
    if (n)
        shutdown(from, SHUT_RDWR);
    shutdown(to, SHUT_WR);
}

static int cmd_socket(const char *path, const char *ip, int port)
{
    struct sockaddr_un un = { .sun_family = AF_UNIX };
    struct sockaddr_in in = { .sin_family = AF_INET, .sin_port = htons(port) };
    int listener = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (strlen(path) >= sizeof(un.sun_path) || inet_pton(AF_INET, ip, &in.sin_addr) != 1)
        die("bad address");
    strcpy(un.sun_path, path);
    unlink(path);
    if (listener < 0 || bind(listener, (struct sockaddr *)&un, sizeof(un)) || listen(listener, 128))
        die("%s: %s", path, strerror(errno));
    signal(SIGCHLD, SIG_IGN);
    signal(SIGPIPE, SIG_IGN);
    for (;;) {
        int client = accept(listener, NULL, NULL);
        if (client < 0) {
            nap(10000000);
            continue;
        }
        if (fork() == 0) {
            int server = socket(AF_INET, SOCK_STREAM, 0);
            close(listener);
            if (server < 0 || connect(server, (struct sockaddr *)&in, sizeof(in)))
                _exit(1);
            pid_t back = fork();
            if (back < 0)
                _exit(1);
            if (back)
                copy_way(client, server);
            else
                copy_way(server, client);
            _exit(0);
        }
        close(client);
    }
}

/* ---- tdio exec: one command or shell for `tinydock exec` --------------------
 *
 * Prints a TCP port and goes to the background. The launcher connects to it
 * and starts with the token, so that a container cannot take its place. Then
 * both sides send frames: a type, the length (little-endian u32) and the data.
 *   to here:   S tty, columns, rows (u8, u16, u16), then folder, TERM and the
 *              arguments, each ending in NUL    I input    E end of input
 *              W columns, rows    K signal (u8)
 *   from here: O output    F errors    X exit code (i32)
 */
#define EXEC_MAX 65536

static int read_all(int fd, void *buf, size_t len)
{
    char *p = buf;
    while (len) {
        ssize_t n = read(fd, p, len);
        if (n < 0 && errno == EINTR)
            continue;
        if (n <= 0)
            return -1;
        p += n;
        len -= n;
    }
    return 0;
}

static int send_frame(int fd, char type, const void *data, uint32_t len)
{
    char head[5] = { type };
    uint32_t le = htole32(len);
    memcpy(head + 1, &le, 4);
    return write_full(fd, head, 5) < 0 || (len && write_full(fd, data, len) < 0) ? -1 : 0;
}

static int read_frame(int fd, char *type, char *data, uint32_t *len)
{
    char head[5];
    if (read_all(fd, head, 5))
        return -1;
    *type = head[0];
    memcpy(len, head + 1, 4);
    *len = le32toh(*len);
    return *len > EXEC_MAX || read_all(fd, data, *len) ? -1 : 0;
}

static struct winsize exec_size(const char *p)
{
    uint16_t cols, rows;
    memcpy(&cols, p, 2);
    memcpy(&rows, p + 2, 2);
    return (struct winsize){ .ws_col = le16toh(cols), .ws_row = le16toh(rows) };
}

/* Sends what fd has. Returns 0 at its end, -1 when the connection is gone. */
static int exec_output(int sock, char type, int fd, char *buf)
{
    ssize_t n = read(fd, buf, EXEC_MAX);
    if (n < 0 && (errno == EINTR || errno == EAGAIN))
        return 1;
    if (n <= 0) /* a terminal without a program gives EIO */
        return 0;
    return send_frame(sock, type, buf, n) ? -1 : 1;
}

static int exec_session(int sock)
{
    static char in[EXEC_MAX + 1], out[EXEC_MAX];
    char type, *args[1024];
    uint32_t len;
    int n = 0, to, from[2] = { -1, -1 };
    pid_t pid;

    if (read_frame(sock, &type, in, &len) || type != 'S' || len < 8 || in[len - 1])
        return 1;
    int tty = in[0];
    struct winsize size = exec_size(in + 1);
    for (char *p = in + 5; p < in + len && n < 1023; p += strlen(p) + 1)
        args[n++] = p;
    args[n] = NULL;
    if (n < 2)
        return 1;

    sigset_t chld, old;
    sigemptyset(&chld);
    sigaddset(&chld, SIGCHLD);
    sigprocmask(SIG_BLOCK, &chld, &old);
    int exits = signalfd(-1, &chld, SFD_CLOEXEC | SFD_NONBLOCK);

    if (tty) {
        pid = forkpty(&to, NULL, NULL, &size);
        from[0] = to;
    } else {
        int p[3][2];
        for (int i = 0; i < 3; i++)
            if (pipe2(p[i], O_CLOEXEC))
                die("pipe: %s", strerror(errno));
        pid = fork();
        if (pid == 0) {
            setsid();
            dup2(p[0][0], 0);
            dup2(p[1][1], 1);
            dup2(p[2][1], 2);
        } else {
            close(p[0][0]);
            close(p[1][1]);
            close(p[2][1]);
            to = p[0][1];
            from[0] = p[1][0];
            from[1] = p[2][0];
        }
    }
    if (pid < 0)
        die("fork: %s", strerror(errno));
    if (pid == 0) {
        static char *shell[] = { "sh", "-l", NULL };
        char **command = args[2] ? args + 2 : shell;
        sigprocmask(SIG_SETMASK, &old, NULL);
        signal(SIGPIPE, SIG_DFL);
        signal(SIGHUP, SIG_DFL);
        // The agent was started with & by a script, which ignores these two.
        signal(SIGINT, SIG_DFL);
        signal(SIGQUIT, SIG_DFL);
        if (*args[1])
            setenv("TERM", args[1], 1);
        setenv("HOME", "/root", 0);
        if (chdir(*args[0] ? args[0] : "/root") && *args[0]) {
            fprintf(stderr, "%s: %s\n", args[0], strerror(errno));
            _exit(126);
        }
        execvp(command[0], command);
        fprintf(stderr, "%s: %s\n", command[0], errno == ENOENT ? "not found in the VM" : strerror(errno));
        _exit(errno == ENOENT ? 127 : 126);
    }

    fcntl(to, F_SETFL, O_NONBLOCK);
    for (int i = 0; i < 2; i++)
        if (from[i] >= 0)
            fcntl(from[i], F_SETFL, O_NONBLOCK);
    size_t off = 0, pending = 0;
    int ended = 0, status = -1, lost = 0;
    while (!lost) {
        /* The next frame waits until the program has taken the input before it. */
        struct pollfd p[5] = {
            { .fd = exits, .events = POLLIN },
            { .fd = from[0], .events = POLLIN },
            { .fd = from[1], .events = POLLIN },
            { .fd = pending ? to : -1, .events = POLLOUT },
            { .fd = sock, .events = pending ? 0 : POLLIN },
        };
        if (poll(p, 5, -1) < 0 && errno != EINTR)
            break;
        if (p[0].revents) {
            struct signalfd_siginfo info;
            pid_t gone;
            int s;
            while (read(exits, &info, sizeof(info)) > 0)
                ;
            while ((gone = waitpid(-1, &s, WNOHANG)) > 0)
                if (gone == pid)
                    status = WIFSIGNALED(s) ? 128 + WTERMSIG(s) : WEXITSTATUS(s);
        }
        for (int i = 0; i < 2 && !lost; i++) {
            if (from[i] < 0 || !p[1 + i].revents)
                continue;
            int more = exec_output(sock, i ? 'F' : 'O', from[i], out);
            if (more < 0)
                lost = 1;
            else if (!more) {
                if (from[i] != to)
                    close(from[i]);
                from[i] = -1;
            }
        }
        if (status >= 0) {
            /* What it left in the pipes. Programs that it started can go on. */
            for (int i = 0; i < 2 && !lost; i++) {
                struct pollfd rest = { .fd = from[i], .events = POLLIN };
                while (from[i] >= 0 && poll(&rest, 1, 0) > 0 && !lost) {
                    int more = exec_output(sock, i ? 'F' : 'O', from[i], out);
                    if (!more)
                        break;
                    lost = more < 0;
                }
            }
            int32_t code = htole32(status);
            send_frame(sock, 'X', &code, 4);
            /* Input that nobody read would make close() drop what is on its way. */
            struct timeval limit = { .tv_sec = 5 };
            setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof(limit));
            shutdown(sock, SHUT_WR);
            while (read(sock, in, EXEC_MAX) > 0)
                ;
            return 0;
        }
        if (pending && p[3].revents) {
            ssize_t w = write(to, in + off, pending);
            if (w > 0) {
                off += w;
                pending -= w;
            } else if (w < 0 && errno != EAGAIN && errno != EINTR) {
                pending = 0; /* it reads no more */
                ended = 1;
            }
        }
        if (!pending && p[4].revents) {
            if (read_frame(sock, &type, in, &len)) {
                lost = 1;
            } else if (type == 'I' && !ended) {
                off = 0;
                pending = len;
            } else if (type == 'E' && !ended && !tty) {
                close(to);
                ended = 1;
            } else if (type == 'W' && tty && len == 4) {
                size = exec_size(in);
                ioctl(to, TIOCSWINSZ, &size);
            } else if (type == 'K' && len == 1) {
                kill(-pid, in[0]);
            }
        }
    }
    kill(-pid, SIGHUP);
    kill(-pid, SIGCONT);
    return 1;
}

static int cmd_exec(const char *token)
{
    struct sockaddr_in in = { .sin_family = AF_INET };
    socklen_t size = sizeof(in);
    size_t len = strlen(token);
    char got[128];
    int listener = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0), one = 1;
    if (len < 16 || len > sizeof(got))
        die("bad token");
    if (listener < 0 || bind(listener, (struct sockaddr *)&in, sizeof(in)) || listen(listener, 8) ||
        getsockname(listener, (struct sockaddr *)&in, &size))
        die("exec: %s", strerror(errno));
    printf("%d\n", ntohs(in.sin_port));
    fflush(stdout);
    pid_t pid = fork();
    if (pid)
        return pid < 0;
    setsid();
    int null = open("/dev/null", O_RDWR);
    for (int fd = 0; fd < 3; fd++)
        dup2(null, fd);
    signal(SIGPIPE, SIG_IGN);
    for (;;) {
        struct pollfd p = { .fd = listener, .events = POLLIN };
        if (poll(&p, 1, 30000) <= 0)
            return 1;
        int sock = accept4(listener, NULL, NULL, SOCK_CLOEXEC);
        struct timeval limit = { .tv_sec = 5 }, none = { 0 };
        if (sock < 0)
            continue;
        setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, &limit, sizeof(limit));
        unsigned char wrong = read_all(sock, got, len) != 0;
        for (size_t i = 0; i < len; i++)
            wrong |= got[i] ^ token[i];
        if (!wrong) {
            close(listener);
            setsockopt(sock, SOL_SOCKET, SO_RCVTIMEO, &none, sizeof(none));
            setsockopt(sock, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
            return exec_session(sock);
        }
        close(sock);
    }
}

int main(int argc, char **argv)
{
    if (argc == 2 && (!strcmp(argv[1], "gzip") || !strcmp(argv[1], "gunzip")))
        return cmd_filter(argv[1]);
    if (argc >= 4 && !strcmp(argv[1], "nbd")) {
        return cmd_nbd(argv[2], strtoull(argv[3], NULL, 0));
    }
    if (argc >= 3 && !strcmp(argv[1], "cat"))
        return cmd_cat(argv[2], argc >= 4 ? strtoul(argv[3], NULL, 0) : (8u << 20));
    if (argc == 3 && !strcmp(argv[1], "agent"))
        return cmd_agent(argv[2]);
    if (argc >= 4 && !strcmp(argv[1], "get"))
        return cmd_get(argv[2], argv[3]);
    if (argc >= 3 && !strcmp(argv[1], "post"))
        return cmd_post(argv[2]);
    if (argc >= 2 && !strcmp(argv[1], "clock"))
        return cmd_clock(argc >= 3 ? strtod(argv[2], NULL) : 0);
    if (argc >= 3 && !strcmp(argv[1], "share"))
        return cmd_share(argv[2]);
    if (argc == 5 && !strcmp(argv[1], "socket"))
        return cmd_socket(argv[2], argv[3], atoi(argv[4]));
    if (argc == 3 && !strcmp(argv[1], "exec"))
        return cmd_exec(argv[2]);
    if (argc == 2 && !strcmp(argv[1], "reseed"))
        return cmd_reseed();
    fprintf(stderr,
            "usage: tdio gzip | gunzip | nbd <dev> <size> | cat <path> [chunk] | get <path> <out-file> | post <path> | share <mnt> | socket <path> <ip> <port> | agent <poll-path> | exec <token> | clock [min-step-ms] | reseed\n");
    return 2;
}
