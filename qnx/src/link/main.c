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
#include <ctype.h>

static int g_env = -1, g_rec = -1, g_lat = -1;
static tls_chan_t *g_tc;              /* TLS 1.3 mutual-cert channel to the station */
static double g_rtt = -1;
static uint64_t g_rtt_at;            /* ms (monotonic) of the last PONG */
static unsigned g_bad_input;         /* authenticated but invalid fields */

/* Station ids: [A-Za-z0-9_-]{1,15}. Anything else is rejected (they end up in
 * JSON telemetry and in the recorder). */
static bool valid_id(const char *s)
{
    size_t n = strlen(s);
    if (n < 1 || n > 15) return false;
    for (; *s; s++) if (!isalnum((unsigned char)*s) && *s != '_' && *s != '-') return false;
    return true;
}

#define FIN(x) (isfinite(x) ? (x) : 0.0)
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
    if (o > 0 && o < (int)sizeof(buf) - 64) tls_chan_sendf(g_tc, "%s", buf);
}

static void send_map(int fd)
{
    char buf[UDP_MAX - 8];
    if (tether_world_to_json(&W, buf, sizeof(buf)) > 0) tls_chan_sendf(g_tc, "MAP %s", buf);
}

static void json_escape(const char *in, char *out, size_t len);
static void send_tel(int fd, const tether_status_t *s)
{
    char op_esc[40];
    json_escape(s->op, op_esc, sizeof(op_esc));
    double total = s->lat.total_ms + P.t_camera_ms + P.t_actuation_ms;
    double age = s->lat.g2g_age_ms > s->lat.up_age_ms ? s->lat.g2g_age_ms : s->lat.up_age_ms;
    if (age > 99999) age = 99999;
    double cmd_age = s->cmd_age_ms > 99999 ? 99999 : s->cmd_age_ms;
    double d_fence = s->env.d_fence > 9999 ? 9999 : s->env.d_fence;
    double d_obs = s->env.d_obs > 9999 ? 9999 : s->env.d_obs;
    tls_chan_sendf(g_tc,
        "TEL {\"t\":%llu,\"x\":%.2f,\"y\":%.2f,\"hdg\":%.4f,\"v\":%.3f,\"a\":%.2f,\"steer\":%.3f,"
        "\"v_max\":%.3f,\"v_cap\":%.3f,\"mode\":\"%s\",\"src\":\"%s\",\"hazard\":%s,"
        "\"lat\":{\"g2g\":%.0f,\"up\":%.0f,\"total\":%.0f,\"p95\":%.0f,\"age\":%.0f,\"stale\":%s,"
        "\"g2g_p95\":%.0f,\"up_p95\":%.0f,\"cam\":%.0f,\"act\":%.0f,\"thr\":%.0f,\"rtt\":%.0f,"
        "\"trend\":%.0f,\"pred\":%.0f,\"ahead\":%.0f,\"used\":%.0f,\"ant\":\"%s\",\"loop\":%.0f,\"vloop\":%.0f,\"floor\":\"%s\"},\"cov_n\":%u,"
        "\"d_free\":%.1f,\"d_cam\":%.1f,\"d_obs\":%.1f,\"d_fence\":%.1f,"
        "\"clamp\":%s,\"in_fence\":%s,\"op\":\"%s\",\"cmd_age\":%.0f,\"armed\":%s,"
        "\"mrm_reason\":\"%s\",\"seq\":%u,\"odo\":%.1f,\"a_brake\":%.2f,\"collisions\":%u,"
        "\"tv\":%llu,\"lat_sum\":%.0f,\"lat_alert\":%s,\"v_adapt\":%.3f,\"tls_rej\":%u,\"tls\":\"%s\",\"bad_in\":%u,"
        "\"perc\":{\"on\":%s,\"d\":%.1f,\"label\":\"%s\",\"tight\":%s},"
        "\"shadow\":{\"on\":%s,\"v\":%.2f,\"v_max\":%.2f,\"state\":\"%s\",\"limit_n\":%u,\"stop_n\":%u,"
        "\"lat\":%.6f,\"lon\":%.6f,\"reason\":\"%s\"}}",
        (unsigned long long)s->t_ms, FIN(s->veh.x), FIN(s->veh.y), FIN(s->veh.hdg), FIN(s->veh.v), FIN(s->veh.a),
        FIN(s->veh.steer), FIN(s->env.v_max), FIN(s->env.v_cap), tether_mode_name((tether_mode_t)s->mode),
        tether_src_name((tether_src_t)s->veh.src), s->veh.hazard ? "true" : "false",
        FIN(s->lat.g2g_ms), FIN(s->lat.up_ms), FIN(total), FIN(s->lat.total_ms), FIN(age),
        s->lat.valid ? "false" : "true",
        FIN(s->lat.g2g_p95), FIN(s->lat.up_p95), P.t_camera_ms, P.t_actuation_ms, P.lat_mrm_ms, FIN(g_rtt),
        FIN(s->anticip.trend), s->anticip.pred > 0 ? FIN(s->anticip.pred) : FIN(total), FIN(s->anticip.ahead),
        s->anticip.used > 0 ? FIN(s->anticip.used) : FIN(total), tether_ant_name((tether_ant_t)s->anticip.ant),
        FIN(s->lat.loop_ms), FIN(s->lat.vloop_ms),
        s->lat.floor == 1 ? "loop" : s->lat.floor == 2 ? "rtt" : s->lat.floor == 3 ? "vloop" : "", g_cov_n,
        FIN(s->env.d_free), FIN(s->env.d_cam), FIN(d_obs), FIN(d_fence),
        s->env.clamped ? "true" : "false", s->env.in_fence ? "true" : "false", op_esc, cmd_age,
        s->armed ? "true" : "false", tether_mrm_reason_name((tether_mrm_reason_t)s->mrm_reason),
        s->tick, FIN(s->veh.odo), P.a_brake, s->collisions,
        (unsigned long long)(tether_now_ns() / 1000000ull), FIN(s->lat_sum_ms), s->lat_sum_ms > 200.0 ? "true" : "false",
        FIN(s->v_adapt), tls_chan_failures(g_tc), tls_chan_info(g_tc), g_bad_input,
        s->perc_on ? "true" : "false", FIN(s->perc_d), s->perc_label, s->perc_tight ? "true" : "false",
        s->shadow_on ? "true" : "false", FIN(s->shadow_v), FIN(s->shadow_vmax),
        s->shadow_state == SHADOW_STOP ? "STOP" : s->shadow_state == SHADOW_LIMIT ? "LIMIT" : "OK",
        s->shadow_limit_n, s->shadow_stop_n, FIN(s->shadow_lat), FIN(s->shadow_lon), s->shadow_reason);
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
            tls_chan_sendf(g_tc, "EVT {\"seq\":%u,\"t\":%llu,\"type\":\"%s\",\"detail\":\"%s\",\"hash\":\"%s\"}",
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
        unsigned long long echo = 0;
        char id[64] = "";
        int got = sscanf(line + 4, "%u %lf %lf %lf %lf %63s %llu", &seq, &m.cmd.throttle, &m.cmd.brake,
                         &m.cmd.steer, &m.op_delay_ms, id, &echo);
        /* round-2 audit H3: an id longer than 15 characters is rejected, never
         * truncated (truncation let a different station id act as controller) */
        if (got >= 6 && valid_id(id)) snprintf(m.station, sizeof(m.station), "%s", id);
        else m.station[0] = 0;
        /* Every field must be finite and in range (audit: "nan" passed %lf and
         * disabled the limiter). A bad command is dropped, never forwarded. */
        if (got < 6 || !valid_id(m.station) ||
            !isfinite(m.cmd.throttle) || m.cmd.throttle < 0.0 || m.cmd.throttle > 1.0 ||
            !isfinite(m.cmd.brake) || m.cmd.brake < 0.0 || m.cmd.brake > 1.0 ||
            !isfinite(m.cmd.steer) || m.cmd.steer < -1.0 || m.cmd.steer > 1.0 ||
            !isfinite(m.op_delay_ms) || m.op_delay_ms < 0.0 || m.op_delay_ms > 60000.0) {
            g_bad_input++;
            return;
        }
        m.seq = seq;
        if (env_call(&m, sizeof(m), &st) != 0) return;
        /* round-2 audit M1: a non-controlling station must not dilute the
         * controller's latency windows */
        if (st.armed && strcmp(st.op, m.station) != 0) return;
        if (g_lat < 0) g_lat = lat_open(1);
        /* uplink = what the station measured + half the round trip the CAR measured */
        double up = m.op_delay_ms + (g_rtt >= 0 ? g_rtt / 2.0 : 0.0);
        if (g_lat >= 0 && lat_report(g_lat, 1, up) != 0) { lat_close(g_lat); g_lat = -1; }
        /* car-side operator loop: our own timestamp, echoed back by the operator page */
        if (got == 7 && echo > 0) {
            unsigned long long now = tether_now_ns() / 1000000ull;
            if (echo <= now && now - echo <= 10000ull && g_lat >= 0)
                lat_report(g_lat, 2, (double)(now - echo));
        }
    } else if (!strncmp(line, "PONG ", 5)) {
        unsigned seq; unsigned long long t;
        if (sscanf(line + 5, "%u %llu", &seq, &t) == 2) {
            uint64_t now = tether_now_ns() / 1000000ull;
            double rtt = (double)(now - t);
            if (t <= now && rtt < 60000) {
                g_rtt = g_rtt < 0 ? rtt : 0.7 * g_rtt + 0.3 * rtt;
                g_rtt_at = now;
                if (g_lat < 0) g_lat = lat_open(1);
                if (g_lat >= 0) lat_report(g_lat, 3, rtt);
            }
        }
    } else if (!strncmp(line, "ARM ", 4)) {
        tmsg_station_t m;
        memset(&m, 0, sizeof(m));
        m.hdr.type = TMSG_ARM;
        char a[64] = "";
        if (sscanf(line + 4, "%63s", a) == 1 && valid_id(a)) { snprintf(m.a, sizeof(m.a), "%s", a); env_call(&m, sizeof(m), &st); }
        else g_bad_input++;
    } else if (!strncmp(line, "HANDOVER ", 9)) {
        tmsg_station_t m;
        memset(&m, 0, sizeof(m));
        m.hdr.type = TMSG_HANDOVER;
        char a[64] = "", b[64] = "";
        if (sscanf(line + 9, "%63s %63s", a, b) == 2 && valid_id(a) && valid_id(b)) {
            snprintf(m.a, sizeof(m.a), "%s", a); snprintf(m.b, sizeof(m.b), "%s", b);
            env_call(&m, sizeof(m), &st);
        } else g_bad_input++;
    } else if (!strncmp(line, "PERC ", 5)) {
        /* 9.1 perception cross-check from the car's camera: PERC <d_m|-1> <label> <conf> */
        tmsg_perc_t m; tether_status_t st;
        memset(&m, 0, sizeof(m));
        m.hdr.type = TMSG_PERC;
        char lab[64] = ""; int conf = 0, ok = 1;
        if (sscanf(line + 5, "%lf %63s %d", &m.d_m, lab, &conf) != 3 || !isfinite(m.d_m) || m.d_m > 200.0 ||
            conf < 0 || conf > 100 || !lab[0] || strlen(lab) > 15) ok = 0;
        for (const char *c = lab; ok && *c; c++) if (!((*c >= 'a' && *c <= 'z') || *c == '_')) ok = 0;
        if (ok) { m.conf = conf; snprintf(m.label, sizeof(m.label), "%s", lab); env_call(&m, sizeof(m), &st); }
        else g_bad_input++;
    } else if (!strncmp(line, "GPS ", 4)) {
        /* 9.2 shadow mode, a real car's GPS fix: GPS <speed_mps> <lat> <lon> <acc_m> <hdg_deg|-1> */
        tmsg_shadow_t m; tether_status_t st;
        memset(&m, 0, sizeof(m));
        m.hdr.type = TMSG_SHADOW;
        if (sscanf(line + 4, "%lf %lf %lf %lf %lf", &m.v, &m.lat, &m.lon, &m.acc_m, &m.hdg_deg) == 5 &&
            isfinite(m.v) && m.v >= 0.0 && m.v < 120.0 && isfinite(m.lat) && fabs(m.lat) <= 90.0 &&
            isfinite(m.lon) && fabs(m.lon) <= 180.0 && isfinite(m.acc_m) && isfinite(m.hdg_deg))
            env_call(&m, sizeof(m), &st);
        else g_bad_input++;
    } else if (!strncmp(line, "INJECT ", 7)) {
        tmsg_inject_t m;
        memset(&m, 0, sizeof(m));
        m.hdr.type = TMSG_INJECT;
        int k = sscanf(line + 7, "%15s %lf", m.key, &m.value);
        if (k == 1) m.value = 1.0;
        if (k >= 1 && valid_id(m.key) && isfinite(m.value)) env_call(&m, sizeof(m), &st);
        else g_bad_input++;
    }
    (void)fd;
}

int main(int argc, char **argv)
{
    const char *host = "10.0.2.2";
    int port = 47000, uid = 0, opt;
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
    tlog_init("tether-link");
    signal(SIGPIPE, SIG_IGN);
    tether_world_default(&W);
    tether_profile_default(&P);
    rt_sporadic(32, 9, 3000, 10000, 8);
    rt_runmask(0x1);
    /* Fail closed: without certificates there is no link at all. */
    g_tc = tls_chan_new(host, port, ca, cert, key, sname);
    if (!g_tc) {
        tlog("FATAL: cannot load the TLS identity (%s, %s, %s); refusing to run an unauthenticated link", ca, cert, key);
        sleep(5);
        return 1;
    }
    if (crl && tls_chan_set_crl(g_tc, crl) != 0) {   /* a CRL was asked for but cannot be used: fail closed */
        tlog("FATAL: cannot load the revocation list %s; refusing to run without the revocation check that was asked for", crl);
        sleep(5);
        return 1;
    }
    tls_chan_set_rx_timeout(g_tc, 3000);   /* PONGs arrive every 100 ms: 3 s of silence = dead path */
    int fd = 0;   /* unused: kept for the helpers' signatures */
    if (rt_drop_privileges(uid) != 0) tlog("drop privileges to %d failed", uid);
    char d[96]; rt_describe(d, sizeof(d));
    tlog("station %s:%d over TLS 1.3, mutual certificates, expecting %s (%s, uid %d)", host, port, sname, d, (int)getuid());

    uint64_t t_tel = 0, t_ping = 0, t_hello = 0, t_map = 0, t_evt = 0, t_cov = 0;
    uint32_t ping_seq = 0, evt_since = 0;
    char buf[UDP_MAX + 1];
    for (;;) {
        bool was_up = tls_chan_connected(g_tc);
        tls_chan_service(g_tc, 10);
        if (!was_up && tls_chan_connected(g_tc)) { t_hello = 0; }   /* new session: HELLO + MAP at once */
        for (int k = 0; k < 256 && tls_chan_readline(g_tc, buf, sizeof(buf)) > 0; k++)
            if (buf[0]) handle(fd, buf);
        uint64_t now = tether_now_ns() / 1000000ull;
        if (g_rtt >= 0 && now - g_rtt_at > 2000) g_rtt = -1;   /* stale round trip */
        if (now - t_hello >= 1000) {
            bool first = t_hello == 0;
            t_hello = now;
            tls_chan_sendf(g_tc, "HELLO link 1");
            if (first) { send_map(fd); t_map = now; }
        }
        if (now - t_map >= 5000) { t_map = now; send_map(fd); }
        if (now - t_ping >= 100) { t_ping = now; tls_chan_sendf(g_tc, "PING %u %llu", ++ping_seq, (unsigned long long)now); }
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
