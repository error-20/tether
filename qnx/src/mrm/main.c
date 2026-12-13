/*
 * tether-mrm: minimal risk maneuver executor.
 *
 * Runs above the envelope (SCHED_FIFO 55, CPU 1). It has no network code at all.
 * It starts an MRM when
 *   - the envelope requests one (heartbeat pulse carries mode MRM + reason), or
 *   - the envelope's heartbeat is missing for 50 ms (envelope crashed, hung or killed).
 * The MRM is deterministic: constant controlled deceleration to standstill,
 * stop in lane (follow the road while that path is free, otherwise hold the
 * arc the car is on), hazard lights on, then hold the brake until
 * an operator re-arms through the envelope.
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "tether.h"
#include "tipc.h"
#include "evq.h"
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv)
{
    int uid = 0, opt, prio = 55;
    unsigned mask = 0x2;
    double hb_timeout = -1;
    while ((opt = getopt(argc, argv, "U:p:m:t:")) != -1) {
        if (opt == 't') hb_timeout = atof(optarg);
        if (opt == 'U') uid = atoi(optarg);
        if (opt == 'p') prio = atoi(optarg);
        if (opt == 'm') mask = (unsigned)strtoul(optarg, NULL, 0);
    }
    tlog_init("tether-mrm");
    signal(SIGPIPE, SIG_IGN);
    tether_profile_t P;
    tether_profile_default(&P);
    static tether_world_t W;                 /* road, approved area, obstacles: for the stop-in-lane path */
    tether_world_default(&W);
    if (hb_timeout > 0) P.env_hb_timeout_ms = hb_timeout;

    rt_fifo(prio);
    if (rt_runmask(mask) != 0) tlog("runmask 0x%x failed: %s", mask, strerror(errno));
    rt_lock_memory();
    tipc_srv_t *srv = tipc_server(TETHER_SVC_MRM);
    if (!srv) return 1;
    if (rt_drop_privileges(uid) != 0) tlog("drop privileges to %d failed", uid);
    evq_start(17);
    if (tipc_timer(srv, 10000000ull, TPULSE_TICK, prio) != 0) { tlog("timer: %s", strerror(errno)); return 1; }
    char d[96]; rt_describe(d, sizeof(d));
    tlog("MRM executor at 100 Hz (%s, uid %d), a_mrm %.1f m/s^2, envelope timeout %.0f ms",
         d, (int)getuid(), P.a_mrm, P.env_hb_timeout_ms);

    tether_mrm_status_t ms = { 0 };
    tether_vstate_t veh;
    memset(&veh, 0, sizeof(veh));
    int veh_coid = -1;
    bool ever_hb = false, completed = false;
    int hb = 0, missed = 0;
    uint64_t last_hb = 0, stopped_since = 0, t_start = 0;
    double odo_start = 0, v_start = 0;

    union { tmsg_hdr_t hdr; uint8_t raw[512]; } m;
    tipc_info_t info;
    for (;;) {
        int n = tipc_recv(srv, &m, sizeof(m), &info);
        if (n < 0) return 1;
        uint64_t now = tether_now_ns();
        if (!info.is_pulse) {
            if (m.hdr.type == TMSG_MRM_STATUS) {
                ms.env_hb_age_ms = ever_hb ? (now - last_hb) / 1e6 : -1;
                ms.veh = veh;
                tipc_reply(srv, info.rcvid, &ms, sizeof(ms));
            } else tipc_error(srv, info.rcvid, ENOSYS);
            continue;
        }
        if (info.code == TPULSE_ENV_HB) {
            hb = info.value; last_hb = now; missed = 0;
            if (!ever_hb) tlog("envelope heartbeat acquired");
            ever_hb = true;
            continue;
        }
        if (info.code != TPULSE_TICK) continue;

        /* Envelope watchdog. Both conditions must hold: the heartbeat is older than
         * the timeout AND this executor has itself run that many 10 ms ticks without
         * one. The tick count makes the watchdog immune to the whole virtual CPU
         * being descheduled by a host hypervisor (both processes stall together). */
        if (ever_hb) missed++;
        double hb_age = ever_hb ? (now - last_hb) / 1e6 : 0;
        int timeout_ticks = (int)((P.env_hb_timeout_ms + 9.999) / 10.0);
        bool hb_lost = ever_hb && hb_age > P.env_hb_timeout_ms && missed > timeout_ticks;
        tether_mrm_reason_t want = MRM_NONE;
        if (hb_lost) want = MRM_ENVELOPE_LOST;
        else if (TETHER_HB_MODE(hb) == MODE_MRM) want = (tether_mrm_reason_t)TETHER_HB_REASON(hb);

        /* Release: the envelope re-armed an operator and the car is stopped. */
        if (ms.active && !hb_lost && TETHER_HB_ARMED(hb) &&
            (TETHER_HB_MODE(hb) == MODE_NORMAL || TETHER_HB_MODE(hb) == MODE_LIMITED) && veh.v < 0.1) {
            ms.active = 0;
            evq_post("MRM_RELEASED", "operator re-armed, control returned to envelope");
        }

        if (want != MRM_NONE && !ms.active) {
            ms.active = 1;
            ms.reason = (uint8_t)want;
            ms.count++;
            completed = false;
            stopped_since = 0;
            t_start = now;
            odo_start = veh.odo;
            v_start = veh.v;
            if (want == MRM_ENVELOPE_LOST)
                evq_post("MRM_START", "%s (no heartbeat for %.0f ms) | controlled stop at %.1f m/s^2 from %.1f km/h, hazards on",
                         tether_mrm_reason_name(want), hb_age, P.a_mrm, veh.v * 3.6);
            else
                evq_post("MRM_START", "%s | controlled stop at %.1f m/s^2 from %.1f km/h, hazards on",
                         tether_mrm_reason_name(want), P.a_mrm, veh.v * 3.6);
        } else if (want == MRM_ENVELOPE_LOST && ms.active && ms.reason != MRM_ENVELOPE_LOST) {
            evq_post("MRM_ESCALATED", "%s during MRM (no heartbeat for %.0f ms) | MRM continues at %.1f km/h",
                     tether_mrm_reason_name(MRM_ENVELOPE_LOST), hb_age, veh.v * 3.6);
            ms.reason = MRM_ENVELOPE_LOST;   /* escalate, keep braking */
        }

        if (veh_coid < 0) veh_coid = tipc_connect(TETHER_SVC_VEHICLE);
        if (veh_coid < 0) continue;
        if (!ms.active) {
            tmsg_hdr_t gs = { TMSG_GET_STATE, 0 };
            if (tipc_send(veh_coid, &gs, sizeof(gs), &veh, sizeof(veh)) != 0) { tipc_close(veh_coid); veh_coid = -1; }
            continue;
        }

        tmsg_actuate_t a; memset(&a, 0, sizeof(a)); a.hdr.type = TMSG_ACTUATE;
        tether_mrm_command(&P, &W, &veh, &a.act);
        if (tipc_send(veh_coid, &a, sizeof(a), &veh, sizeof(veh)) != 0) {
            if (errno == EPERM) tlog("vehicle refused MRM actuation (EPERM)");
            else { tipc_close(veh_coid); veh_coid = -1; }
            continue;
        }
        if (veh.v < 0.05) {
            if (!stopped_since) stopped_since = now;
            if (!completed && now - stopped_since > 300000000ull) {
                completed = true;
                evq_post("MRM_COMPLETE", "%s | stopped in %.1f m and %.1f s from %.1f km/h, holding brake",
                         tether_mrm_reason_name((tether_mrm_reason_t)ms.reason),
                         veh.odo - odo_start, (stopped_since - t_start) / 1e9, v_start * 3.6);
            }
        } else stopped_since = 0;
    }
}
