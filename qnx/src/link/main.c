/*
 * tether-link: the command and telemetry link to the operator station.
 *
 * Network facing, so it runs under a SCHED_SPORADIC budget: a packet flood can
 * use at most its budget at its normal priority, then it drops to background.
 * It never writes vehicle commands: it forwards operator commands to the
 * envelope, which decides what reaches the vehicle.
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "tether.h"
#include "tipc.h"
#include "udp.h"
#include "latclient.h"
#include <errno.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

static int g_env = -1, g_rec = -1, g_lat = -1;
static double g_rtt = -1;
static tether_world_t W;
static tether_profile_t P;

static int env_call(void *msg, size_t len, tether_status_t *st)
{
    if (g_env < 0) g_env = tipc_connect(TETHER_SVC_ENVELOPE);
    if (g_env < 0) return -1;
    if (tipc_send(g_env, msg, len, st, sizeof(*st)) != 0) { tipc_close(g_env); g_env = -1; return -1; }
    return 0;
}

/* Envelope down (crashed, killed, restarting): keep the operator informed from
 * the vehicle and the MRM executor directly (read-only queries). */
static int degraded_status(tether_status_t *st)
{
    static int mrm = -1;
    memset(st, 0, sizeof(*st));
    tether_mrm_status_t ms;
    memset(&ms, 0, sizeof(ms));
    if (mrm < 0) mrm = tipc_connect(TETHER_SVC_MRM);
    if (mrm < 0) return -1;
    tmsg_hdr_t mq = { TMSG_MRM_STATUS, 0 };
    if (tipc_send(mrm, &mq, sizeof(mq), &ms, sizeof(ms)) != 0) { tipc_close(mrm); mrm = -1; return -1; }
    st->veh = ms.veh;
    st->mode = ms.active ? (st->veh.v < 0.05 ? MODE_SAFE_STOP : MODE_MRM) : MODE_DISARMED;
    st->mrm_reason = ms.active ? ms.reason : MRM_ENVELOPE_LOST;
    st->env.v_cap = P.v_cap;
    st->lat.g2g_age_ms = st->lat.up_age_ms = 1e9;
    st->cmd_age_ms = 1e9;
    st->t_ms = tether_wall_ms();
    snprintf(st->op, sizeof(st->op), "-");
    return 0;
}

static unsigned g_cov_n;

/* The vehicle's learned connectivity map, as COV JSON (docs/PROTOCOL.md). */
static void send_cov(int fd)
{
    static tether_covmap_t m;
    tmsg_hdr_t q = { TMSG_GET_COV, 0 };
    if (g_env < 0 || tipc_send(g_env, &q, sizeof(q), &m, sizeof(m)) != 0) return;
    g_cov_n = m.n_known;
    static char buf[UDP_MAX];
    int o = snprintf(buf, sizeof(buf), "COV {\"cell\":%.0f,\"x0\":%.0f,\"y0\":%.0f,\"w\":%d,\"h\":%d,\"v\":[",
                     TETHER_COV_CELL, TETHER_COV_X0, TETHER_COV_Y0, TETHER_COV_W, TETHER_COV_H);
    for (int iy = 0; iy < TETHER_COV_H; iy++)
        for (int ix = 0; ix < TETHER_COV_W; ix++)
            o += snprintf(buf + o, sizeof(buf) - (size_t)o, "%s%u", (ix || iy) ? "," : "", m.ms[iy][ix]);
    o += snprintf(buf + o, sizeof(buf) - (size_t)o, "]}");
    if (o > 0 && o < (int)sizeof(buf)) send(fd, buf, (size_t)o, 0);
}

static void send_map(int fd)
{
    char buf[UDP_MAX - 8];
    if (tether_world_to_json(&W, buf, sizeof(buf)) > 0) udp_sendf(fd, "MAP %s", buf);
}

static void send_tel(int fd, const tether_status_t *s)
{
    double total = s->lat.total_ms + P.t_camera_ms + P.t_actuation_ms;
    double age = s->lat.g2g_age_ms > s->lat.up_age_ms ? s->lat.g2g_age_ms : s->lat.up_age_ms;
    if (age > 99999) age = 99999;
    double cmd_age = s->cmd_age_ms > 99999 ? 99999 : s->cmd_age_ms;
    double d_fence = s->env.d_fence > 9999 ? 9999 : s->env.d_fence;
    double d_obs = s->env.d_obs > 9999 ? 9999 : s->env.d_obs;
    udp_sendf(fd,
        "TEL {\"t\":%llu,\"x\":%.2f,\"y\":%.2f,\"hdg\":%.4f,\"v\":%.3f,\"a\":%.2f,\"steer\":%.3f,"
        "\"v_max\":%.3f,\"v_cap\":%.3f,\"mode\":\"%s\",\"src\":\"%s\",\"hazard\":%s,"
        "\"lat\":{\"g2g\":%.0f,\"up\":%.0f,\"total\":%.0f,\"p95\":%.0f,\"age\":%.0f,\"stale\":%s,"
        "\"g2g_p95\":%.0f,\"up_p95\":%.0f,\"cam\":%.0f,\"act\":%.0f,\"thr\":%.0f,\"rtt\":%.0f,"
        "\"trend\":%.0f,\"pred\":%.0f,\"ahead\":%.0f,\"used\":%.0f,\"ant\":\"%s\"},\"cov_n\":%u,"
        "\"d_free\":%.1f,\"d_cam\":%.1f,\"d_obs\":%.1f,\"d_fence\":%.1f,"
        "\"clamp\":%s,\"in_fence\":%s,\"op\":\"%s\",\"cmd_age\":%.0f,\"armed\":%s,"
        "\"mrm_reason\":\"%s\",\"seq\":%u,\"odo\":%.1f,\"a_brake\":%.2f,\"collisions\":%u}",
        (unsigned long long)s->t_ms, s->veh.x, s->veh.y, s->veh.hdg, s->veh.v, s->veh.a, s->veh.steer,
        s->env.v_max, s->env.v_cap, tether_mode_name((tether_mode_t)s->mode),
        tether_src_name((tether_src_t)s->veh.src), s->veh.hazard ? "true" : "false",
        s->lat.g2g_ms, s->lat.up_ms, total, s->lat.total_ms, age, s->lat.valid ? "false" : "true",
        s->lat.g2g_p95, s->lat.up_p95, P.t_camera_ms, P.t_actuation_ms, P.lat_mrm_ms, g_rtt,
        s->anticip.trend, s->anticip.pred > 0 ? s->anticip.pred : total, s->anticip.ahead,
        s->anticip.used > 0 ? s->anticip.used : total, tether_ant_name((tether_ant_t)s->anticip.ant), g_cov_n,
        s->env.d_free, s->env.d_cam, d_obs, d_fence,
        s->env.clamped ? "true" : "false", s->env.in_fence ? "true" : "false", s->op, cmd_age,
        s->armed ? "true" : "false", tether_mrm_reason_name((tether_mrm_reason_t)s->mrm_reason),
        s->tick, s->veh.odo, P.a_brake, s->collisions);
}

static void json_escape(const char *in, char *out, size_t len)
{
    size_t o = 0;
    for (; *in && o + 2 < len; in++) {
        if (*in == '"' || *in == '\\') out[o++] = '\\';
        out[o++] = (*in >= 32) ? *in : ' ';
    }
    out[o] = 0;
}

static void poll_events(int fd, uint32_t *since)
{
    if (g_rec < 0) g_rec = tipc_connect(TETHER_SVC_RECORDER);
    if (g_rec < 0) return;
    static bool primed;
    if (!primed) {   /* after a (re)start forward only new events, plus the last few for context */
        tmsg_get_events_t q = { { TMSG_GET_EVENTS, 0 }, 0xffffffffu };
        tether_events_reply_t r;
        if (tipc_send(g_rec, &q, sizeof(q), &r, sizeof(r)) != 0) { tipc_close(g_rec); g_rec = -1; return; }
        *since = r.last_seq > 5 ? r.last_seq - 5 : 0;
        primed = true;
    }
    for (int guard = 0; guard < 4; guard++) {
        tmsg_get_events_t q = { { TMSG_GET_EVENTS, 0 }, *since };
        tether_events_reply_t r;
        if (tipc_send(g_rec, &q, sizeof(q), &r, sizeof(r)) != 0) { tipc_close(g_rec); g_rec = -1; return; }
        if (r.last_seq < *since) *since = 0;     /* recorder restarted with a new log */
        for (uint32_t i = 0; i < r.n; i++) {
            char de[340];
            json_escape(r.ev[i].detail, de, sizeof(de));
            udp_sendf(fd, "EVT {\"seq\":%u,\"t\":%llu,\"type\":\"%s\",\"detail\":\"%s\",\"hash\":\"%s\"}",
                      r.ev[i].seq, (unsigned long long)r.ev[i].t_ms, r.ev[i].type, de, r.ev[i].hash);
            *since = r.ev[i].seq;
        }
        if (r.n < TETHER_EVT_BATCH) return;
    }
}

static void handle(int fd, char *line)
{
    tether_status_t st;
    if (!strncmp(line, "CMD ", 4)) {
        tmsg_opcmd_t m;
        memset(&m, 0, sizeof(m));
        m.hdr.type = TMSG_OPCMD;
        unsigned seq;
        if (sscanf(line + 4, "%u %lf %lf %lf %lf %15s", &seq, &m.cmd.throttle, &m.cmd.brake,
                   &m.cmd.steer, &m.op_delay_ms, m.station) != 6) return;
        m.seq = seq;
        env_call(&m, sizeof(m), &st);
        double up = m.op_delay_ms + (g_rtt >= 0 ? g_rtt / 2.0 : 0.0);
        if (g_lat < 0) g_lat = lat_open(1);
        if (g_lat >= 0 && lat_report(g_lat, 1, up) != 0) { lat_close(g_lat); g_lat = -1; }
    } else if (!strncmp(line, "PONG ", 5)) {
        unsigned seq; unsigned long long t;
        if (sscanf(line + 5, "%u %llu", &seq, &t) == 2) {
            double rtt = (double)(tether_now_ns() / 1000000ull - t);
            if (rtt >= 0 && rtt < 60000) g_rtt = g_rtt < 0 ? rtt : 0.7 * g_rtt + 0.3 * rtt;
        }
    } else if (!strncmp(line, "ARM ", 4)) {
        tmsg_station_t m;
        memset(&m, 0, sizeof(m));
        m.hdr.type = TMSG_ARM;
        if (sscanf(line + 4, "%15s", m.a) == 1) env_call(&m, sizeof(m), &st);
    } else if (!strncmp(line, "HANDOVER ", 9)) {
        tmsg_station_t m;
        memset(&m, 0, sizeof(m));
        m.hdr.type = TMSG_HANDOVER;
        if (sscanf(line + 9, "%15s %15s", m.a, m.b) == 2) env_call(&m, sizeof(m), &st);
    } else if (!strncmp(line, "INJECT ", 7)) {
        tmsg_inject_t m;
        memset(&m, 0, sizeof(m));
        m.hdr.type = TMSG_INJECT;
        if (sscanf(line + 7, "%15s %lf", m.key, &m.value) >= 1) env_call(&m, sizeof(m), &st);
    }
    (void)fd;
}

int main(int argc, char **argv)
{
    const char *host = "10.0.2.2";
    int port = 47000, uid = 0, opt;
    while ((opt = getopt(argc, argv, "s:p:U:")) != -1) {
        if (opt == 's') host = udp_station_arg(optarg);
        if (opt == 'p') port = atoi(optarg);
        if (opt == 'U') uid = atoi(optarg);
    }
    tlog_init("tether-link");
    signal(SIGPIPE, SIG_IGN);
    tether_world_default(&W);
    tether_profile_default(&P);
    rt_sporadic(32, 9, 3000, 10000, 8);
    rt_runmask(0x1);
    int fd = -1;
    while ((fd = udp_client(host, port)) < 0) sleep(1);
    if (rt_drop_privileges(uid) != 0) tlog("drop privileges to %d failed", uid);
    char d[96]; rt_describe(d, sizeof(d));
    tlog("station %s:%d (%s, uid %d)", host, port, d, (int)getuid());

    uint64_t t_tel = 0, t_ping = 0, t_hello = 0, t_map = 0, t_evt = 0, t_cov = 0;
    uint32_t ping_seq = 0, evt_since = 0;
    char buf[UDP_MAX + 1];
    for (;;) {
        struct pollfd pf = { fd, POLLIN, 0 };
        poll(&pf, 1, 10);
        for (int k = 0; k < 64; k++) {
            ssize_t n = recv(fd, buf, UDP_MAX, 0);
            if (n <= 0) break;
            buf[n] = 0;
            handle(fd, buf);
        }
        uint64_t now = tether_now_ns() / 1000000ull;
        if (now - t_hello >= 1000) {
            bool first = t_hello == 0;
            t_hello = now;
            udp_sendf(fd, "HELLO link 1");
            if (first) { send_map(fd); t_map = now; }
        }
        if (now - t_map >= 5000) { t_map = now; send_map(fd); }
        if (now - t_ping >= 100) { t_ping = now; udp_sendf(fd, "PING %u %llu", ++ping_seq, (unsigned long long)now); }
        if (now - t_tel >= 50) {
            t_tel = now;
            tmsg_hdr_t q = { TMSG_GET_STATUS, 0 };
            tether_status_t st;
            if (env_call(&q, sizeof(q), &st) == 0) send_tel(fd, &st);
            else if (degraded_status(&st) == 0) send_tel(fd, &st);
        }
        if (now - t_evt >= 100) { t_evt = now; poll_events(fd, &evt_since); }
        if (now - t_cov >= 2000) { t_cov = now; send_cov(fd); }
    }
}
