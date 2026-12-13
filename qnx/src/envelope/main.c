/*
 * tether-envelope: the hard real-time envelope controller.
 *
 * Every 10 ms (timer pulse, SCHED_FIFO 50, pinned to CPU 1 with a runmask):
 *   1. read measured latency from /dev/tether/latency (devctl)
 *   2. read the vehicle state
 *   3. compute v_max so that  v·t_lat + v²/(2·a_brake) <= d_free
 *      with d_free = min(camera range, obstacle in path, approved-area boundary) - margin
 *      and cap it at the regulatory 80 km/h
 *   4. clamp the operator command to the envelope and write the actuator command
 *   5. detect link loss / latency faults / video loss / geofence and request an MRM
 *   6. heartbeat the MRM executor (pulse); if this process dies, the MRM executor
 *      notices within 50 ms and stops the car on its own
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "tether.h"
#include "tipc.h"
#include "evq.h"
#include "latclient.h"
#include <errno.h>
#include <math.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define MAX_STATIONS 4
typedef struct { char id[16]; tether_opcmd_t cmd; uint32_t seq; uint64_t t_ns; double op_delay; } station_t;

static tether_profile_t P;
static tether_world_t W;
static station_t g_st[MAX_STATIONS];
static tether_status_t S;
static int g_veh = -1, g_mrm = -1, g_lat = -1;
static bool g_manual_mrm;
static tether_covmap_t g_cov;   /* learned connectivity map (vehicle memory) */

static station_t *station_get(const char *id, bool create)
{
    station_t *free_slot = NULL, *oldest = NULL;
    for (int i = 0; i < MAX_STATIONS; i++) {
        if (g_st[i].id[0] && !strcmp(g_st[i].id, id)) return &g_st[i];
        if (!g_st[i].id[0] && !free_slot) free_slot = &g_st[i];
        bool is_op = S.armed && g_st[i].id[0] && !strcmp(g_st[i].id, S.op);
        if (!is_op && (oldest == NULL || g_st[i].t_ns < oldest->t_ns)) oldest = &g_st[i];
    }
    if (!create) return NULL;
    station_t *s = free_slot ? free_slot : oldest;
    if (!s) return NULL;
    memset(s, 0, sizeof(*s));
    snprintf(s->id, sizeof(s->id), "%s", id);
    return s;
}

static double station_age_ms(const char *id, uint64_t now)
{
    station_t *s = station_get(id, false);
    if (!s || !s->t_ns) return 1e9;
    return (now - s->t_ns) / 1e6;
}

/* Perception cross-check and shadow mode inputs (docs/PROTOCOL.md 9) */
#define PERC_FRESH_NS   700000000ull
#define SHADOW_FRESH_NS 3000000000ull
static struct { double d; char label[16]; uint64_t t_ns; } g_perc;
static struct { double v, lat, lon; uint64_t t_ns; } g_gps;

static double lat_total_ms(void)
{
    return S.lat.total_ms + P.t_camera_ms + P.t_actuation_ms;
}

static bool reconnect(int *coid, const char *name)
{
    if (*coid >= 0) return true;
    *coid = tipc_connect(name);
    return *coid >= 0;
}

static void enter_mrm(tether_mrm_reason_t r)
{
    S.mode = MODE_MRM;
    S.mrm_reason = (uint8_t)r;
    if (S.cmd_age_ms < 1e6)
        evq_post("MRM_REQUEST", "%s | v=%.1f km/h v_max=%.1f km/h lat=%.0f ms cmd_age=%.0f ms",
                 tether_mrm_reason_name(r), S.veh.v * 3.6, S.env.v_max * 3.6, lat_total_ms(), S.cmd_age_ms);
    else
        evq_post("MRM_REQUEST", "%s | v=%.1f km/h v_max=%.1f km/h lat=%.0f ms, no operator",
                 tether_mrm_reason_name(r), S.veh.v * 3.6, S.env.v_max * 3.6, lat_total_ms());
}

static void tick(void)
{
    static uint64_t last_lat_retry, lat_high_since, clamp_since, last_interv_log, stopped_since;
    static bool interv_logged;
    static tether_latency_t last_good;
    uint64_t now = tether_now_ns();

    /* 1. latency */
    if (g_lat < 0 && now - last_lat_retry > 1000000000ull) {
        last_lat_retry = now;
        g_lat = lat_open(0);
    }
    if (g_lat >= 0 && lat_get(g_lat, &S.lat) == 0) {
        if (!isfinite(S.lat.total_ms) || S.lat.total_ms < 0.0) S.lat.valid = 0;
        if (S.lat.valid) last_good = S.lat;
    } else {
        if (g_lat >= 0) { lat_close(g_lat); g_lat = -1; }
        memset(&S.lat, 0, sizeof(S.lat));
        S.lat.g2g_age_ms = S.lat.up_age_ms = 1e9;
    }
    /* With a stale path, keep using the last good numbers for the envelope
     * (the fault logic below handles staleness). */
    double tl = S.lat.valid ? lat_total_ms()
                            : last_good.total_ms + P.t_camera_ms + P.t_actuation_ms;
    if (tl < P.t_camera_ms + P.t_actuation_ms) tl = P.t_camera_ms + P.t_actuation_ms;

    /* 2. vehicle state */
    if (!reconnect(&g_veh, TETHER_SVC_VEHICLE)) return;
    tmsg_hdr_t gs = { TMSG_GET_STATE, 0 };
    if (tipc_send(g_veh, &gs, sizeof(gs), &S.veh, sizeof(S.veh)) != 0) {
        tipc_close(g_veh); g_veh = -1; return;
    }

    /* 3. anticipation: learn the connectivity map where we are, then plan with
     * the worst of measured, trend-predicted and remembered-ahead delay. It
     * only ever makes the envelope tighter; the MRM threshold stays on the
     * measured value. */
    if (S.lat.valid) tether_cov_update(&g_cov, S.veh.x, S.veh.y, tl);
    tether_anticipate(tl, S.lat.valid ? S.lat.trend_ms_s : 0.0, &g_cov, &S.veh, &S.anticip);
    {
        static uint64_t last_ant_log;
        static uint8_t last_ant;
        if (S.anticip.ant == ANT_COVERAGE && last_ant != ANT_COVERAGE && S.armed &&
            now - last_ant_log > 5000000000ull) {
            evq_post("ANTICIPATION", "connectivity dead zone ahead: %.0f ms remembered (now %.0f ms), envelope pre-tightened to %.1f km/h",
                     S.anticip.ahead, tl,
                     tether_vmax_for(S.env.d_free, S.anticip.used / 1000.0, P.a_brake) * 3.6);
            last_ant_log = now;
        }
        last_ant = S.anticip.ant;
    }

    /* Safety outcome monitor: contact with an obstacle or leaving the approved
     * area must never happen. Both are recorded as evidence if they do. */
    {
        static int in_contact = -1;
        static bool was_in_fence = true;
        int c = tether_world_contact(&W, S.veh.x, S.veh.y, 1.0);
        if (c >= 0 && in_contact < 0) {
            S.collisions++;
            evq_post("COLLISION", "contact with %s at %.1f km/h (x %.1f y %.1f)", W.obs[c].label,
                     S.veh.v * 3.6, S.veh.x, S.veh.y);
        }
        in_contact = c;
        bool inside = tether_point_in_poly(W.fence, W.n_fence, S.veh.x, S.veh.y);
        if (!inside && was_in_fence) {
            S.collisions++;
            evq_post("GEOFENCE_BREACH", "left the approved area at %.1f km/h (x %.1f y %.1f)",
                     S.veh.v * 3.6, S.veh.x, S.veh.y);
        }
        was_in_fence = inside;
    }

    /* 4. envelope */
    tether_envelope_compute(&P, &W, &S.veh, S.anticip.used / 1000.0, &S.env);
    /* Measured glass-to-glass + command latency (no anticipation), Annex 1 2.1.2/2.2.2 */
    S.lat_sum_ms = tl;
    S.v_adapt = tether_regulatory_vmax(P.v_cap, tl);
    if (S.v_adapt < S.env.v_max) S.env.v_max = S.v_adapt;

    /* 4a. perception cross-check: a fresh detection bounds the free distance.
     * It can only tighten; when it is stale or absent nothing changes. */
    {
        static uint64_t last_log;
        bool fresh = g_perc.t_ns && now - g_perc.t_ns < PERC_FRESH_NS;
        bool tight = fresh && tether_envelope_perception(&P, &S.env, g_perc.d);
        if (tight && !S.perc_tight && now - last_log > 3000000000ull) {
            evq_post("PERCEPTION_TIGHTEN", "camera sees %s at %.1f m: free distance %.1f m, v_max %.1f km/h",
                     g_perc.label, g_perc.d, S.env.d_free, S.env.v_max * 3.6);
            last_log = now;
        }
        S.perc_on = fresh; S.perc_tight = tight;
        S.perc_d = fresh ? g_perc.d : -1.0;
        snprintf(S.perc_label, sizeof(S.perc_label), "%s", fresh ? g_perc.label : "");
    }

    /* 4b. shadow mode: a real car, driven by a human, reports its GPS speed.
     * Tether computes what it would permit and logs what it would have done.
     * Nothing here reaches an actuator. */
    {
        static uint64_t last_evt;
        bool on = g_gps.t_ns && now - g_gps.t_ns < SHADOW_FRESH_NS;
        if (on && !S.shadow_on) evq_post("SHADOW_START", "real-car shadow mode: GPS fixes arriving, no actuation");
        if (!on && S.shadow_on) evq_post("SHADOW_END", "no GPS fix for 3 s (would-limit %u, would-stop %u)", S.shadow_limit_n, S.shadow_stop_n);
        S.shadow_on = on;
        if (on) {
            bool pf = g_perc.t_ns && now - g_perc.t_ns < PERC_FRESH_NS;
            double vm = 0.0;
            int st = tether_shadow_eval(&P, g_gps.v, pf ? g_perc.d : -1.0, tl, S.lat.valid, &vm);
            const char *why = st == SHADOW_STOP ? (!S.lat.valid ? "latency unknown" : "latency above threshold")
                            : st == SHADOW_LIMIT ? "speed above envelope" : "";
            if (st != S.shadow_state && st != SHADOW_OK && now - last_evt > 2000000000ull) {
                if (st == SHADOW_LIMIT) {
                    S.shadow_limit_n++;
                    evq_post("SHADOW_WOULD_LIMIT", "real car at %.0f km/h, Tether permits %.0f km/h (lat %.0f ms)",
                             g_gps.v * 3.6, vm * 3.6, tl);
                } else {
                    S.shadow_stop_n++;
                    evq_post("SHADOW_WOULD_STOP", "%s at %.0f km/h: controlled stop would take %.0f m",
                             why, g_gps.v * 3.6, g_gps.v * g_gps.v / (2.0 * P.a_mrm));
                }
                last_evt = now;
            }
            S.shadow_state = (uint8_t)st;
            S.shadow_v = g_gps.v; S.shadow_vmax = vm; S.shadow_lat = g_gps.lat; S.shadow_lon = g_gps.lon;
            snprintf(S.shadow_reason, sizeof(S.shadow_reason), "%s", why);
        } else { S.shadow_state = SHADOW_OK; S.shadow_reason[0] = 0; }
    }

    /* 4/5. faults and mode logic */
    S.cmd_age_ms = S.armed ? station_age_ms(S.op, now) : 1e9;
    tether_mrm_reason_t fault = MRM_NONE;
    if (S.armed) {
        bool lat_high = S.lat.valid && lat_total_ms() > P.lat_mrm_ms;
        if (lat_high) { if (!lat_high_since) lat_high_since = now; }
        else lat_high_since = 0;

        if (g_manual_mrm)                                  fault = MRM_MANUAL;
        else if (S.cmd_age_ms > P.cmd_stale_ms)            fault = MRM_LINK_LOSS;
        else if (S.lat.g2g_age_ms > P.lat_stale_ms)        fault = MRM_VIDEO_LOSS;
        else if (S.lat.up_age_ms > P.lat_stale_ms)         fault = MRM_LATENCY_STALE;
        else if (S.lat.vloop_age_ms > P.lat_stale_ms)      fault = MRM_VIDEO_LOSS;     /* no real frames */
        else if (!S.lat.valid)                             fault = MRM_LATENCY_STALE;  /* car-measured loop/rtt missing */
        else if (lat_high_since && now - lat_high_since >= 100000000ull) fault = MRM_LATENCY_HIGH;
        else if (!S.env.in_fence)                          fault = MRM_GEOFENCE;
    }
    g_manual_mrm = false;

    tether_actuate_t act;
    bool send = false;
    switch ((tether_mode_t)S.mode) {
    case MODE_DISARMED:
        /* Fresh start (e.g. SLM restarted us after a crash) with the car still
         * moving: nobody is in control, hand over to the deterministic MRM. */
        if (S.veh.v > 0.1) { enter_mrm(MRM_ENVELOPE_RESTART); break; }
        act.accel = -2.0; act.steer = 0; act.hazard = false; act.src = SRC_ENVELOPE;
        S.env.clamped = false;
        send = true;
        break;
    case MODE_NORMAL:
    case MODE_LIMITED:
        if (fault != MRM_NONE) { enter_mrm(fault); break; }
        {
            station_t *st = station_get(S.op, false);
            tether_opcmd_t op = st ? st->cmd : (tether_opcmd_t){ 0, 1, 0 };
            tether_envelope_clamp(&P, &S.veh, &op, &S.env, &act);
            send = true;
            S.mode = S.env.v_max < P.v_cap - 0.05 ? MODE_LIMITED : MODE_NORMAL;
        }
        if (S.env.clamped) {
            if (!clamp_since) clamp_since = now;
            if (!interv_logged && now - clamp_since > 200000000ull && now - last_interv_log > 2000000000ull) {
                evq_post("ENVELOPE_INTERVENTION",
                         "operator demand limited: v=%.1f km/h v_max=%.1f km/h | lat %.0f ms | free %.0f m (cam %.0f obs %.0f fence %.0f)",
                         S.veh.v * 3.6, S.env.v_max * 3.6, tl, S.env.d_free, S.env.d_cam,
                         S.env.d_obs, S.env.d_fence);
                interv_logged = true;
                last_interv_log = now;
            }
        } else {
            if (interv_logged)
                evq_post("ENVELOPE_RELEASE", "operator back within envelope after %.1f s",
                         (now - clamp_since) / 1e9);
            interv_logged = false;
            clamp_since = 0;
        }
        break;
    case MODE_MRM:
        /* The MRM executor commands the vehicle. We only watch for standstill. */
        if (S.veh.v < 0.05) {
            if (!stopped_since) stopped_since = now;
            if (now - stopped_since > 500000000ull) {
                S.mode = MODE_SAFE_STOP;
                S.armed = 0;
                stopped_since = 0;
            }
        } else stopped_since = 0;
        break;
    case MODE_SAFE_STOP:
        break;
    }

    if (send) {
        tmsg_actuate_t m = { { TMSG_ACTUATE, 0 }, act };
        tether_vstate_t r;
        if (tipc_send(g_veh, &m, sizeof(m), &r, sizeof(r)) != 0) {
            if (errno == EPERM) tlog("vehicle refused actuation (EPERM): check uid/secpol");
            else { tipc_close(g_veh); g_veh = -1; }
        }
    }

    /* 6. heartbeat to the MRM executor */
    if (reconnect(&g_mrm, TETHER_SVC_MRM)) {
        if (tipc_pulse(g_mrm, TPULSE_ENV_HB, TETHER_HB_VALUE(S.mode, S.mrm_reason, S.armed)) != 0) {
            tipc_close(g_mrm); g_mrm = -1;
        }
    }
}

static void handle_arm(const char *id)
{
    uint64_t now = tether_now_ns();
    char why[96] = "";
    if (S.armed && !strcmp(S.op, id))  return;   /* already in control */
    if (S.armed)                       snprintf(why, sizeof(why), "%s is in control (use handover)", S.op);
    else if (S.veh.v > 0.1)            snprintf(why, sizeof(why), "vehicle moving (%.1f km/h)", S.veh.v * 3.6);
    else if (!S.lat.valid)             snprintf(why, sizeof(why), "latency unknown (video or uplink not measured)");
    else if (lat_total_ms() > P.lat_mrm_ms) snprintf(why, sizeof(why), "latency %.0f ms above %.0f ms", lat_total_ms(), P.lat_mrm_ms);
    else if (station_age_ms(id, now) > P.cmd_stale_ms) snprintf(why, sizeof(why), "no live command stream from %s", id);
    else if (!S.env.in_fence)          snprintf(why, sizeof(why), "outside approved area");
    if (why[0]) {
        static uint64_t last_rej;
        static unsigned suppressed;
        if (now - last_rej >= 1000000000ull) {
            if (suppressed) evq_post("ARM_REJECTED", "%s: %s (+%u more in the last second)", id, why, suppressed);
            else evq_post("ARM_REJECTED", "%s: %s", id, why);
            last_rej = now; suppressed = 0;
        } else suppressed++;
        return;
    }

    S.armed = 1;
    snprintf(S.op, sizeof(S.op), "%s", id);
    S.mode = MODE_NORMAL;
    S.mrm_reason = MRM_NONE;
    evq_post("OPERATOR_ARM", "%s took control | lat %.0f ms | v_max %.1f km/h", id, lat_total_ms(), S.env.v_max * 3.6);
}

static void handle_handover(const char *from, const char *to)
{
    uint64_t now = tether_now_ns();
    if (!S.armed || strcmp(S.op, from)) { evq_post("HANDOVER_REJECTED", "%s -> %s: %s not in control", from, to, from); return; }
    if (station_age_ms(to, now) > P.cmd_stale_ms) { evq_post("HANDOVER_REJECTED", "%s -> %s: no live command stream from %s", from, to, to); return; }
    if (!S.lat.valid) { evq_post("HANDOVER_REJECTED", "%s -> %s: latency unknown", from, to); return; }
    snprintf(S.op, sizeof(S.op), "%s", to);
    evq_post("HANDOVER", "%s -> %s at %.1f km/h | lat %.0f ms", from, to, S.veh.v * 3.6, lat_total_ms());
}

static void handle_inject(const char *key, double val)
{
    static tether_profile_t D;     /* defaults: the loosest values ever allowed */
    static bool d_init;
    if (!d_init) { tether_profile_default(&D); d_init = true; }
    if (!isfinite(val)) return;
    if (!strcmp(key, "cam_range")) {
        if (val >= 5 && val <= D.cam_range) { P.cam_range = val; evq_post("CONFIG", "camera range %.0f m", val); }
        else evq_post("CONFIG_REJECTED", "camera range %.0f m: only %.0f..%.0f m (may tighten, never loosen)", val, 5.0, D.cam_range);
    } else if (!strcmp(key, "lat_mrm")) {
        if (val >= 100 && val <= D.lat_mrm_ms) { P.lat_mrm_ms = val; evq_post("CONFIG", "MRM latency threshold %.0f ms", val); }
        else evq_post("CONFIG_REJECTED", "MRM threshold %.0f ms: only 100..%.0f ms (may tighten, never loosen)", val, D.lat_mrm_ms);
    }
    else if (!strcmp(key, "mrm")) { if (S.armed) g_manual_mrm = true; }
    else if (!strcmp(key, "reset") || !strcmp(key, "disarm")) {
        if (S.veh.v < 0.1 && S.mode != MODE_MRM) {
            if (!strcmp(key, "reset") && g_veh >= 0) {
                tmsg_hdr_t h = { TMSG_VEH_RESET, 0 };
                tipc_send(g_veh, &h, sizeof(h), &S.veh, sizeof(S.veh));
            }
            S.armed = 0; S.op[0] = 0; S.mode = MODE_DISARMED; S.mrm_reason = MRM_NONE;
            evq_post(!strcmp(key, "reset") ? "VEHICLE_RESET" : "OPERATOR_DISARM", "vehicle at standstill, disarmed");
        }
    }
}

int main(int argc, char **argv)
{
    int uid = 0, opt, prio = 50;
    unsigned mask = 0x2;
    while ((opt = getopt(argc, argv, "U:p:m:")) != -1) {
        if (opt == 'U') uid = atoi(optarg);
        if (opt == 'p') prio = atoi(optarg);
        if (opt == 'm') mask = (unsigned)strtoul(optarg, NULL, 0);
    }
    tlog_init("tether-envelope");
    signal(SIGPIPE, SIG_IGN);
    tether_profile_default(&P);
    tether_world_default(&W);
    memset(&S, 0, sizeof(S));
    S.mode = MODE_DISARMED;

    rt_fifo(prio);
    if (rt_runmask(mask) != 0) tlog("runmask 0x%x failed: %s", mask, strerror(errno));
    rt_lock_memory();
    tipc_srv_t *srv = tipc_server(TETHER_SVC_ENVELOPE);
    if (!srv) return 1;
    if (rt_drop_privileges(uid) != 0) tlog("drop privileges to %d failed", uid);
    evq_start(18);
    if (tipc_timer(srv, 10000000ull, TPULSE_TICK, prio) != 0) { tlog("timer: %s", strerror(errno)); return 1; }
    char d[96]; rt_describe(d, sizeof(d));
    tlog("envelope controller at 100 Hz (%s, uid %d); cap %.0f km/h, a_brake %.1f, MRM above %.0f ms",
         d, (int)getuid(), P.v_cap * 3.6, P.a_brake, P.lat_mrm_ms);
    evq_post("ENVELOPE_START", "envelope controller online (%s)", d);

    union {
        tmsg_hdr_t hdr; tmsg_opcmd_t op; tmsg_station_t st; tmsg_inject_t inj; tmsg_perc_t perc; tmsg_shadow_t sh; uint8_t raw[512];
    } m;
    tipc_info_t info;
    uint64_t last_tick = 0;
    for (;;) {
        int n = tipc_recv(srv, &m, sizeof(m), &info);
        if (n < 0) { tlog("recv: %s", strerror(errno)); return 1; }
        if (info.is_pulse) {
            if (info.code == TPULSE_TICK) {
                uint64_t now = tether_now_ns();
                if (last_tick && now - last_tick > 15000000ull) S.overruns++;
                last_tick = now;
                S.tick++;
                tick();
            }
            continue;
        }
        if (n < (int)sizeof(tmsg_hdr_t)) { tipc_error(srv, info.rcvid, EINVAL); continue; }
        size_t need = m.hdr.type == TMSG_OPCMD ? sizeof(tmsg_opcmd_t)
                    : (m.hdr.type == TMSG_ARM || m.hdr.type == TMSG_HANDOVER) ? sizeof(tmsg_station_t)
                    : m.hdr.type == TMSG_INJECT ? sizeof(tmsg_inject_t)
                    : m.hdr.type == TMSG_PERC ? sizeof(tmsg_perc_t)
                    : m.hdr.type == TMSG_SHADOW ? sizeof(tmsg_shadow_t) : sizeof(tmsg_hdr_t);
        if ((size_t)n < need) { tipc_error(srv, info.rcvid, EINVAL); continue; }
        switch (m.hdr.type) {
        case TMSG_OPCMD: {
            m.op.station[sizeof(m.op.station) - 1] = 0;
            if (!isfinite(m.op.cmd.throttle) || !isfinite(m.op.cmd.brake) || !isfinite(m.op.cmd.steer) ||
                !isfinite(m.op.op_delay_ms)) break;      /* invalid: the stream goes stale -> link loss */
            station_t *st = station_get(m.op.station, true);
            if (!st) break;
            if (m.op.seq > st->seq || m.op.seq + 1000 < st->seq || !st->t_ns) {  /* drop reordered */
                st->cmd = m.op.cmd; st->seq = m.op.seq; st->op_delay = m.op.op_delay_ms;
                st->t_ns = tether_now_ns();
            }
            break;
        }
        case TMSG_ARM:      m.st.a[15] = 0; handle_arm(m.st.a); break;
        case TMSG_HANDOVER: m.st.a[15] = m.st.b[15] = 0; handle_handover(m.st.a, m.st.b); break;
        case TMSG_INJECT:   m.inj.key[15] = 0; handle_inject(m.inj.key, m.inj.value); break;
        case TMSG_PERC:
            m.perc.label[15] = 0;
            if (isfinite(m.perc.d_m) && m.perc.d_m <= 200.0) {
                g_perc.d = m.perc.d_m < 0.0 ? -1.0 : (m.perc.d_m < 0.5 ? 0.5 : m.perc.d_m);
                snprintf(g_perc.label, sizeof(g_perc.label), "%s", m.perc.label);
                g_perc.t_ns = tether_now_ns();
            }
            break;
        case TMSG_SHADOW:
            if (isfinite(m.sh.v) && m.sh.v >= 0.0 && m.sh.v < 120.0 && isfinite(m.sh.lat) && isfinite(m.sh.lon) &&
                fabs(m.sh.lat) <= 90.0 && fabs(m.sh.lon) <= 180.0) {
                g_gps.v = m.sh.v; g_gps.lat = m.sh.lat; g_gps.lon = m.sh.lon;
                g_gps.t_ns = tether_now_ns();
            }
            break;
        case TMSG_GET_STATUS: break;
        case TMSG_GET_COV: tipc_reply(srv, info.rcvid, &g_cov, sizeof(g_cov)); continue;
        default: tipc_error(srv, info.rcvid, ENOSYS); continue;
        }
        S.t_ms = tether_wall_ms();
        tipc_reply(srv, info.rcvid, &S, sizeof(S));
    }
}
