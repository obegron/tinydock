// Guest side of tools/cpu-correctness.mjs: instruction results the emulator
// has gotten wrong before, checked against the architectural definition.
//
//   gcc -O2 -static -mavx2 -maes -mpclmul -mno-red-zone -o out/cpucheck tools/cpucheck.c
//
// Prints one line per failure and a summary; exits 1 on any failure.
#define _GNU_SOURCE
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <unistd.h>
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

// ---- an instruction across two pages, after the second page is remapped.
// The decoded copy must not survive, although the first page is unchanged.
static void page_split_check(void) {
    static const uint32_t results[] = {0x11111111, 0x22222222, 0x33333333};
    int fd = memfd_create("code", 0);
    if (fd < 0 || ftruncate(fd, 4 * 4096)) { perror("memfd"); exit(2); }
    uint8_t *file = mmap(NULL, 4 * 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    if (file == MAP_FAILED) { perror("mmap"); exit(2); }
    // mov eax, imm32; ret. The first page holds the opcode and one byte.
    file[4094] = 0xb8;
    file[4095] = 0x55;
    for (int i = 0; i < 3; i++) {
        memcpy(file + (i + 1) * 4096, &results[i], 3);
        file[(i + 1) * 4096 + 3] = 0xc3;
    }
    uint8_t *code = mmap(NULL, 2 * 4096, PROT_READ | PROT_EXEC, MAP_SHARED, fd, 0);
    if (code == MAP_FAILED) { perror("mmap"); exit(2); }
    for (int i = 0; i < 30; i++) {
        if (mmap(code + 4096, 4096, PROT_READ | PROT_EXEC, MAP_SHARED | MAP_FIXED, fd, (i % 3 + 1) * 4096) == MAP_FAILED) {
            perror("mmap"); exit(2);
        }
        uint32_t want = results[i % 3] << 8 | 0x55;
        for (int n = 0; n < 3; n++) expect("remapped page split", i, ((uint32_t (*)(void))(code + 4094))(), want);
    }
    munmap(code, 2 * 4096);
    munmap(file, 4 * 4096);
    close(fd);
}

// ---- a digest over many results, for comparison with a real CPU.
// The operands mix random values with the edges of each width.
static uint64_t state = 88172645463325252ull, digests[4];
static uint64_t rnd(void) {
    state ^= state << 13; state ^= state >> 7; state ^= state << 17;
    return state;
}
static uint64_t operand(void) {
    static const uint64_t edges[] = {0, 1, 2, 0x7f, 0x80, 0xffff, 0x7fffffff, 0x80000000, 0xffffffff, 0x100000000,
        0x7fffffffffffffff, 0x8000000000000000, 0x8000000000000001, 0xfffffffffffffffe, ~0ull, 0xffffffff00000000};
    uint64_t r = rnd();
    switch (r & 3) {
    case 0: return edges[(r >> 8) & 15];
    case 1: return rnd() >> ((r >> 8) & 63);
    case 2: return ~(rnd() >> ((r >> 8) & 63));
    default: return rnd();
    }
}
static void mix(int n, uint64_t v) {
    digests[n] = ((digests[n] << 7) | (digests[n] >> 57)) + (v ^ 0x9e3779b97f4a7c15ull);
}

static void integer_round(void) {
    uint64_t a = operand(), b = operand(), d = operand(), lo, hi, flags;
    __asm__("mulq %3" : "=a"(lo), "=d"(hi) : "a"(a), "r"(b) : "cc"); mix(0, lo); mix(0, hi);
    // CF and OF are the only flags that multiplication defines.
    __asm__("imulq %4\n\tpushfq\n\tpopq %2" : "=a"(lo), "=d"(hi), "=r"(flags) : "a"(a), "r"(b) : "cc");
    mix(0, lo); mix(0, hi); mix(0, flags & 0x801);
    lo = a;
    __asm__("imulq %2, %0\n\tpushfq\n\tpopq %1" : "+r"(lo), "=r"(flags) : "r"(b) : "cc"); mix(0, lo); mix(0, flags & 0x801);
    if (d) {
        // The quotient fits when the upper half is below the divisor.
        __asm__("divq %4" : "=a"(lo), "=d"(hi) : "a"(a), "d"(b % d), "r"(d) : "cc"); mix(0, lo); mix(0, hi);
        __asm__("divq %4" : "=a"(lo), "=d"(hi) : "a"(a), "d"(0ull), "r"(d) : "cc"); mix(0, lo); mix(0, hi);
        // Signed: keep the magnitude of the upper half below half the divisor.
        int64_t sd = (int64_t)d, top = 0;
        uint64_t magnitude = sd < 0 ? 0 - (uint64_t)sd : (uint64_t)sd;
        if (magnitude > 3) top = (int64_t)(b % (magnitude / 2 - 1 + (magnitude < 6)));
        if (b & 1) top = -top;
        if (magnitude > 3 && (uint64_t)(top < 0 ? -top : top) < magnitude / 2 - 1) {
            __asm__("idivq %4" : "=a"(lo), "=d"(hi) : "a"(a), "d"(top), "r"(d) : "cc"); mix(0, lo); mix(0, hi);
        }
    }
    uint32_t c = (uint32_t)rnd();
    mix(1, _mm_crc32_u64(c, a)); mix(1, _mm_crc32_u32(c, (uint32_t)a));
    mix(1, _mm_crc32_u16(c, (uint16_t)a)); mix(1, _mm_crc32_u8(c, (uint8_t)a));
}

// Condition flags: CF 1, PF 4, ZF 0x40, SF 0x80, OF 0x800.
#define ONE(width, insn, flags, in) do {                                          \
        uint##width##_t r_; uint64_t f_;                                          \
        __asm__(insn " %2, %0\n\tpushfq\n\tpopq %1" : "=&r"(r_), "=&r"(f_) : "r"((uint##width##_t)(in)) : "cc"); \
        mix(3, r_); mix(3, f_ & (flags));                                         \
    } while (0)
#define SAME(width, insn, in) do {                                                \
        uint##width##_t r_ = (uint##width##_t)(in); uint64_t f_;                  \
        __asm__(insn " %0, %0\n\tpushfq\n\tpopq %1" : "+r"(r_), "=&r"(f_) : : "cc"); \
        mix(3, r_); mix(3, f_ & 0x8c5);                                           \
    } while (0)
static void bit_round(void) {
    uint64_t a = operand(), b = operand(), r, f;
    ONE(64, "tzcntq", 0x41, a); ONE(32, "tzcntl", 0x41, a); ONE(16, "tzcntw", 0x41, a);
    ONE(64, "lzcntq", 0x41, a); ONE(32, "lzcntl", 0x41, a); ONE(16, "lzcntw", 0x41, a);
    ONE(64, "popcntq", 0x8d5, a); ONE(32, "popcntl", 0x8d5, a); ONE(16, "popcntw", 0x8d5, a);
    // The result of BSR and BSF is undefined for 0.
    if (a) { ONE(64, "bsrq", 0x40, a); ONE(64, "bsfq", 0x40, a); }
    if ((uint32_t)a) { ONE(32, "bsrl", 0x40, a); ONE(32, "bsfl", 0x40, a); }
    if ((uint16_t)a) { ONE(16, "bsrw", 0x40, a); ONE(16, "bsfw", 0x40, a); }
    __asm__("pextq %2, %1, %0" : "=r"(r) : "r"(a), "r"(b)); mix(3, r);
    __asm__("pdepq %2, %1, %0" : "=r"(r) : "r"(a), "r"(b)); mix(3, r);
    uint32_t d;
    __asm__("pextl %2, %1, %0" : "=r"(d) : "r"((uint32_t)a), "r"((uint32_t)b)); mix(3, d);
    __asm__("pdepl %2, %1, %0" : "=r"(d) : "r"((uint32_t)a), "r"((uint32_t)b)); mix(3, d);
    SAME(64, "testq", a); SAME(32, "testl", a); SAME(16, "testw", a);
    SAME(64, "xorq", a); SAME(32, "xorl", a); SAME(16, "xorw", a); SAME(64, "subq", a); SAME(32, "subl", a);
    // Register numbers that match in their low three bits only, and memory.
    __asm__("movq %1, %%r8\n\tmovq %2, %%rax\n\ttestq %%rax, %%r8\n\tpushfq\n\tpopq %0" : "=r"(f) : "r"(a), "r"(b) : "rax", "r8", "cc");
    mix(3, f & 0x8c5);
    uint64_t *at = &b;
    __asm__("movq %1, %%rax\n\ttestq %%rax, (%%rax)\n\tpushfq\n\tpopq %0" : "=r"(f) : "r"(at), "m"(b) : "rax", "cc");
    mix(3, ((f & 0x40) != 0) == ((b & (uint64_t)at) == 0));
    __m128i x = _mm_set_epi64x((long long)a, (long long)b), y = _mm_set_epi64x((long long)b, (long long)rnd());
    uint64_t q[2];
#define ZERO(insn, reg, other) do {                                               \
        __m128i z_;                                                               \
        __asm__("movdqu %1, %%xmm1\n\tmovdqu %2, %%xmm9\n\t" insn " %%" other ", %%" reg "\n\tmovdqa %%" reg ", %0" \
                : "=x"(z_) : "m"(x), "m"(y) : "xmm1", "xmm9");                    \
        _mm_storeu_si128((__m128i *)q, z_); mix(3, q[0]); mix(3, q[1]);           \
    } while (0)
    ZERO("pxor", "xmm1", "xmm1"); ZERO("pxor", "xmm1", "xmm9"); ZERO("pxor", "xmm9", "xmm9");
    ZERO("xorps", "xmm1", "xmm1"); ZERO("xorps", "xmm9", "xmm1"); ZERO("xorpd", "xmm9", "xmm9"); ZERO("xorpd", "xmm1", "xmm9");
    // An indirect jump through memory.
    void *targets[2] = {&&zero, &&one};
    __asm__ goto("jmp *(%0,%1,8)" : : "r"(targets), "r"(a & 1) : "memory" : zero, one);
one: mix(3, 1); goto end;
zero: mix(3, 2);
end:;
}

static void mix256(__m256i v) {
    uint64_t q[4];
    _mm256_storeu_si256((__m256i *)q, v);
    for (int i = 0; i < 4; i++) mix(2, q[i]);
}
static void vector_round(void) {
    __m256i a = _mm256_set_epi64x(operand(), operand(), operand(), operand());
    __m256i b = _mm256_set_epi64x(operand(), operand(), operand(), operand());
    __m128i x = _mm256_castsi256_si128(a), y = _mm256_castsi256_si128(b);
#define V(op) mix256(_mm256_##op(a, b))
    V(add_epi8); V(add_epi16); V(add_epi32); V(add_epi64); V(sub_epi8); V(sub_epi16); V(sub_epi32); V(sub_epi64);
    V(adds_epi8); V(adds_epu8); V(adds_epi16); V(adds_epu16); V(subs_epi8); V(subs_epu8); V(subs_epi16); V(subs_epu16);
    V(mullo_epi16); V(mulhi_epi16); V(mulhi_epu16); V(mulhrs_epi16); V(mullo_epi32); V(mul_epu32); V(mul_epi32);
    V(madd_epi16); V(maddubs_epi16); V(sad_epu8); V(avg_epu8); V(avg_epu16); V(hadd_epi16); V(hadd_epi32); V(hadds_epi16);
    V(min_epi8); V(min_epu8); V(min_epi16); V(min_epu16); V(min_epi32); V(min_epu32);
    V(max_epi8); V(max_epu8); V(max_epi16); V(max_epu16); V(max_epi32); V(max_epu32);
    V(cmpeq_epi8); V(cmpeq_epi16); V(cmpeq_epi32); V(cmpeq_epi64); V(cmpgt_epi8); V(cmpgt_epi16); V(cmpgt_epi32); V(cmpgt_epi64);
    V(and_si256); V(andnot_si256); V(or_si256); V(xor_si256); V(shuffle_epi8); V(sign_epi8); V(sign_epi16); V(sign_epi32);
    V(packs_epi16); V(packus_epi16); V(packs_epi32); V(packus_epi32);
    V(unpacklo_epi8); V(unpackhi_epi8); V(unpacklo_epi16); V(unpackhi_epi16); V(unpacklo_epi32); V(unpackhi_epi32); V(unpacklo_epi64); V(unpackhi_epi64);
    V(sllv_epi32); V(sllv_epi64); V(srlv_epi32); V(srlv_epi64); V(srav_epi32); V(permutevar8x32_epi32);
    mix256(_mm256_abs_epi8(a)); mix256(_mm256_abs_epi16(a)); mix256(_mm256_abs_epi32(a));
    mix256(_mm256_shuffle_epi32(a, 0x1b)); mix256(_mm256_alignr_epi8(a, b, 5)); mix256(_mm256_permute4x64_epi64(a, 0x4e));
    mix256(_mm256_cvtepu8_epi16(x)); mix256(_mm256_cvtepi8_epi32(x)); mix256(_mm256_cvtepi32_epi64(x)); mix256(_mm256_cvtepu32_epi64(x));
    mix(2, (uint32_t)_mm256_movemask_epi8(a));
    // Finite floating-point values, so that no result depends on NaN rules.
    __m256d p = _mm256_cvtepi32_pd(x), q = _mm256_add_pd(_mm256_cvtepi32_pd(y), _mm256_set1_pd(0.5));
#define D(op) mix256(_mm256_castpd_si256(_mm256_##op(p, q)))
    D(add_pd); D(sub_pd); D(mul_pd); D(div_pd); D(min_pd); D(max_pd); D(hadd_pd); D(unpacklo_pd);
    mix256(_mm256_castpd_si256(_mm256_sqrt_pd(_mm256_mul_pd(p, p)))); mix256(_mm256_castpd_si256(_mm256_cmp_pd(p, q, _CMP_LT_OQ)));
    __m256 f = _mm256_cvtepi32_ps(a), g = _mm256_add_ps(_mm256_cvtepi32_ps(b), _mm256_set1_ps(0.5f));
#define F(op) mix256(_mm256_castps_si256(_mm256_##op(f, g)))
    F(add_ps); F(sub_ps); F(mul_ps); F(min_ps); F(max_ps); F(unpackhi_ps);
    mix256(_mm256_cvttps_epi32(_mm256_mul_ps(f, _mm256_set1_ps(0.25f))));
    mix256(_mm256_castsi128_si256(_mm_aesenc_si128(x, y))); mix256(_mm256_castsi128_si256(_mm_aesenclast_si128(x, y)));
    mix256(_mm256_castsi128_si256(_mm_aesdec_si128(x, y))); mix256(_mm256_castsi128_si256(_mm_aesdeclast_si128(x, y)));
    mix256(_mm256_castsi128_si256(_mm_aesimc_si128(x))); mix256(_mm256_castsi128_si256(_mm_aeskeygenassist_si128(x, 0x1b)));
    mix256(_mm256_castsi128_si256(_mm_clmulepi64_si128(x, y, 0x10)));
    mix256(_mm256_castsi128_si256(_mm_clmulepi64_si128(x, y, 0x01)));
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
    page_split_check();
    for (int i = 0; i < 200000; i++) integer_round();
    for (int i = 0; i < 100000; i++) bit_round();
    for (int i = 0; i < 20000; i++) vector_round();
    // tools/cpu-correctness.mjs compares this line with the host's.
    printf("digest mul/div %016llx crc32 %016llx vector %016llx bits %016llx\n", (unsigned long long)digests[0],
           (unsigned long long)digests[1], (unsigned long long)digests[2], (unsigned long long)digests[3]);
    printf("%u of %u checks failed\n", failures, checks);
    return failures != 0;
}
