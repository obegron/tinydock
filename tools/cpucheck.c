// Guest side of tools/cpu-correctness.mjs: instruction results the emulator
// has gotten wrong before, checked against the architectural definition.
//
//   gcc -O2 -static -mavx2 -o out/cpucheck tools/cpucheck.c
//
// Prints one line per failure and a summary; exits 1 on any failure.
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <immintrin.h>

static unsigned failures, checks;

static void expect(const char *what, uint64_t count, uint64_t got, uint64_t want) {
    checks++;
    if (got == want) return;
    failures++;
    printf("FAIL %s count=%llu got=%016llx want=%016llx\n", what,
           (unsigned long long)count, (unsigned long long)got, (unsigned long long)want);
}

// ---- packed shifts: counts >= element width give 0 (logical) or the sign (arithmetic)
static uint64_t ref_srl(uint64_t v, uint64_t c, int bits) {
    uint64_t mask = bits == 64 ? ~0ull : (1ull << bits) - 1;
    return c >= (uint64_t)bits ? 0 : (v & mask) >> c;
}
static uint64_t ref_sll(uint64_t v, uint64_t c, int bits) {
    uint64_t mask = bits == 64 ? ~0ull : (1ull << bits) - 1;
    return c >= (uint64_t)bits ? 0 : (v << c) & mask;
}
static uint64_t ref_sra(uint64_t v, uint64_t c, int bits) {
    int64_t s = bits == 64 ? (int64_t)v : bits == 32 ? (int32_t)v : (int16_t)v;
    uint64_t mask = bits == 64 ? ~0ull : (1ull << bits) - 1;
    if (c >= (uint64_t)bits) c = bits - 1;
    return (uint64_t)(s >> c) & mask;
}

#define REG_SHIFT(name, insn, bits, ref)                                          \
    static void name(uint64_t v, uint64_t c) {                                    \
        __m128i x = _mm_set1_epi64x((long long)v), n = _mm_set_epi64x(0, (long long)c); \
        __asm__(insn " %1, %0" : "+x"(x) : "x"(n));                               \
        uint64_t mask = bits == 64 ? ~0ull : (1ull << bits) - 1;                  \
        expect(insn " xmm,xmm", c, (uint64_t)_mm_cvtsi128_si64(x) & mask, ref(v, c, bits)); \
    }
REG_SHIFT(t_psrlq, "psrlq", 64, ref_srl)
REG_SHIFT(t_psllq, "psllq", 64, ref_sll)
REG_SHIFT(t_psrld, "psrld", 32, ref_srl)
REG_SHIFT(t_pslld, "pslld", 32, ref_sll)
REG_SHIFT(t_psrad, "psrad", 32, ref_sra)
REG_SHIFT(t_psrlw, "psrlw", 16, ref_srl)
REG_SHIFT(t_psraw, "psraw", 16, ref_sra)

#define IMM_SHIFT(insn, bits, ref, imm)                                           \
    do {                                                                          \
        __m128i x = _mm_set1_epi64x((long long)v);                                \
        __asm__(insn " $" #imm ", %0" : "+x"(x));                                 \
        uint64_t mask = bits == 64 ? ~0ull : (1ull << bits) - 1;                  \
        expect(insn " imm", imm, (uint64_t)_mm_cvtsi128_si64(x) & mask, ref(v, imm, bits)); \
    } while (0)

static void imm_shifts(uint64_t v) {
    IMM_SHIFT("psrlq", 64, ref_srl, 63); IMM_SHIFT("psrlq", 64, ref_srl, 64);
    IMM_SHIFT("psrlq", 64, ref_srl, 65); IMM_SHIFT("psrlq", 64, ref_srl, 255);
    IMM_SHIFT("psllq", 64, ref_sll, 64); IMM_SHIFT("psllq", 64, ref_sll, 65);
    IMM_SHIFT("psrld", 32, ref_srl, 32); IMM_SHIFT("psrlw", 16, ref_srl, 16);
}

static void avx2_shifts(uint64_t v, uint64_t c) {
    // VEX forms: vpsrlq ymm, ymm, xmm and per-element vpsrlvq / vpsllvq.
    __m256i x = _mm256_set1_epi64x((long long)v);
    __m128i n = _mm_set_epi64x(0, (long long)c);
    __m256i r;
    __asm__("vpsrlq %2, %1, %0" : "=x"(r) : "x"(x), "x"(n));
    expect("vpsrlq ymm,xmm", c, (uint64_t)_mm256_extract_epi64(r, 3), ref_srl(v, c, 64));
    __m256i cv = _mm256_set1_epi64x((long long)c);
    __asm__("vpsrlvq %2, %1, %0" : "=x"(r) : "x"(x), "x"(cv));
    expect("vpsrlvq", c, (uint64_t)_mm256_extract_epi64(r, 2), ref_srl(v, c, 64));
    __asm__("vpsllvq %2, %1, %0" : "=x"(r) : "x"(x), "x"(cv));
    expect("vpsllvq", c, (uint64_t)_mm256_extract_epi64(r, 1), ref_sll(v, c, 64));
}

// ---- REP MOVS with overlapping buffers: each iteration reads one whole
// element, then writes it (Intel SDM), so a forward copy with the
// destination just after the source replicates the first elements.
static void model_movs(uint8_t *mem, size_t src, size_t dst, size_t count, size_t size, int down) {
    for (size_t i = 0; i < count; i++) {
        uint8_t tmp[8];
        memcpy(tmp, mem + src, size);
        memcpy(mem + dst, tmp, size);
        if (down) { src -= size; dst -= size; } else { src += size; dst += size; }
    }
}

static void run_movs(uint8_t *mem, size_t src, size_t dst, size_t count, size_t size, int down) {
    void *s = mem + src, *d = mem + dst;
    size_t c = count;
    if (down) __asm__ volatile("std");
    switch (size) {
    case 1: __asm__ volatile("rep movsb" : "+S"(s), "+D"(d), "+c"(c) :: "memory"); break;
    case 2: __asm__ volatile("rep movsw" : "+S"(s), "+D"(d), "+c"(c) :: "memory"); break;
    case 4: __asm__ volatile("rep movsl" : "+S"(s), "+D"(d), "+c"(c) :: "memory"); break;
    case 8: __asm__ volatile("rep movsq" : "+S"(s), "+D"(d), "+c"(c) :: "memory"); break;
    }
    if (down) __asm__ volatile("cld");
}

static void movs_checks(void) {
    const size_t span = 3 * 4096;
    uint8_t *mem = mmap(NULL, span, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    uint8_t *ref = malloc(span);
    if (mem == MAP_FAILED || !ref) { puts("FAIL mmap"); failures++; return; }
    static const size_t sizes[] = {1, 2, 4, 8};
    // Source near the start of a page, near a page end (copies cross pages), and mid-page.
    static const size_t bases[] = {4096, 2 * 4096 - 200, 4096 + 1000};
    static const size_t counts[] = {1, 2, 3, 7, 64, 300};
    for (size_t si = 0; si < 4; si++)
    for (size_t bi = 0; bi < 3; bi++)
    for (size_t ci = 0; ci < 6; ci++)
    for (int down = 0; down < 2; down++)
    for (long off = -17; off <= 17; off++) {
        size_t size = sizes[si], count = counts[ci], src = bases[bi];
        size_t bytes = size * count;
        if (down) src += bytes - size;           // RSI/RDI point at the last element
        long dst = (long)src + off;
        if (dst < 64 || (size_t)dst + bytes + 64 > span || src < bytes + 64) continue;
        for (size_t i = 0; i < span; i++) mem[i] = ref[i] = (uint8_t)(i * 131 + 7);
        model_movs(ref, src, (size_t)dst, count, size, down);
        run_movs(mem, src, (size_t)dst, count, size, down);
        checks++;
        if (memcmp(mem, ref, span)) {
            failures++;
            size_t i = 0;
            while (mem[i] == ref[i]) i++;
            printf("FAIL rep movs%zu %s count=%zu src=%zu off=%ld first diff at %zu\n",
                   size, down ? "down" : "up", count, src, off, i);
        }
    }
    munmap(mem, span);
    free(ref);
}

int main(void) {
    static const uint64_t values[] = {0x8000000000000001ull, 0xfedcba9876543210ull, 0x7fffffffffffffffull};
    static const uint64_t counts[] = {0, 1, 15, 16, 17, 31, 32, 33, 63, 64, 65, 127, 255, 1ull << 32, ~0ull};
    for (unsigned v = 0; v < 3; v++) {
        for (unsigned c = 0; c < sizeof counts / sizeof *counts; c++) {
            t_psrlq(values[v], counts[c]); t_psllq(values[v], counts[c]);
            t_psrld(values[v], counts[c]); t_pslld(values[v], counts[c]);
            t_psrad(values[v], counts[c]); t_psrlw(values[v], counts[c]);
            t_psraw(values[v], counts[c]);
            avx2_shifts(values[v], counts[c]);
        }
        imm_shifts(values[v]);
    }
    movs_checks();
    printf("%u of %u checks failed\n", failures, checks);
    return failures != 0;
}
