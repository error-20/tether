/* TLS 1.3 mutual-certificate client channel (docs/PROTOCOL.md 5.1).
 * SPDX-License-Identifier: Apache-2.0 */
#ifndef TLSCHAN_H
#define TLSCHAN_H
#include <stddef.h>

typedef struct tls_chan tls_chan_t;

/* NULL if the CA, certificate or key cannot be loaded (callers refuse to run). */
tls_chan_t *tls_chan_new(const char *host, int port, const char *ca, const char *cert,
                         const char *key, const char *servername);
/* Optional: load a CA-signed CRL and refuse a revoked station certificate (also an expired or missing CRL: fail closed).
 * 0 on success, -1 if the file cannot be loaded (callers refuse to run). Without this call revocation is not checked. */
int  tls_chan_set_crl(tls_chan_t *c, const char *crl_path);
/* (Re)connects when needed, waits up to timeout_ms for data, buffers it.
 * Returns 1 when connected. */
int  tls_chan_service(tls_chan_t *c, int timeout_ms);
/* Next complete line (without '\n'): >0 consumed, 0 none buffered. */
int  tls_chan_readline(tls_chan_t *c, char *out, size_t len);
int  tls_chan_sendf(tls_chan_t *c, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
int  tls_chan_connected(const tls_chan_t *c);
unsigned tls_chan_failures(const tls_chan_t *c);   /* refused handshakes */
const char *tls_chan_info(const tls_chan_t *c);    /* "TLSv1.3 TLS_AES_256_GCM_SHA384" */
/* Drop and reconnect if nothing arrives for ms (0 = off). */
void tls_chan_set_rx_timeout(tls_chan_t *c, int ms);
#endif
