/* SPDX-License-Identifier: Apache-2.0 */
#ifndef LATCLIENT_H
#define LATCLIENT_H
#include "tether.h"

int  lat_open(int for_write);                 /* handle or -1 */
int  lat_report(int h, int path, double ms);  /* path 0 g2g, 1 uplink, 2 loop, 3 rtt, 4 vloop */
int  lat_get(int h, tether_latency_t *out);
void lat_close(int h);

#endif
