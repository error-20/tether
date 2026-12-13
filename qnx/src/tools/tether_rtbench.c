/*
 * tether-rtbench: timing benchmark for the 100 Hz safety loop.
 *
 * Runs a 10 ms timer-pulse loop the same way tether-envelope does (a timer
 * delivering pulses to a channel, optional SCHED_FIFO + CPU runmask) and records how far each tick lands from
 * its 10 ms period. It also reads the live envelope's own tick and overrun
 * counters before and after, so the report covers the real safety loop too.
 *
 *   tether-rtbench [-t seconds] [-f prio] [-m runmask] [-n name]
 *     -f 50 -m 2   as the envelope runs (SCHED_FIFO 50, CPU 1)
 *     (no -f)      default time-sharing priority, for comparison
 *
 * Prints one JSON line. See qnx/tests/timing_bench.sh.
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "tether.h"
#include "tipc.h"
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <time.h>
#ifdef __QNXNTO__
#include <sys/neutrino.h>
#include <sys/siginfo.h>
#endif

/* A private 10 ms tick source. On QNX: an unnamed channel and a timer that
 * delivers a pulse to it, the same mechanism tipc_timer() gives the envelope,
 * without registering a name. On a host: clock_nanosleep on absolute time. */
#ifdef __QNXNTO__
static int g_chid = -1;
static int tick_init(int prio)
{
    g_chid = ChannelCreate(0);
    if (g_chid < 0) return -1;
    int coid = ConnectAttach(0, 0, g_chid, _NTO_SIDE_CHANNEL, 0);
    if (coid < 0) return -1;
    struct sigevent ev;
    SIGEV_PULSE_INIT(&ev, coid, prio, TPULSE_TICK, 0);
    timer_t t;
    if (timer_create(CLOCK_MONOTONIC, &ev, &t) != 0) return -1;
    struct itimerspec its = { { 0, 10000000 }, { 0, 10000000 } };
    return timer_settime(t, 0, &its, NULL);
}
static int tick_wait(void)
{
    struct _pulse p;
    for (;;) {
        int r = MsgReceivePulse(g_chid, &p, sizeof(p), NULL);
        if (r < 0) return -1;
        if (p.code == TPULSE_TICK) return 0;
    }
}
#else
static struct timespec g_next;
static int tick_init(int prio) { (void)prio; return clock_gettime(CLOCK_MONOTONIC, &g_next); }
static int tick_wait(void)
{
    g_next.tv_nsec += 10000000;
    if (g_next.tv_nsec >= 1000000000) { g_next.tv_nsec -= 1000000000; g_next.tv_sec++; }
    return clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &g_next, NULL);
}
#endif

#define PERIOD_NS 10000000ull
static const uint64_t EDGE_US[] = { 50, 100, 250, 500, 1000, 2000, 5000 };
#define NB ((int)(sizeof(EDGE_US) / sizeof(EDGE_US[0])) + 1)

static int env_counters(uint32_t *tick, uint32_t *over)
{
    int c = tipc_connect(TETHER_SVC_ENVELOPE);
    if (c < 0) return -1;
    tmsg_hdr_t q = { TMSG_GET_STATUS, 0 };
    static tether_status_t st;
    int r = tipc_send(c, &q, sizeof(q), &st, sizeof(st));
    tipc_close(c);
    if (r != 0) return -1;
    *tick = st.tick; *over = st.overruns;
    return 0;
}

int main(int argc, char **argv)
{
    int secs = 30, prio = 0, opt;
    unsigned mask = 0;
    const char *name = "bench";
    while ((opt = getopt(argc, argv, "t:f:m:n:")) != -1) {
        if (opt == 't') secs = atoi(optarg);
        if (opt == 'f') prio = atoi(optarg);
        if (opt == 'm') mask = (unsigned)strtoul(optarg, NULL, 0);
        if (opt == 'n') name = optarg;
    }
    if (secs < 1 || secs > 3600) secs = 30;
    rt_lock_memory();
    if (prio > 0 && rt_fifo(prio) != 0) { fprintf(stderr, "rtbench: SCHED_FIFO %d refused: %s\n", prio, strerror(errno)); return 1; }
    if (mask) rt_runmask(mask);
    char desc[96];
    rt_describe(desc, sizeof(desc));

    uint32_t t0 = 0, o0 = 0, t1 = 0, o1 = 0;
    int have_env = env_counters(&t0, &o0) == 0;

    if (tick_init(prio > 0 ? prio : 10) != 0) { fprintf(stderr, "rtbench: timer: %s\n", strerror(errno)); return 1; }
    uint64_t hist[NB]; memset(hist, 0, sizeof(hist));
    uint64_t last = 0, n = 0, late15 = 0, max_us = 0, sum_us = 0;
    uint64_t start = tether_now_ns(), end = start + (uint64_t)secs * 1000000000ull;
    for (;;) {
        if (tick_wait() != 0) break;
        uint64_t now = tether_now_ns();
        if (last) {
            uint64_t dt = now - last;
            uint64_t dev = (dt > PERIOD_NS ? dt - PERIOD_NS : PERIOD_NS - dt) / 1000ull;
            int b = 0;
            while (b < NB - 1 && dev >= EDGE_US[b]) b++;
            hist[b]++; n++; sum_us += dev;
            if (dev > max_us) max_us = dev;
            if (dt > 15000000ull) late15++;            /* the envelope's own overrun rule */
        }
        last = now;
        if (now >= end) break;
    }
    if (have_env) have_env = env_counters(&t1, &o1) == 0;

    /* percentiles from the histogram (upper bucket edge; the top bucket reports the maximum) */
    uint64_t p99 = max_us, p999 = max_us, acc = 0;
    int got99 = 0, got999 = 0;
    for (int b = 0; b < NB; b++) {
        acc += hist[b];
        uint64_t edge = b < NB - 1 ? EDGE_US[b] : max_us;
        if (!got99 && n && acc * 100 >= n * 99) { p99 = edge; got99 = 1; }
        if (!got999 && n && acc * 1000 >= n * 999) { p999 = edge; got999 = 1; }
    }
    printf("{\"name\":\"%s\",\"sched\":\"%s\",\"seconds\":%d,\"ticks\":%llu,\"expected\":%d,"
           "\"mean_us\":%.1f,\"p99_us\":%llu,\"p999_us\":%llu,\"max_us\":%llu,\"late_over_15ms\":%llu,\"hist_us\":{",
           name, desc, secs, (unsigned long long)n, secs * 100, n ? (double)sum_us / (double)n : 0.0,
           (unsigned long long)(p99 > max_us ? max_us : p99), (unsigned long long)(p999 > max_us ? max_us : p999),
           (unsigned long long)max_us, (unsigned long long)late15);
    for (int b = 0; b < NB; b++) {
        if (b < NB - 1) printf("\"<%llu\":%llu,", (unsigned long long)EDGE_US[b], (unsigned long long)hist[b]);
        else printf("\">=%llu\":%llu}", (unsigned long long)EDGE_US[NB - 2], (unsigned long long)hist[b]);
    }
    if (have_env) printf(",\"envelope\":{\"ticks\":%u,\"overruns\":%u}", t1 - t0, o1 - o0);
    printf("}\n");
    return 0;
}
