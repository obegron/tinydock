// Run only in the disposable benchmark guest. One outstanding 4 KiB
// request at a time, in a repeatable permutation of a preallocated file.
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

enum { BLOCK = 4096, COUNT = 512 };
static uint32_t buf[BLOCK / sizeof(uint32_t)] __attribute__((aligned(BLOCK)));

static void fail(const char *op) {
    perror(op);
    exit(1);
}

int main(int argc, char **argv) {
    if (argc != 3) return 2;
    int init = !strcmp(argv[1], "init");
    int read_only = !strcmp(argv[1], "read");
    if (!init && !read_only && strcmp(argv[1], "write")) return 2;
    int flags = init ? O_CREAT | O_EXCL | O_RDWR : O_DIRECT | (read_only ? O_RDONLY : O_RDWR);
    int fd = open("/mnt/data/random.dat", flags, 0600);
    if (fd < 0) fail("open");
    uint32_t trial = strtoul(argv[2], NULL, 10);
    uint32_t seed = trial + (read_only ? 100 : 0);
    unsigned order[COUNT];
    for (unsigned i = 0; i < COUNT; ++i) order[i] = i;
    for (unsigned i = COUNT - 1; i; --i) {
        seed = seed * 1664525u + 1013904223u;
        unsigned j = (seed >> 8) % (i + 1);
        unsigned tmp = order[j];
        order[j] = order[i];
        order[i] = tmp;
    }
    for (unsigned i = 0; i < COUNT; ++i) {
        unsigned index = init ? i : order[i];
        off_t off = index * BLOCK;
        uint32_t value = trial * COUNT + index;
        if (!read_only) {
            for (unsigned k = 0; k < BLOCK / 4; ++k) buf[k] = value + k;
        }
        ssize_t n = read_only ? pread(fd, buf, BLOCK, off) : pwrite(fd, buf, BLOCK, off);
        if (n != BLOCK) {
            if (n >= 0) errno = EIO;
            fail("transfer");
        }
        if (read_only) {
            for (unsigned k = 0; k < BLOCK / 4; ++k)
                if (buf[k] != value + k) {
                    fprintf(stderr, "mismatch at block %u word %u\n", index, k);
                    return 1;
                }
        } else if (!init && fdatasync(fd)) fail("fdatasync");
    }
    if (init && fsync(fd)) fail("fsync");
    if (close(fd)) fail("close");
    printf("%d\n", COUNT);
    return 0;
}
