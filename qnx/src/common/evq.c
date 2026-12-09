/*
 * evq: non-blocking event posting for hard real-time loops.
 * The envelope and MRM loops must never block on the recorder (which does
 * fdatasync). They post into a ring; a low-priority worker thread forwards
 * events to tether-recorder by message passing.
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "evq.h"
#include "tipc.h"
#include <pthread.h>
#include <sched.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

#define EVQ_N 256
static tmsg_event_t g_q[EVQ_N];
static int g_head, g_tail;
static uint32_t g_dropped;
static pthread_mutex_t g_mx = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t g_cv = PTHREAD_COND_INITIALIZER;
static int g_prio;
static uint32_t g_lseq;

static void *worker(void *arg)
{
    (void)arg;
    rt_fifo(g_prio);
    int coid = -1;
    for (;;) {
        pthread_mutex_lock(&g_mx);
        while (g_head == g_tail) pthread_cond_wait(&g_cv, &g_mx);
        tmsg_event_t ev = g_q[g_tail];
        pthread_mutex_unlock(&g_mx);
        tlog("event %s: %s", ev.type, ev.detail);

        while (coid < 0) {
            coid = tipc_connect(TETHER_SVC_RECORDER);
            if (coid < 0) usleep(200000);
        }
        uint32_t seq;
        if (tipc_send(coid, &ev, sizeof(ev), &seq, sizeof(seq)) != 0) {
            tipc_close(coid);
            coid = -1;
            usleep(100000);
            continue;          /* retry the same event */
        }
        pthread_mutex_lock(&g_mx);
        g_tail = (g_tail + 1) % EVQ_N;
        uint32_t lost = g_dropped;
        g_dropped = 0;
        pthread_mutex_unlock(&g_mx);
        if (lost) {
            /* a gap in the evidence is itself recorded, never silent */
            tmsg_event_t d;
            memset(&d, 0, sizeof(d));
            d.hdr.type = TMSG_EVENT;
            d.src_pid = (int32_t)getpid();
            pthread_mutex_lock(&g_mx); d.lseq = ++g_lseq; pthread_mutex_unlock(&g_mx);
            snprintf(d.type, sizeof(d.type), "EVENTS_DROPPED");
            snprintf(d.detail, sizeof(d.detail), "%u events dropped: event queue full", lost);
            tlog("event EVENTS_DROPPED: %s", d.detail);
            if (tipc_send(coid, &d, sizeof(d), &seq, sizeof(seq)) != 0) {
                pthread_mutex_lock(&g_mx); g_dropped += lost; pthread_mutex_unlock(&g_mx);
            }
        }
    }
    return NULL;
}

int evq_start(int prio)
{
    pthread_t t;
    g_prio = prio;
    return pthread_create(&t, NULL, worker, NULL);
}

void evq_post(const char *type, const char *fmt, ...)
{
    tmsg_event_t ev;
    memset(&ev, 0, sizeof(ev));
    ev.hdr.type = TMSG_EVENT;
    ev.src_pid = (int32_t)getpid();
    snprintf(ev.type, sizeof(ev.type), "%s", type);
    va_list ap;
    va_start(ap, fmt);
    vsnprintf(ev.detail, sizeof(ev.detail), fmt, ap);
    va_end(ap);
    /* No logging here: stderr may be a file on disk and this runs in the
     * hard real-time loop. The worker thread logs. */

    pthread_mutex_lock(&g_mx);
    int next = (g_head + 1) % EVQ_N;
    if (next == g_tail) g_dropped++;
    else { ev.lseq = ++g_lseq; g_q[g_head] = ev; g_head = next; pthread_cond_signal(&g_cv); }
    pthread_mutex_unlock(&g_mx);
}
