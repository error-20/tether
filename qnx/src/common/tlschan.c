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
#include <unistd.h>
#include <openssl/err.h>
#include <openssl/ssl.h>
#include <openssl/x509v3.h>

#define RBUF 65536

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
    char tls_info[64];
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
    /* handshake in blocking mode with a timeout, then back to non-blocking */
    fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) & ~O_NONBLOCK);
    struct timeval tv = { 1, 0 };
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv));
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));
    return fd;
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
    if (SSL_set1_host(ssl, c->name) != 1 || SSL_connect(ssl) != 1) {
        c->failures++;
        long vr = SSL_get_verify_result(ssl);
        tlog("TLS handshake with %s:%d refused (%s)", c->host, c->port,
             vr != X509_V_OK ? X509_verify_cert_error_string(vr) : "handshake failed");
        ERR_clear_error();
        SSL_free(ssl); close(fd);
        return;
    }
    fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
    c->ssl = ssl; c->fd = fd; c->rlen = 0; c->connects++;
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
    /* pull everything available into the line buffer */
    for (;;) {
        if (c->rlen >= RBUF - 1) { drop(c, "oversized message"); return 0; }
        int n = SSL_read(c->ssl, c->rbuf + c->rlen, (int)(RBUF - 1 - c->rlen));
        if (n > 0) { c->rlen += (size_t)n; continue; }
        int e = SSL_get_error(c->ssl, n);
        if (e == SSL_ERROR_WANT_READ || e == SSL_ERROR_WANT_WRITE) break;
        drop(c, e == SSL_ERROR_ZERO_RETURN ? "closed by station" : "TLS error");
        return 0;
    }
    return 1;
}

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
    return off == n ? n : -1;
}

int tls_chan_connected(const tls_chan_t *c) { return c && c->ssl != NULL; }
unsigned tls_chan_failures(const tls_chan_t *c) { return c ? c->failures : 0; }
const char *tls_chan_info(const tls_chan_t *c) { return c && c->ssl ? c->tls_info : ""; }
