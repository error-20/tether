/*
 * tlschan: the vehicle side of the link and video channels (docs/PROTOCOL.md 5.1).
 *
 * TLS 1.3 only, over TCP, with mutual certificates: the vehicle presents its
 * certificate (CN tether-vehicle) and accepts the station only if its
 * certificate chains to the Tether CA and matches the expected host name.
 * Messages are newline-framed. While disconnected the channel reconnects every
 * second; every connection is a fresh handshake with fresh keys (no replay
 * across restarts).
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "tlschan.h"
#include "tipc.h"
#include "tether.h"
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <time.h>
#include <unistd.h>
#include <openssl/err.h>
#include <openssl/ssl.h>
#include <openssl/x509v3.h>

#define RBUF 65536
#define MAX_LINE 8192          /* docs/PROTOCOL.md 5.1 / 6.4 */
#define HANDSHAKE_MS 3000      /* hard deadline for the whole handshake */

struct tls_chan {
    char host[128], name[64];
    int port;
    SSL_CTX *ctx;
    SSL *ssl;
    int fd;
    uint64_t next_try_ms;
    char rbuf[RBUF];
    size_t rlen;
    unsigned failures, connects;
    uint64_t last_rx_ms;
    int rx_timeout_ms;      /* 0 = off; link: 3000 (PONGs arrive every 100 ms) */
    char tls_info[64];
    int crl_on;             /* revocation list loaded: a revoked or unverifiable station certificate is refused */
};

static uint64_t now_ms(void) { return tether_now_ns() / 1000000ull; }

static void ssl_err(const char *what)
{
    unsigned long e = ERR_get_error();
    char b[160];
    ERR_error_string_n(e, b, sizeof(b));
    tlog("%s: %s", what, e ? b : strerror(errno));
}

tls_chan_t *tls_chan_new(const char *host, int port, const char *ca, const char *cert,
                         const char *key, const char *servername)
{
    tls_chan_t *c = calloc(1, sizeof(*c));
    if (!c) return NULL;
    snprintf(c->host, sizeof(c->host), "%s", host);
    snprintf(c->name, sizeof(c->name), "%s", servername);
    c->port = port;
    c->fd = -1;
    c->ctx = SSL_CTX_new(TLS_client_method());
    if (!c->ctx ||
        !SSL_CTX_set_min_proto_version(c->ctx, TLS1_3_VERSION) ||
        !SSL_CTX_set_max_proto_version(c->ctx, TLS1_3_VERSION)) { ssl_err("TLS context"); free(c); return NULL; }
    if (SSL_CTX_load_verify_locations(c->ctx, ca, NULL) != 1) { ssl_err("CA certificate"); goto fail; }
    if (SSL_CTX_use_certificate_file(c->ctx, cert, SSL_FILETYPE_PEM) != 1) { ssl_err("vehicle certificate"); goto fail; }
    if (SSL_CTX_use_PrivateKey_file(c->ctx, key, SSL_FILETYPE_PEM) != 1) { ssl_err("vehicle key"); goto fail; }
    if (SSL_CTX_check_private_key(c->ctx) != 1) { ssl_err("key does not match certificate"); goto fail; }
    SSL_CTX_set_verify(c->ctx, SSL_VERIFY_PEER, NULL);
    SSL_CTX_set_mode(c->ctx, SSL_MODE_ACCEPT_MOVING_WRITE_BUFFER);
    return c;
fail:
    SSL_CTX_free(c->ctx);
    free(c);
    return NULL;
}

/* Optional revocation list (docs/PROTOCOL.md section 8). Once loaded, X509_V_FLAG_CRL_CHECK makes the station certificate
 * fail verification if it is listed, if the CRL has expired, or if no CRL for the CA is available: fail closed. The file
 * is read once, so a new CRL needs a restart. Returns 0 on success, -1 if it cannot be loaded (callers refuse to run). */
int tls_chan_set_crl(tls_chan_t *c, const char *path)
{
    if (!c || !path) return -1;
    X509_STORE *st = SSL_CTX_get_cert_store(c->ctx);
    X509_LOOKUP *lu = st ? X509_STORE_add_lookup(st, X509_LOOKUP_file()) : NULL;
    if (!lu || X509_load_crl_file(lu, path, X509_FILETYPE_PEM) < 1) { ssl_err("revocation list (CRL)"); return -1; }
    X509_STORE_set_flags(st, X509_V_FLAG_CRL_CHECK);
    c->crl_on = 1;
    /* report its freshness at start-up: an expired CRL refuses every station handshake */
    BIO *b = BIO_new_file(path, "r");
    X509_CRL *crl = b ? PEM_read_bio_X509_CRL(b, NULL, NULL, NULL) : NULL;
    const ASN1_TIME *nu = crl ? X509_CRL_get0_nextUpdate(crl) : NULL;
    if (!nu) tlog("CRL %s loaded (no nextUpdate: never expires)", path);
    else {
        ASN1_TIME *now = ASN1_TIME_set(NULL, time(NULL));
        int days = 0, secs = 0;
        if (now && ASN1_TIME_diff(&days, &secs, now, nu) && (days > 0 || (days == 0 && secs > 0)))
            tlog("CRL %s loaded, valid for another %d day(s)", path, days);
        else
            tlog("CRL %s is EXPIRED: every station certificate will be refused (fail closed) until a fresh CRL is installed and this process restarted", path);
        ASN1_TIME_free(now);
    }
    X509_CRL_free(crl); BIO_free(b);
    ERR_clear_error();
    return 0;
}

static void drop(tls_chan_t *c, const char *why)
{
    if (c->ssl) { SSL_free(c->ssl); c->ssl = NULL; }
    if (c->fd >= 0) { close(c->fd); c->fd = -1; }
    c->rlen = 0;
    if (why) tlog("station %s:%d disconnected: %s", c->host, c->port, why);
}

static int tcp_connect(tls_chan_t *c)
{
    struct addrinfo hints, *res = NULL;
    char ps[16];
    memset(&hints, 0, sizeof(hints));
    hints.ai_family = AF_INET;
    hints.ai_socktype = SOCK_STREAM;
    snprintf(ps, sizeof(ps), "%d", c->port);
    if (getaddrinfo(c->host, ps, &hints, &res) != 0 || !res) return -1;
    int fd = socket(AF_INET, SOCK_STREAM, 0);
    if (fd < 0) { freeaddrinfo(res); return -1; }
    fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
    int rc = connect(fd, res->ai_addr, res->ai_addrlen);
    freeaddrinfo(res);
    if (rc != 0 && errno != EINPROGRESS) { close(fd); return -1; }
    struct pollfd pf = { fd, POLLOUT, 0 };
    if (rc != 0 && (poll(&pf, 1, 500) != 1)) { close(fd); return -1; }
    int err = 0; socklen_t el = sizeof(err);
    getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &el);
    if (err) { close(fd); return -1; }
    int one = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));   /* small control messages */
    /* keepalive: a silently dead path (no RST) is detected in ~11 s */
    setsockopt(fd, SOL_SOCKET, SO_KEEPALIVE, &one, sizeof(one));
#ifdef TCP_KEEPIDLE
    int idle = 5, intvl = 2, cnt = 3;
    setsockopt(fd, IPPROTO_TCP, TCP_KEEPIDLE, &idle, sizeof(idle));
    setsockopt(fd, IPPROTO_TCP, TCP_KEEPINTVL, &intvl, sizeof(intvl));
    setsockopt(fd, IPPROTO_TCP, TCP_KEEPCNT, &cnt, sizeof(cnt));
#endif
    return fd;   /* stays non-blocking: the handshake runs against a deadline */
}

static void try_connect(tls_chan_t *c)
{
    uint64_t t = now_ms();
    if (t < c->next_try_ms) return;
    c->next_try_ms = t + 1000;
    int fd = tcp_connect(c);
    if (fd < 0) return;
    SSL *ssl = SSL_new(c->ctx);
    SSL_set_fd(ssl, fd);
    SSL_set_tlsext_host_name(ssl, c->name);
    SSL_set_hostflags(ssl, X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS);
    int hs = SSL_set1_host(ssl, c->name) == 1 ? 0 : -1;
    uint64_t deadline = now_ms() + HANDSHAKE_MS;
    while (hs == 0) {
        int r = SSL_connect(ssl);
        if (r == 1) { hs = 1; break; }
        int e = SSL_get_error(ssl, r);
        int64_t left = (int64_t)(deadline - now_ms());
        if ((e != SSL_ERROR_WANT_READ && e != SSL_ERROR_WANT_WRITE) || left <= 0) { hs = -1; break; }
        struct pollfd pf = { fd, e == SSL_ERROR_WANT_READ ? POLLIN : POLLOUT, 0 };
        poll(&pf, 1, (int)(left < 100 ? left : 100));
    }
    if (hs != 1) {
        c->failures++;
        long vr = SSL_get_verify_result(ssl);
        if (vr == X509_V_ERR_CERT_REVOKED)
            tlog("TLS handshake with %s:%d refused: the station certificate is REVOKED (listed in the CRL)", c->host, c->port);
        else if (vr == X509_V_ERR_CRL_HAS_EXPIRED || vr == X509_V_ERR_UNABLE_TO_GET_CRL || vr == X509_V_ERR_CRL_NOT_YET_VALID ||
                 vr == X509_V_ERR_CRL_SIGNATURE_FAILURE || vr == X509_V_ERR_UNABLE_TO_DECRYPT_CRL_SIGNATURE)
            tlog("TLS handshake with %s:%d refused: revocation list unusable (%s): failing closed", c->host, c->port,
                 X509_verify_cert_error_string(vr));
        else
            tlog("TLS handshake with %s:%d refused (%s)", c->host, c->port,
                 vr != X509_V_OK ? X509_verify_cert_error_string(vr) : "handshake failed");
        ERR_clear_error();
        SSL_free(ssl); close(fd);
        return;
    }
    c->ssl = ssl; c->fd = fd; c->rlen = 0; c->connects++;
    c->last_rx_ms = now_ms();
    snprintf(c->tls_info, sizeof(c->tls_info), "%s %s", SSL_get_version(ssl), SSL_get_cipher_name(ssl));
    tlog("connected to station %s:%d over %s, station certificate verified (%s)",
         c->host, c->port, c->tls_info, c->name);
}

int tls_chan_service(tls_chan_t *c, int timeout_ms)
{
    if (!c->ssl) {
        try_connect(c);
        if (!c->ssl) { usleep((useconds_t)timeout_ms * 1000); return 0; }
    }
    if (SSL_pending(c->ssl) == 0) {
        struct pollfd pf = { c->fd, POLLIN, 0 };
        poll(&pf, 1, timeout_ms);
    }
    /* pull what is available into the line buffer */
    for (;;) {
        if (c->rlen >= RBUF - 1) {
            /* full of complete lines: let the caller consume them first */
            if (memchr(c->rbuf, '\n', c->rlen)) break;
            drop(c, "oversized message"); return 0;
        }
        int n = SSL_read(c->ssl, c->rbuf + c->rlen, (int)(RBUF - 1 - c->rlen));
        if (n > 0) { c->rlen += (size_t)n; c->last_rx_ms = now_ms(); continue; }
        int e = SSL_get_error(c->ssl, n);
        if (e == SSL_ERROR_WANT_READ || e == SSL_ERROR_WANT_WRITE) break;
        drop(c, e == SSL_ERROR_ZERO_RETURN ? "closed by station" : "TLS error");
        return 0;
    }
    /* a line longer than MAX_LINE is a protocol violation: drop, never truncate */
    {
        size_t start = 0;
        for (;;) {
            char *nl = memchr(c->rbuf + start, '\n', c->rlen - start);
            size_t L = nl ? (size_t)(nl - (c->rbuf + start)) : c->rlen - start;
            if (L > MAX_LINE) { drop(c, "line longer than 8 KiB"); return 0; }
            if (!nl) break;
            start += L + 1;
        }
    }
    if (c->rx_timeout_ms > 0 && now_ms() - c->last_rx_ms > (uint64_t)c->rx_timeout_ms) {
        drop(c, "nothing received: peer silent or path dead");
        return 0;
    }
    return 1;
}

void tls_chan_set_rx_timeout(tls_chan_t *c, int ms) { if (c) c->rx_timeout_ms = ms; }

int tls_chan_readline(tls_chan_t *c, char *out, size_t len)
{
    char *nl = c->rlen ? memchr(c->rbuf, '\n', c->rlen) : NULL;
    if (!nl) return 0;
    size_t L = (size_t)(nl - c->rbuf);
    size_t k = L < len - 1 ? L : len - 1;
    memcpy(out, c->rbuf, k);
    out[k] = 0;
    if (k && out[k - 1] == '\r') out[--k] = 0;
    memmove(c->rbuf, nl + 1, c->rlen - L - 1);
    c->rlen -= L + 1;
    return (int)k + (k == 0);   /* an empty line still counts as consumed */
}

int tls_chan_sendf(tls_chan_t *c, const char *fmt, ...)
{
    if (!c || !c->ssl) return -1;
    static char buf[16384];
    va_list ap;
    va_start(ap, fmt);
    int n = vsnprintf(buf, sizeof(buf) - 1, fmt, ap);
    va_end(ap);
    if (n < 0 || n >= (int)sizeof(buf) - 1) return -1;
    if (memchr(buf, '\n', (size_t)n)) return -1;   /* framing: one line per message */
    buf[n++] = '\n';
    int off = 0;
    for (int tries = 0; off < n && tries < 20; tries++) {
        int w = SSL_write(c->ssl, buf + off, n - off);
        if (w > 0) { off += w; continue; }
        int e = SSL_get_error(c->ssl, w);
        if (e == SSL_ERROR_WANT_WRITE || e == SSL_ERROR_WANT_READ) {
            struct pollfd pf = { c->fd, e == SSL_ERROR_WANT_WRITE ? POLLOUT : POLLIN, 0 };
            poll(&pf, 1, 5);
            continue;
        }
        drop(c, "write failed");
        return -1;
    }
    if (off != n) { drop(c, "partial write (would garble framing)"); return -1; }
    return n;
}

int tls_chan_connected(const tls_chan_t *c) { return c && c->ssl != NULL; }
unsigned tls_chan_failures(const tls_chan_t *c) { return c ? c->failures : 0; }
const char *tls_chan_info(const tls_chan_t *c) { return c && c->ssl ? c->tls_info : ""; }
