/*
 * Client side of the latency observer.
 * QNX: open("/dev/tether/latency"), write() samples as text, devctl() to read.
 * Host: emulated over tipc.
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "latclient.h"
#include "tipc.h"
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <math.h>

#ifdef __QNXNTO__
#include <devctl.h>

int lat_open(int for_write)
{
    return open(TETHER_LATENCY_PATH, for_write ? O_WRONLY : O_RDONLY);
}

int lat_report(int h, int path, double ms)
{
    char line[48];
    static const char *names[] = { "g2g", "up", "loop", "rtt", "vloop" };
    if (path < 0 || path > 4 || !isfinite(ms)) return -1;
    int n = snprintf(line, sizeof(line), "%s %.1f\n", names[path], ms);
    return write(h, line, (size_t)n) == n ? 0 : -1;
}

int lat_get(int h, tether_latency_t *out)
{
    int rc = devctl(h, DCMD_TETHER_LAT_GET, out, sizeof(*out), NULL);
    if (rc != EOK) { errno = rc; return -1; }
    return 0;
}

void lat_close(int h) { close(h); }

#else

int lat_open(int for_write)
{
    (void)for_write;
    return tipc_connect(TETHER_SVC_LATENCY);
}

int lat_report(int h, int path, double ms)
{
    if (path < 0 || path > 4 || !isfinite(ms)) return -1;
    tmsg_lat_report_t m = { { TMSG_LAT_REPORT, 0 }, (uint8_t)path, (float)ms };
    int unused;
    return tipc_send(h, &m, sizeof(m), &unused, sizeof(unused));
}

int lat_get(int h, tether_latency_t *out)
{
    tmsg_hdr_t m = { TMSG_LAT_GET, 0 };
    return tipc_send(h, &m, sizeof(m), out, sizeof(*out));
}

void lat_close(int h) { tipc_close(h); }
#endif
