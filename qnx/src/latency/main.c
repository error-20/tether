/*
 * tether-latency: the latency observer, a QNX resource manager at /dev/tether/latency.
 *
 *   echo "g2g 182.5" > /dev/tether/latency     # video glass-to-glass sample (ms)
 *   echo "up 41.0"   > /dev/tether/latency     # command uplink sample (ms)
 *   cat /dev/tether/latency                    # human-readable summary
 *   devctl(fd, DCMD_TETHER_LAT_GET, ...)       # binary tether_latency_t (envelope)
 *
 * The envelope (SCHED_FIFO 50) reads it every 10 ms. QNX message passing gives
 * priority inheritance: while serving the envelope this resource manager runs at
 * the envelope's priority, while serving tether-video it runs at video's.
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

static tether_latwin_t g_win[5];   /* 0 g2g, 1 uplink, 2 command loop, 3 rtt, 4 video loop (car-measured) */
static tether_profile_t g_prof;

static void compute(tether_latency_t *o)
{
    uint64_t now = tether_now_ns();
    double mean, p95, last;
    memset(o, 0, sizeof(*o));
    o->g2g_n = (uint32_t)tether_latwin_stats(&g_win[0], now, 2000.0, &mean, &p95, &last);
    o->g2g_ms = mean; o->g2g_p95 = p95;
    o->up_n = (uint32_t)tether_latwin_stats(&g_win[1], now, 2000.0, &mean, &p95, &last);
    o->up_ms = mean; o->up_p95 = p95;
    o->g2g_age_ms = g_win[0].last_ns ? (now - g_win[0].last_ns) / 1e6 : 1e9;
    o->up_age_ms  = g_win[1].last_ns ? (now - g_win[1].last_ns) / 1e6 : 1e9;
    o->sum_ms = o->g2g_p95 + o->up_p95;
    o->trend_ms_s = tether_latwin_trend(&g_win[0], now, 1000.0) + tether_latwin_trend(&g_win[1], now, 1000.0);
    /* Car-side floor (audit claim 3): the client-reported sum may not go below
     * the operator loop and the station round trip the car measures itself. */
    double lmean, lp95, llast;
    int ln = tether_latwin_stats(&g_win[2], now, 2000.0, &lmean, &lp95, &llast);
    o->loop_ms = ln ? lp95 : 0.0;
    o->loop_age_ms = g_win[2].last_ns ? (now - g_win[2].last_ns) / 1e6 : 1e9;
    double rmean, rp95, rlast;
    int rn = tether_latwin_stats(&g_win[3], now, 2000.0, &rmean, &rp95, &rlast);
    o->rtt_ms = rn ? rlast : 0.0;
    o->rtt_age_ms = g_win[3].last_ns ? (now - g_win[3].last_ns) / 1e6 : 1e9;
    double vmean, vp95, vlast;
    int vn = tether_latwin_stats(&g_win[4], now, 2000.0, &vmean, &vp95, &vlast);
    o->vloop_ms = vn ? vp95 : 0.0;
    o->vloop_age_ms = g_win[4].last_ns ? (now - g_win[4].last_ns) / 1e6 : 1e9;
    o->total_ms = o->sum_ms;
    o->floor = 0;
    if (o->loop_ms > o->total_ms)  { o->total_ms = o->loop_ms;  o->floor = 1; }
    if (o->vloop_ms > o->total_ms) { o->total_ms = o->vloop_ms; o->floor = 3; }
    if (o->rtt_ms > o->total_ms)   { o->total_ms = o->rtt_ms;   o->floor = 2; }
    /* Round-2 audit H2: the car-measured paths are MANDATORY. A client that
     * omits its echoes (or a video channel without real frames) leaves the
     * latency invalid: it cannot arm, and an armed car performs an MRM. */
    bool car_fresh = o->loop_age_ms < g_prof.lat_stale_ms &&
                     o->vloop_age_ms < g_prof.lat_stale_ms && o->rtt_age_ms < g_prof.lat_stale_ms;
    o->valid = (o->g2g_n > 0 && o->up_n > 0 &&
                o->g2g_age_ms < g_prof.lat_stale_ms && o->up_age_ms < g_prof.lat_stale_ms);
    o->valid = o->valid && car_fresh;
}

static void ingest_text(const char *buf, size_t n)
{
    char line[256];
    size_t L = n < sizeof(line) - 1 ? n : sizeof(line) - 1;
    memcpy(line, buf, L); line[L] = 0;
    char *save = NULL;
    for (char *tok = strtok_r(line, "\n", &save); tok; tok = strtok_r(NULL, "\n", &save)) {
        char key[8]; double ms;
        if (sscanf(tok, "%7s %lf", key, &ms) != 2) continue;
        if (!strcmp(key, "g2g")) tether_latwin_add(&g_win[0], ms, tether_now_ns());   /* rejects non-finite */
        else if (!strcmp(key, "up")) tether_latwin_add(&g_win[1], ms, tether_now_ns());
        else if (!strcmp(key, "loop")) tether_latwin_add(&g_win[2], ms, tether_now_ns());
        else if (!strcmp(key, "rtt")) tether_latwin_add(&g_win[3], ms, tether_now_ns());
        else if (!strcmp(key, "vloop")) tether_latwin_add(&g_win[4], ms, tether_now_ns());
        else if (!strcmp(key, "reset")) memset(g_win, 0, sizeof(g_win));
    }
}

static int summary(char *buf, size_t len)
{
    tether_latency_t o;
    compute(&o);
    return snprintf(buf, len,
        "valid=%d total_p95_ms=%.1f\n"
        "g2g_mean_ms=%.1f g2g_p95_ms=%.1f g2g_age_ms=%.0f g2g_n=%u\n"
        "up_mean_ms=%.1f up_p95_ms=%.1f up_age_ms=%.0f up_n=%u\n"
        "loop_p95_ms=%.1f vloop_p95_ms=%.1f rtt_ms=%.1f floor=%s\n"
        "samples_total=%llu\n",
        o.valid, o.total_ms, o.g2g_ms, o.g2g_p95, o.g2g_age_ms, o.g2g_n,
        o.up_ms, o.up_p95, o.up_age_ms, o.up_n,
        o.loop_ms, o.vloop_ms, o.rtt_ms, o.floor == 1 ? "loop" : o.floor == 2 ? "rtt" : o.floor == 3 ? "vloop" : "none",
        (unsigned long long)(g_win[0].total_samples + g_win[1].total_samples + g_win[2].total_samples));
}

#ifdef __QNXNTO__
/* ==================================================================== */
#include <sys/iofunc.h>
#include <sys/dispatch.h>
#include <sys/neutrino.h>
#include <devctl.h>

static resmgr_connect_funcs_t g_cfuncs;
static resmgr_io_funcs_t g_iofuncs;
static iofunc_attr_t g_attr;

static int io_write(resmgr_context_t *ctp, io_write_t *msg, RESMGR_OCB_T *ocb)
{
    int st = iofunc_write_verify(ctp, msg, ocb, NULL);
    if (st != EOK) return st;
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) return ENOSYS;
    size_t nbytes = _IO_WRITE_GET_NBYTES(msg);
    char buf[256];
    size_t n = nbytes < sizeof(buf) ? nbytes : sizeof(buf);
    if (resmgr_msgget(ctp, buf, n, sizeof(msg->i)) == -1) return errno;
    ingest_text(buf, n);
    _IO_SET_WRITE_NBYTES(ctp, nbytes);
    if (nbytes > 0) ocb->attr->flags |= IOFUNC_ATTR_MTIME | IOFUNC_ATTR_CTIME;
    return EOK;
}

static int io_read(resmgr_context_t *ctp, io_read_t *msg, RESMGR_OCB_T *ocb)
{
    int st = iofunc_read_verify(ctp, msg, ocb, NULL);
    if (st != EOK) return st;
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) return ENOSYS;
    char buf[512];
    int len = summary(buf, sizeof(buf));
    off_t off = ocb->offset;
    if (off >= len) { _IO_SET_READ_NBYTES(ctp, 0); return _RESMGR_NPARTS(0); }
    size_t n = (size_t)(len - off);
    if (n > _IO_READ_GET_NBYTES(msg)) n = _IO_READ_GET_NBYTES(msg);
    ocb->offset += (off_t)n;
    _IO_SET_READ_NBYTES(ctp, n);
    SETIOV(ctp->iov, buf + off, n);
    MsgReplyv(ctp->rcvid, (long)n, ctp->iov, 1);
    return _RESMGR_NOREPLY;
}

static int io_devctl(resmgr_context_t *ctp, io_devctl_t *msg, RESMGR_OCB_T *ocb)
{
    int st = iofunc_devctl_default(ctp, msg, ocb);
    if (st != _RESMGR_DEFAULT) return st;
    switch (msg->i.dcmd) {
    case DCMD_TETHER_LAT_GET: {
        tether_latency_t *o = _DEVCTL_DATA(msg->o);
        compute(o);
        memset(&msg->o, 0, sizeof(msg->o));
        msg->o.ret_val = 0;
        msg->o.nbytes = sizeof(*o);
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o) + sizeof(*o));
    }
    case DCMD_TETHER_LAT_RESET:
        memset(g_win, 0, sizeof(g_win));
        memset(&msg->o, 0, sizeof(msg->o));
        return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o));
    }
    return ENOSYS;
}

int main(int argc, char **argv)
{
    int uid = 0, opt;
    while ((opt = getopt(argc, argv, "U:")) != -1) if (opt == 'U') uid = atoi(optarg);
    tlog_init("tether-latency");
    tether_profile_default(&g_prof);
    rt_fifo(15);   /* base priority; inherits the client's priority per message */

    dispatch_t *dpp = dispatch_create();
    if (!dpp) { tlog("dispatch_create: %s", strerror(errno)); return 1; }
    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &g_cfuncs, _RESMGR_IO_NFUNCS, &g_iofuncs);
    g_iofuncs.write = io_write;
    g_iofuncs.read = io_read;
    g_iofuncs.devctl = io_devctl;
    /* Writers: tether-link and tether-video (gid 1102). Readers: the envelope
     * (devctl). Nobody else may write samples (audit: it was 0666). */
    iofunc_attr_init(&g_attr, S_IFCHR | 0664, NULL, NULL);
    g_attr.uid = TETHER_UID_SVC;
    g_attr.gid = TETHER_UID_NET;

    resmgr_attr_t rattr;
    memset(&rattr, 0, sizeof(rattr));
    rattr.nparts_max = 1;
    rattr.msg_max_size = 2048;
    if (resmgr_attach(dpp, &rattr, TETHER_LATENCY_PATH, _FTYPE_ANY, 0,
                      &g_cfuncs, &g_iofuncs, &g_attr) == -1) {
        tlog("resmgr_attach(%s): %s", TETHER_LATENCY_PATH, strerror(errno));
        return 1;
    }
    if (rt_drop_privileges(uid) != 0) tlog("drop privileges to %d failed", uid);
    char d[96]; rt_describe(d, sizeof(d));
    tlog("resource manager at %s (%s, uid %d)", TETHER_LATENCY_PATH, d, (int)getuid());

    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    for (;;) {
        if ((ctp = dispatch_block(ctp)) == NULL) { tlog("dispatch_block: %s", strerror(errno)); return 1; }
        dispatch_handler(ctp);
    }
}

#else
/* ==================================================================== */
/* Host emulation                                                        */
int main(void)
{
    tlog_init("tether-latency");
    tether_profile_default(&g_prof);
    tipc_srv_t *s = tipc_server(TETHER_SVC_LATENCY);
    if (!s) return 1;
    tlog("host emulation of %s on tipc %s", TETHER_LATENCY_PATH, TETHER_SVC_LATENCY);
    union { tmsg_hdr_t hdr; tmsg_lat_report_t rep; uint8_t raw[512]; } m;
    tipc_info_t info;
    for (;;) {
        int n = tipc_recv(s, &m, sizeof(m), &info);
        if (n < 0) return 1;
        if (info.is_pulse) continue;
        if (m.hdr.type == TMSG_LAT_REPORT) {
            if (n >= (int)sizeof(m.rep) && m.rep.path < 5)
                tether_latwin_add(&g_win[m.rep.path], m.rep.ms, tether_now_ns());   /* rejects non-finite */
            int ok = 0; tipc_reply(s, info.rcvid, &ok, sizeof(ok));
        } else if (m.hdr.type == TMSG_LAT_GET) {
            tether_latency_t o; compute(&o);
            tipc_reply(s, info.rcvid, &o, sizeof(o));
        } else {
            tipc_error(s, info.rcvid, ENOSYS);
        }
    }
    (void)ingest_text; (void)summary;
}
#endif
