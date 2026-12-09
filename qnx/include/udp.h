/* SPDX-License-Identifier: Apache-2.0 */
#ifndef TETHER_UDP_H
#define TETHER_UDP_H
#include <stdarg.h>
#define UDP_MAX 8192
const char *udp_station_arg(const char *arg);
int udp_client(const char *host, int port);   /* connected, non-blocking */
int udp_sendf(int fd, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
/* HMAC-SHA256 authenticated datagrams, docs/PROTOCOL.md 4.1.
 * auth_init: load the 32-byte key (hex file); chan_out/chan_in e.g. "V>S:link"/"S>V:link". */
int auth_init(const char *keypath, const char *chan_out, const char *chan_in);
int auth_sendf(int fd, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
/* Verifies MAC and anti-replay seq; strips the trailer in place. Returns the
 * payload length, or -1 (dropped, counted) if not authentic. */
int auth_verify(char *buf, int n);
unsigned auth_rejects(void);
#endif
