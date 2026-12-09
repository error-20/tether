/*
 * SHA-256 (FIPS 180-4) and the tamper-evident hash chain used by the recorder.
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "tether.h"
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include <sys/types.h>

static const uint32_t K[64] = {
    0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,
    0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,
    0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,
    0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,
    0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,
    0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,
    0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,
    0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2
};

#define ROR(x, n) (((x) >> (n)) | ((x) << (32 - (n))))

static void block(tsha256_t *c, const uint8_t *p)
{
    uint32_t w[64], a, b, d, e, f, g, h, cc, t1, t2;
    for (int i = 0; i < 16; i++)
        w[i] = (uint32_t)p[4*i] << 24 | (uint32_t)p[4*i+1] << 16 | (uint32_t)p[4*i+2] << 8 | p[4*i+3];
    for (int i = 16; i < 64; i++) {
        uint32_t s0 = ROR(w[i-15], 7) ^ ROR(w[i-15], 18) ^ (w[i-15] >> 3);
        uint32_t s1 = ROR(w[i-2], 17) ^ ROR(w[i-2], 19) ^ (w[i-2] >> 10);
        w[i] = w[i-16] + s0 + w[i-7] + s1;
    }
    a = c->h[0]; b = c->h[1]; cc = c->h[2]; d = c->h[3];
    e = c->h[4]; f = c->h[5]; g = c->h[6]; h = c->h[7];
    for (int i = 0; i < 64; i++) {
        t1 = h + (ROR(e, 6) ^ ROR(e, 11) ^ ROR(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i];
        t2 = (ROR(a, 2) ^ ROR(a, 13) ^ ROR(a, 22)) + ((a & b) ^ (a & cc) ^ (b & cc));
        h = g; g = f; f = e; e = d + t1; d = cc; cc = b; b = a; a = t1 + t2;
    }
    c->h[0] += a; c->h[1] += b; c->h[2] += cc; c->h[3] += d;
    c->h[4] += e; c->h[5] += f; c->h[6] += g; c->h[7] += h;
}

void tsha256_init(tsha256_t *c)
{
    static const uint32_t H0[8] = { 0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,
                                    0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19 };
    memcpy(c->h, H0, sizeof(H0));
    c->len = 0; c->blen = 0;
}

void tsha256_update(tsha256_t *c, const void *data, size_t n)
{
    const uint8_t *p = data;
    c->len += n;
    while (n) {
        size_t k = 64 - c->blen;
        if (k > n) k = n;
        memcpy(c->buf + c->blen, p, k);
        c->blen += k; p += k; n -= k;
        if (c->blen == 64) { block(c, c->buf); c->blen = 0; }
    }
}

void tsha256_final(tsha256_t *c, uint8_t out[32])
{
    uint64_t bits = c->len * 8;
    uint8_t pad = 0x80;
    tsha256_update(c, &pad, 1);
    pad = 0;
    while (c->blen != 56) tsha256_update(c, &pad, 1);
    uint8_t L[8];
    for (int i = 0; i < 8; i++) L[i] = (uint8_t)(bits >> (56 - 8 * i));
    tsha256_update(c, L, 8);
    for (int i = 0; i < 8; i++) {
        out[4*i] = (uint8_t)(c->h[i] >> 24); out[4*i+1] = (uint8_t)(c->h[i] >> 16);
        out[4*i+2] = (uint8_t)(c->h[i] >> 8); out[4*i+3] = (uint8_t)c->h[i];
    }
}

void tsha256_hex(const void *data, size_t n, char out[65])
{
    tsha256_t c; uint8_t d[32];
    tsha256_init(&c); tsha256_update(&c, data, n); tsha256_final(&c, d);
    for (int i = 0; i < 32; i++) sprintf(out + 2 * i, "%02x", d[i]);
    out[64] = 0;
}

/* HMAC-SHA256 (RFC 2104). */
void thmac_sha256(const uint8_t *key, size_t klen, const void *msg, size_t mlen, uint8_t out[32])
{
    uint8_t k[64], ipad[64], opad[64], inner[32];
    memset(k, 0, sizeof(k));
    if (klen > 64) { tsha256_t c; tsha256_init(&c); tsha256_update(&c, key, klen); tsha256_final(&c, k); }
    else if (klen) memcpy(k, key, klen);
    for (int i = 0; i < 64; i++) { ipad[i] = k[i] ^ 0x36; opad[i] = k[i] ^ 0x5c; }
    tsha256_t c;
    tsha256_init(&c); tsha256_update(&c, ipad, 64); tsha256_update(&c, msg, mlen); tsha256_final(&c, inner);
    tsha256_init(&c); tsha256_update(&c, opad, 64); tsha256_update(&c, inner, 32); tsha256_final(&c, out);
}

void thex(const uint8_t *in, size_t n, char *out)
{
    static const char *h = "0123456789abcdef";
    for (size_t i = 0; i < n; i++) { out[2 * i] = h[in[i] >> 4]; out[2 * i + 1] = h[in[i] & 15]; }
    out[2 * n] = 0;
}

int tether_load_key(const char *path, uint8_t key[32])
{
    FILE *f = fopen(path, "r");
    char hex[80] = "";
    if (!f) return -1;
    int ok = fscanf(f, "%79s", hex) == 1;
    fclose(f);
    if (!ok || strlen(hex) != 64) return -1;
    for (int i = 0; i < 32; i++) {
        unsigned v;
        if (sscanf(hex + 2 * i, "%2x", &v) != 1) return -1;
        key[i] = (uint8_t)v;
    }
    return 0;
}

static void chain_hash(const uint8_t *key, const char *body, size_t n, char out[65])
{
    if (key) { uint8_t d[32]; thmac_sha256(key, 32, body, n, d); thex(d, 32, out); }
    else tsha256_hex(body, n, out);
}

/* Strip characters that would break the line format. */
static void sanitize(const char *in, char *out, size_t len)
{
    size_t o = 0;
    for (; in && *in && o + 1 < len; in++) {
        unsigned char ch = (unsigned char)*in;
        out[o++] = (ch == '|' || ch < 32 || ch == 127) ? ' ' : (char)ch;
    }
    out[o] = 0;
}

int tether_chain_line(const uint8_t *key, uint32_t seq, uint64_t t_ms, const char *type,
                      const char *detail, const char prev[65], char hash_out[65], char *line, size_t len)
{
    char ty[32], de[200], body[320];
    sanitize(type, ty, sizeof(ty));
    sanitize(detail, de, sizeof(de));
    int n = snprintf(body, sizeof(body), "%u|%llu|%s|%s|%s", seq, (unsigned long long)t_ms, ty, de, prev);
    if (n < 0 || (size_t)n >= sizeof(body)) return -1;
    chain_hash(key, body, (size_t)n, hash_out);
    n = snprintf(line, len, "%s|%s\n", body, hash_out);
    return (n < 0 || (size_t)n >= len) ? -1 : n;
}

int tether_chain_head(const uint8_t *key, uint32_t seq, const char hash[65], char *out, size_t len)
{
    char msg[96], mac[65];
    uint8_t d[32];
    if (!key) return -1;
    int n = snprintf(msg, sizeof(msg), "head|%u|%s", seq, hash);
    thmac_sha256(key, 32, msg, (size_t)n, d);
    thex(d, 32, mac);
    n = snprintf(out, len, "%u %s %s\n", seq, hash, mac);
    return (n < 0 || (size_t)n >= len) ? -1 : n;
}

int tether_chain_verify_file(const char *path, const uint8_t *key, const char *head_path,
                             int *bad_line, char *err, size_t errlen)
{
    FILE *f = fopen(path, "r");
    char *line = NULL, prev[65];
    size_t cap = 0;
    ssize_t got;
    int n = 0;
    uint32_t last_seq = 0;
    *bad_line = 0;
    memset(prev, '0', 64); prev[64] = 0;
    if (!f) { snprintf(err, errlen, "cannot open %s", path); return -1; }
    while ((got = getline(&line, &cap, f)) != -1) {
        n++;
        size_t L = (size_t)got;
        if (memchr(line, 0, L)) { *bad_line = n; snprintf(err, errlen, "line %d: embedded NUL", n); break; }
        while (L && (line[L-1] == '\n' || line[L-1] == '\r')) line[--L] = 0;
        char *last = strrchr(line, '|');
        if (!last || L < 66 || strlen(last + 1) != 64) { *bad_line = n; snprintf(err, errlen, "line %d: malformed", n); break; }
        *last = 0;
        const char *hash = last + 1;
        char *pp = strrchr(line, '|');
        if (!pp) { *bad_line = n; snprintf(err, errlen, "line %d: malformed", n); break; }
        unsigned seq = 0;
        if (sscanf(line, "%u|", &seq) != 1 || seq != last_seq + 1) {
            *bad_line = n; snprintf(err, errlen, "line %d: sequence gap (expected %u)", n, last_seq + 1); break;
        }
        if (strncmp(pp + 1, prev, 64) != 0) {
            *bad_line = n; snprintf(err, errlen, "line %d: chain broken (prev hash mismatch)", n); break;
        }
        char calc[65];
        chain_hash(key, line, strlen(line), calc);
        if (strcmp(calc, hash) != 0) {
            *bad_line = n; snprintf(err, errlen, "line %d: %s", n,
                                    key ? "content altered or not signed with this key" : "content altered (hash mismatch)");
            break;
        }
        memcpy(prev, hash, 64);
        last_seq = seq;
    }
    free(line);
    fclose(f);
    if (*bad_line) return n - 1;

    if (head_path) {
        /* The authenticated head names the last record: anything shorter is a
         * truncation, an empty log is caught, and a re-hashed log does not match. */
        if (!key) { *bad_line = n + 1; snprintf(err, errlen, "head check needs the key"); return n; }
        FILE *h = fopen(head_path, "r");
        unsigned hseq = 0; char hhash[80] = "", hmac[80] = "", expect[160];
        if (!h || fscanf(h, "%u %79s %79s", &hseq, hhash, hmac) != 3) {
            if (h) fclose(h);
            *bad_line = n + 1; snprintf(err, errlen, "head record missing or unreadable (%s)", head_path); return n;
        }
        fclose(h);
        char want[65]; memcpy(want, hhash, 64); want[64] = 0;
        if (tether_chain_head(key, hseq, want, expect, sizeof(expect)) < 0 ||
            strncmp(expect + strlen(expect) - 65, hmac, 64) != 0) {
            *bad_line = n + 1; snprintf(err, errlen, "head record not authentic"); return n;
        }
        if (hseq != last_seq || strcmp(want, prev) != 0) {
            *bad_line = n + 1;
            snprintf(err, errlen, "log ends at record %u but the authenticated head says %u: truncated or replaced",
                     last_seq, hseq);
            return n;
        }
    }
    snprintf(err, errlen, "ok");
    return n;
}
