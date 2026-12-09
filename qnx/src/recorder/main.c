/*
 * tether-recorder: tamper-evident event log (SHA-256 hash chain).
 *
 * Every line: seq|t_ms|type|detail|prev_hash|hash, hash = sha256(everything
 * before it). Editing, deleting or reordering any line breaks the chain;
 * `tether-verify <log>` finds the first bad line. On start the recorder verifies
 * the existing log and continues the chain.
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "tether.h"
#include "tipc.h"
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define RING 256
static tether_event_t g_ring[RING];
static uint32_t g_seq;
static char g_prev[65];
static int g_fd = -1;

static void load_existing(const char *path)
{
    memset(g_prev, '0', 64); g_prev[64] = 0;
    int bad = 0; char err[128];
    int n = tether_chain_verify_file(path, &bad, err, sizeof(err));
    if (n < 0) { tlog("new log %s", path); return; }
    FILE *f = fopen(path, "r");
    char line[512];
    if (!f) return;
    int k = 0;
    while (fgets(line, sizeof(line), f) && k < n) {
        k++;
        unsigned seq; unsigned long long t;
        char *h = strrchr(line, '|');
        if (sscanf(line, "%u|%llu|", &seq, &t) == 2 && h) {
            g_seq = seq;
            memcpy(g_prev, h + 1, 64);
        }
    }
    fclose(f);
    if (bad) {
        tlog("WARNING: existing log invalid at line %d (%s); continuing chain after line %d", bad, err, n);
    } else {
        tlog("existing log verified: %d events, chain intact", n);
    }
}

static uint32_t record(const char *type, const char *detail)
{
    char line[512], hash[65];
    uint32_t seq = g_seq + 1;
    uint64_t t = tether_wall_ms();
    int n = tether_chain_line(seq, t, type, detail, g_prev, hash, line, sizeof(line));
    if (n < 0) return 0;
    if (g_fd >= 0) {
        if (write(g_fd, line, (size_t)n) != n) tlog("write: %s", strerror(errno));
        fdatasync(g_fd);
    }
    g_seq = seq;
    memcpy(g_prev, hash, 65);
    tether_event_t *e = &g_ring[seq % RING];
    e->seq = seq; e->t_ms = t;
    snprintf(e->type, sizeof(e->type), "%s", type);
    snprintf(e->detail, sizeof(e->detail), "%s", detail);
    memcpy(e->hash, hash, 65);
    tlog("#%u %s %s", seq, type, detail);
    return seq;
}

int main(int argc, char **argv)
{
    const char *path = "/data/tether/events.log";
    int uid = 0, opt;
    while ((opt = getopt(argc, argv, "f:U:")) != -1) {
        if (opt == 'f') path = optarg;
        if (opt == 'U') uid = atoi(optarg);
    }
    tlog_init("tether-recorder");
    rt_fifo(20);
    tipc_srv_t *srv = tipc_server(TETHER_SVC_RECORDER);
    if (!srv) return 1;
    load_existing(path);
    g_fd = open(path, O_WRONLY | O_CREAT | O_APPEND, 0644);
    if (g_fd < 0) tlog("cannot open %s: %s (events kept in memory only)", path, strerror(errno));
    if (rt_drop_privileges(uid) != 0) tlog("drop privileges to %d failed", uid);
    char d[96]; rt_describe(d, sizeof(d));
    tlog("recording to %s (%s)", path, d);
    record("RECORDER_START", "event recorder online");

    union { tmsg_hdr_t hdr; tmsg_event_t ev; tmsg_get_events_t ge; uint8_t raw[512]; } m;
    tipc_info_t info;
    for (;;) {
        int n = tipc_recv(srv, &m, sizeof(m), &info);
        if (n < 0) return 1;
        if (info.is_pulse) continue;
        if (m.hdr.type == TMSG_EVENT) {
            /* Idempotent: a sender that timed out and retried gets the same answer. */
            static struct { int32_t pid; uint32_t lseq, seq; } last[16];
            int slot = -1, freeslot = 0;
            for (int i = 0; i < 16; i++) {
                if (last[i].pid == m.ev.src_pid && m.ev.src_pid) { slot = i; break; }
                if (!last[i].pid) freeslot = i;
            }
            if (slot >= 0 && m.ev.lseq && m.ev.lseq <= last[slot].lseq) {
                tipc_reply(srv, info.rcvid, &last[slot].seq, sizeof(last[slot].seq));
                continue;
            }
            m.ev.type[sizeof(m.ev.type) - 1] = 0;
            m.ev.detail[sizeof(m.ev.detail) - 1] = 0;
            uint32_t s = record(m.ev.type, m.ev.detail);
            if (slot < 0) { slot = freeslot; last[slot].pid = m.ev.src_pid; }
            last[slot].lseq = m.ev.lseq; last[slot].seq = s;
            tipc_reply(srv, info.rcvid, &s, sizeof(s));
        } else if (m.hdr.type == TMSG_GET_EVENTS) {
            tether_events_reply_t r;
            memset(&r, 0, sizeof(r));
            uint32_t from = m.ge.since == 0xffffffffu ? g_seq + 1 : m.ge.since + 1;
            if (g_seq >= RING && from + RING <= g_seq) from = g_seq - RING + 1;
            for (uint32_t s = from; s <= g_seq && r.n < TETHER_EVT_BATCH; s++) {
                if (g_ring[s % RING].seq == s) r.ev[r.n++] = g_ring[s % RING];
            }
            r.last_seq = g_seq;
            tipc_reply(srv, info.rcvid, &r, sizeof(r));
        } else {
            tipc_error(srv, info.rcvid, ENOSYS);
        }
    }
}
