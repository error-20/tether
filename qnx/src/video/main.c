/*
 * tether-video: vehicle side of the video path. Receives per-frame
 * glass-to-glass measurements from the operator station and feeds them to the
 * latency observer (/dev/tether/latency).
 *
 * Runs under SCHED_SPORADIC (prio 35, budget 2 ms per 10 ms, then prio 8):
 * high enough to keep video timing fresh, but a runaway video process cannot
 * take CPU from the link, the recorder or anything else above prio 8.
 * Send SIGUSR1 to make it spin (simulated runaway) to show the budget at work;
 * send SIGKILL to show SLM restarting it while the MRM stops the car.
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "tether.h"
#include "tipc.h"
#include "udp.h"
#include "tlschan.h"
#include "latclient.h"
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
#include <math.h>

static volatile sig_atomic_t g_burn;
static void on_usr1(int sig) { (void)sig; g_burn = !g_burn; }

int main(int argc, char **argv)
{
    const char *host = "10.0.2.2";
    int port = 47001, uid = 0, opt;
    const char *ca = "/data/tether/keys/ca.crt", *cert = "/data/tether/keys/vehicle.crt";
    const char *key = "/data/tether/keys/vehicle.key", *sname = "tether-station", *crl = NULL;   /* -R: CRL (PROTOCOL 8); none = unchanged */
    while ((opt = getopt(argc, argv, "s:p:U:A:C:K:N:R:")) != -1) {
        if (opt == 'R') crl = optarg;
        if (opt == 'A') ca = optarg;
        if (opt == 'C') cert = optarg;
        if (opt == 'K') key = optarg;
        if (opt == 'N') sname = optarg;
        if (opt == 's') host = udp_station_arg(optarg);
        if (opt == 'p') port = atoi(optarg);
        if (opt == 'U') uid = atoi(optarg);
    }
    tlog_init("tether-video");
    signal(SIGPIPE, SIG_IGN);
    signal(SIGUSR1, on_usr1);
    rt_sporadic(35, 8, 2000, 10000, 8);
    rt_runmask(0x1);
    tls_chan_t *tc = tls_chan_new(host, port, ca, cert, key, sname);
    if (!tc) {
        tlog("FATAL: cannot load the TLS identity (%s, %s, %s); refusing to run an unauthenticated video channel", ca, cert, key);
        sleep(5);
        return 1;
    }
    if (crl && tls_chan_set_crl(tc, crl) != 0) {   /* a CRL was asked for but cannot be used: fail closed */
        tlog("FATAL: cannot load the revocation list %s; refusing to run without the revocation check that was asked for", crl);
        sleep(5);
        return 1;
    }
    if (rt_drop_privileges(uid) != 0) tlog("drop privileges to %d failed", uid);
    char d[96]; rt_describe(d, sizeof(d));
    tlog("station %s:%d over TLS 1.3, mutual certificates (%s, uid %d)", host, port, d, (int)getuid());

    int lat = -1;
    uint64_t t_hello = 0, frames = 0, t_report = 0;
    char buf[UDP_MAX + 1];
    int was_burning = 0;
    for (;;) {
        tls_chan_service(tc, 20);
        for (int k = 0; k < 256 && tls_chan_readline(tc, buf, sizeof(buf)) > 0; k++) {
            unsigned frame; double g2g; char cam[24] = ""; unsigned long long tv_cap = 0;
            int got = sscanf(buf, "G2G %u %lf %23s %llu", &frame, &g2g, cam, &tv_cap);
            if (got >= 2 && isfinite(g2g) && g2g >= 0.0 && g2g <= 60000.0) {
                if (lat < 0) lat = lat_open(1);
                if (lat >= 0 && lat_report(lat, 0, g2g) != 0) { lat_close(lat); lat = -1; }
                /* car-measured video loop (5.3): our own timestamp, carried through
                 * the camera frame and echoed by the operator page */
                unsigned long long nowv = tether_now_ns() / 1000000ull;
                if (got == 4 && tv_cap > 0 && tv_cap <= nowv && nowv - tv_cap <= 10000ull && lat >= 0)
                    lat_report(lat, 4, (double)(nowv - tv_cap));
                frames++;
            }
        }
        uint64_t now = tether_now_ns() / 1000000ull;
        if (now - t_hello >= 500) { t_hello = now; tls_chan_sendf(tc, "HELLO video 1"); }
        if (now - t_report >= 10000) {
            t_report = now;
            tlog("%llu frame timings forwarded", (unsigned long long)frames);
        }
        if (g_burn != was_burning) {
            was_burning = g_burn;
            tlog(g_burn ? "SIMULATED RUNAWAY: spinning (sporadic budget caps us)" : "runaway stopped");
        }
        if (g_burn) {   /* spin ~50 ms between polls */
            uint64_t until = tether_now_ns() + 50000000ull;
            while (tether_now_ns() < until) ;
        }
    }
}
