/*
 * tether-recorder: tamper-evident event log.
 *
 * Every line: seq|t_ms|type|detail|prev_hash|hash with
 *   hash = HMAC-SHA256(recorder_key, "seq|t_ms|type|detail|prev_hash").
 * After every event the recorder rewrites an authenticated head record
 * (events.head: "seq hash HMAC(key, head|seq|hash)"). Editing, deleting,
 * reordering, truncating or re-hashing the log is detected by
 * `tether-verify -k <key> -H <head> <log>`; without the device key nobody can
 * produce a log that verifies.
 *
 * On start the recorder verifies the existing log against the head. A log that
 * fails is preserved under a new name and a new chain starts with a record of
 * the failure (it is never silently continued).
 *
 * Only the safety identity (uid 1101: envelope, MRM) may append events; the
 * retry de-duplication uses the kernel-supplied sender pid.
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
#include <sys/stat.h>
#include <unistd.h>

#define RING 256
static tether_event_t g_ring[RING];
static uint32_t g_seq;
static char g_prev[65];
static int g_fd = -1;
static uint8_t g_key[32];
static const char *g_head;
static char g_note[1024];

static int load_or_create_key(const char *path)
{
    if (tether_load_key(path, g_key) == 0) return 0;
    /* First start: create a device key (never leaves the vehicle). */
    int r = open("/dev/urandom", O_RDONLY);
    if (r < 0 || read(r, g_key, 32) != 32) { if (r >= 0) close(r); return -1; }
    close(r);
    char hex[65];
    thex(g_key, 32, hex);
    int fd = open(path, O_WRONLY | O_CREAT | O_EXCL, 0600);
    if (fd < 0) return -1;
    int ok = write(fd, hex, 64) == 64 && write(fd, "\n", 1) == 1;
    fsync(fd);
    close(fd);
    tlog("created recorder key %s", path);
    return ok ? 0 : -1;
}

static void write_head(void)
{
    char buf[200], tmp[512];
    int n = tether_chain_head(g_key, g_seq, g_prev, buf, sizeof(buf));
    if (n < 0) return;
    snprintf(tmp, sizeof(tmp), "%s.tmp", g_head);
    int fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) return;
    if (write(fd, buf, (size_t)n) == n) { fdatasync(fd); close(fd); rename(tmp, g_head); }
    else close(fd);
}

static void load_existing(const char *path)
{
    memset(g_prev, '0', 64); g_prev[64] = 0;
    g_seq = 0;
    if (access(path, F_OK) != 0) {
        if (access(g_head, F_OK) == 0) {
            /* The head says records existed but the log is gone: deleted. */
            char saved[512];
            snprintf(saved, sizeof(saved), "%s.orphan-%llu", g_head, (unsigned long long)tether_wall_ms());
            rename(g_head, saved);
            snprintf(g_note, sizeof(g_note), "previous log MISSING while its head record exists (deleted); head preserved as %s", saved);
            tlog("WARNING: %s", g_note);
        } else tlog("new log %s", path);
        return;
    }
    struct stat st;
    bool have_head = access(g_head, F_OK) == 0;
    bool empty = stat(path, &st) == 0 && st.st_size == 0;
    int bad = 0; char err[200];
    int n = tether_chain_verify_file(path, g_key, (have_head || !empty) ? g_head : NULL, &bad, err, sizeof(err));
    if (n >= 0 && !bad) {
        /* Continue the verified chain. */
        FILE *f = fopen(path, "r");
        char line[512];
        while (f && fgets(line, sizeof(line), f)) {
            unsigned seq; char *h = strrchr(line, '|');
            if (sscanf(line, "%u|", &seq) == 1 && h) { g_seq = seq; memcpy(g_prev, h + 1, 64); g_prev[64] = 0; }
        }
        if (f) fclose(f);
        tlog("existing log verified: %d events, keyed chain and head intact", n);
        return;
    }
    char saved[512];
    snprintf(saved, sizeof(saved), "%s.failed-%llu", path, (unsigned long long)tether_wall_ms());
    rename(path, saved);
    snprintf(g_note, sizeof(g_note), "previous log FAILED verification (%s); preserved as %s", err, saved);
    tlog("WARNING: %s", g_note);
}

static uint32_t record(const char *type, const char *detail)
{
    char line[512], hash[65];
    uint32_t seq = g_seq + 1;
    uint64_t t = tether_wall_ms();
    int n = tether_chain_line(g_key, seq, t, type, detail, g_prev, hash, line, sizeof(line));
    if (n < 0) return 0;
    if (g_fd >= 0) {
        if (write(g_fd, line, (size_t)n) != n) tlog("write: %s", strerror(errno));
        fdatasync(g_fd);
    }
    g_seq = seq;
    memcpy(g_prev, hash, 65);
    write_head();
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
    const char *path = "/data/tether/log/events.log";
    const char *keypath = "/data/tether/keys/recorder.key";
    const char *head = NULL;
    int uid = 0, opt;
    while ((opt = getopt(argc, argv, "f:U:k:H:")) != -1) {
        if (opt == 'f') path = optarg;
        if (opt == 'U') uid = atoi(optarg);
        if (opt == 'k') keypath = optarg;
        if (opt == 'H') head = optarg;
    }
    static char headbuf[512];
    if (!head) { snprintf(headbuf, sizeof(headbuf), "%s.head", path); head = headbuf; }
    g_head = head;
    tlog_init("tether-recorder");
    rt_fifo(20);
    tipc_srv_t *srv = tipc_server(TETHER_SVC_RECORDER);
    if (!srv) return 1;
    if (load_or_create_key(keypath) != 0) { tlog("FATAL: no recorder key at %s", keypath); return 1; }
    load_existing(path);
    g_fd = open(path, O_WRONLY | O_CREAT | O_APPEND, 0644);
    if (g_fd < 0) tlog("cannot open %s: %s (events kept in memory only)", path, strerror(errno));
    if (rt_drop_privileges(uid) != 0) tlog("drop privileges to %d failed", uid);
    char d[96]; rt_describe(d, sizeof(d));
    tlog("recording to %s, head %s (%s)", path, head, d);
    record("RECORDER_START", g_note[0] ? g_note : "event recorder online");

    union { tmsg_hdr_t hdr; tmsg_event_t ev; tmsg_get_events_t ge; uint8_t raw[512]; } m;
    tipc_info_t info;
    for (;;) {
        int n = tipc_recv(srv, &m, sizeof(m), &info);
        if (n < 0) return 1;
        if (info.is_pulse) continue;
        if (n < (int)sizeof(tmsg_hdr_t)) { tipc_error(srv, info.rcvid, EINVAL); continue; }
        if (m.hdr.type == TMSG_EVENT) {
            if (n < (int)sizeof(tmsg_event_t)) { tipc_error(srv, info.rcvid, EINVAL); continue; }
#ifdef __QNXNTO__
            /* Only the safety identity writes evidence (fail closed if unknown). */
            if (info.euid != TETHER_UID_CTL) { tipc_error(srv, info.rcvid, EPERM); continue; }
#endif
            /* Idempotent retries, keyed by the KERNEL's sender pid (a client field
             * could be forged to suppress another process's events). */
            int32_t who = info.pid > 0 ? info.pid : m.ev.src_pid;
            static struct { int32_t pid; uint32_t lseq, seq; } last[16];
            int slot = -1, freeslot = 0;
            for (int i = 0; i < 16; i++) {
                if (last[i].pid == who && who) { slot = i; break; }
                if (!last[i].pid) freeslot = i;
            }
            if (slot >= 0 && m.ev.lseq && m.ev.lseq == last[slot].lseq) {   /* exact retry only */
                tipc_reply(srv, info.rcvid, &last[slot].seq, sizeof(last[slot].seq));
                continue;
            }
            m.ev.type[sizeof(m.ev.type) - 1] = 0;
            m.ev.detail[sizeof(m.ev.detail) - 1] = 0;
            uint32_t s = record(m.ev.type, m.ev.detail);
            if (slot < 0) { slot = freeslot; last[slot].pid = who; }
            last[slot].lseq = m.ev.lseq; last[slot].seq = s;
            tipc_reply(srv, info.rcvid, &s, sizeof(s));
        } else if (m.hdr.type == TMSG_GET_EVENTS) {
            if (n < (int)sizeof(tmsg_get_events_t)) { tipc_error(srv, info.rcvid, EINVAL); continue; }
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
