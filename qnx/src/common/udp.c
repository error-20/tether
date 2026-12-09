/* SPDX-License-Identifier: Apache-2.0 */
#include "udp.h"
#include "tipc.h"
#include <arpa/inet.h>
#include <errno.h>
#include <netdb.h>
#include <netinet/in.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
#include <fcntl.h>

/* "-s /path/file" reads the station address from a file (first token). */
const char *udp_station_arg(const char *arg)
{
    static char buf[128];
    if (!arg || arg[0] != '/') return arg;
    FILE *f = fopen(arg, "r");
    if (!f) { tlog("cannot read %s, using 10.0.2.2", arg); return "10.0.2.2"; }
    char line[256];
    buf[0] = 0;
    while (fgets(line, sizeof(line), f)) {
        if (line[0] == '#' || line[0] == '\n') continue;
        if (sscanf(line, "%127s", buf) == 1) break;
    }
    fclose(f);
    return buf[0] ? buf : "10.0.2.2";
}

int udp_client(const char *host, int port)
{
    struct addrinfo hints, *res = NULL;
    char ps[16];
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_INET;
    hints.ai_socktype = SOCK_DGRAM;
    snprintf(ps, sizeof(ps), "%d", port);
    int rc = getaddrinfo(host, ps, &hints, &res);
    if (rc != 0 || !res) { tlog("resolve %s: %s", host, gai_strerror(rc)); return -1; }
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) { freeaddrinfo(res); return -1; }
    if (connect(fd, res->ai_addr, res->ai_addrlen) != 0) {
        tlog("connect %s:%d: %s", host, port, strerror(errno));
        close(fd); freeaddrinfo(res); return -1;
    }
    freeaddrinfo(res);
    fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
    return fd;
}

int udp_sendf(int fd, const char *fmt, ...)
{
    char buf[UDP_MAX];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(buf, sizeof(buf), fmt, ap);
    va_end(ap);
    if (n < 0 || n >= (int)sizeof(buf)) return -1;
    return (int)send(fd, buf, (size_t)n, 0);
}

/* ------------------------------------------------------------------ */
/* Authenticated datagrams (docs/PROTOCOL.md 4.1)                      */
/* ------------------------------------------------------------------ */
#include "tether.h"
#include <inttypes.h>
#include <stdlib.h>

static uint8_t g_key[32];
static char g_chan_out[16], g_chan_in[16];
static uint64_t g_seq_out, g_seq_in_last;
static unsigned g_rejects;
static int g_auth_ready;

static void mac_hex(const char *chan, uint64_t seq, const char *payload, size_t plen, char out[33])
{
    char hdr[48];
    int h = snprintf(hdr, sizeof(hdr), "%s\n%" PRIu64 "\n", chan, seq);
    /* HMAC over chan "\n" seq "\n" payload, without copying the payload twice */
    static uint8_t msg[UDP_MAX + 64];
    if ((size_t)h + plen > sizeof(msg)) plen = sizeof(msg) - (size_t)h;
    memcpy(msg, hdr, (size_t)h);
    memcpy(msg + h, payload, plen);
    uint8_t d[32];
    thmac_sha256(g_key, 32, msg, (size_t)h + plen, d);
    thex(d, 16, out);
}

int auth_init(const char *keypath, const char *chan_out, const char *chan_in)
{
    if (tether_load_key(keypath, g_key) != 0) return -1;
    snprintf(g_chan_out, sizeof(g_chan_out), "%s", chan_out);
    snprintf(g_chan_in, sizeof(g_chan_in), "%s", chan_in);
    g_seq_out = tether_wall_ms() * 1000ull;
    g_seq_in_last = 0;
    g_auth_ready = 1;
    return 0;
}

int auth_sendf(int fd, const char *fmt, ...)
{
    if (!g_auth_ready) return -1;
    static char buf[UDP_MAX];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(buf, sizeof(buf) - 64, fmt, ap);
    va_end(ap);
    if (n < 0 || n >= (int)sizeof(buf) - 64) return -1;
    char mac[33];
    uint64_t seq = ++g_seq_out;
    mac_hex(g_chan_out, seq, buf, (size_t)n, mac);
    n += snprintf(buf + n, sizeof(buf) - (size_t)n, " |H %" PRIu64 " %s", seq, mac);
    return (int)send(fd, buf, (size_t)n, 0);
}

int auth_verify(char *buf, int n)
{
    if (!g_auth_ready || n <= 0) { g_rejects++; return -1; }
    buf[n] = 0;
    /* the trailer is the LAST " |H " */
    char *t = NULL, *p = buf;
    while ((p = strstr(p, " |H ")) != NULL) { t = p; p += 4; }
    if (!t) { g_rejects++; return -1; }
    char macs[40] = "";
    uint64_t seq = 0;
    if (sscanf(t + 4, "%" SCNu64 " %39s", &seq, macs) != 2 || strlen(macs) != 32) { g_rejects++; return -1; }
    size_t plen = (size_t)(t - buf);
    char want[33];
    mac_hex(g_chan_in, seq, buf, plen, want);
    unsigned diff = 0;
    for (int i = 0; i < 32; i++) diff |= (unsigned)(want[i] ^ macs[i]);   /* constant time */
    if (diff || seq <= g_seq_in_last) { g_rejects++; return -1; }
    g_seq_in_last = seq;
    *t = 0;
    return (int)plen;
}

unsigned auth_rejects(void) { return g_rejects; }
