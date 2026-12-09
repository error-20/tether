/* SPDX-License-Identifier: Apache-2.0 */
#ifndef TETHER_UDP_H
#define TETHER_UDP_H
#include <stdarg.h>
#define UDP_MAX 8192
const char *udp_station_arg(const char *arg);
int udp_client(const char *host, int port);   /* connected, non-blocking */
int udp_sendf(int fd, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
#endif
