/*
 * tdio: fast host <-> guest I/O for tinydock, through the JSLinux 9p ".fscmd"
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
 *   tdio nbd /dev/nbd0 <size-bytes>   serve a block device backed by the host disk image
 *   tdio cat <path> [chunk-bytes]     stream host file http://tinydock.local/<path> to stdout
 *   tdio get <path> <out-file>        one request, response to a file (9p-relative path)
 *   tdio post <path>                  POST stdin to http://tinydock.local/<path>, print reply
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <linux/nbd.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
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

/* Read a 9p file produced by an xhr into buf; returns its size or -1. */
static ssize_t slurp(const char *abs, void *buf, size_t max)
{
    int fd = open(abs, O_RDONLY);
    ssize_t total = 0, n;
    if (fd < 0)
        return -1;
    while ((size_t)total < max && (n = read(fd, (char *)buf + total, max - total)) > 0)
        total += n;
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
    unlink(abs);
    free(buf);
    return 0;
}

static int cmd_get(const char *path, const char *out_rel)
{
    return fscmd_xhr(path, NULL, out_rel) == 0 ? 0 : 1;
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
    unlink(oabs);
    return rc == 0 ? 0 : 1;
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

int main(int argc, char **argv)
{
    if (argc >= 4 && !strcmp(argv[1], "nbd")) {
        return cmd_nbd(argv[2], strtoull(argv[3], NULL, 0));
    }
    if (argc >= 3 && !strcmp(argv[1], "cat"))
        return cmd_cat(argv[2], argc >= 4 ? strtoul(argv[3], NULL, 0) : (8u << 20));
    if (argc >= 4 && !strcmp(argv[1], "get"))
        return cmd_get(argv[2], argv[3]);
    if (argc >= 3 && !strcmp(argv[1], "post"))
        return cmd_post(argv[2]);
    fprintf(stderr,
            "usage: tdio nbd <dev> <size> | cat <path> [chunk] | get <path> <out-file> | post <path>\n");
    return 2;
}
