/*
 * tether-ctl: inspect and poke a running Tether system.
 *
 *   tether-ctl status            one-shot status from the envelope
 *   tether-ctl watch             status at 5 Hz
 *   tether-ctl events            the last recorder events
 *   tether-ctl mrm               MRM executor status
 *   tether-ctl inject KEY VAL    e.g. inject cam_range 25 | inject mrm 1 | inject reset 1
 *   tether-ctl [-U uid] actuate ACCEL   try to write a vehicle command directly
 *                                (expected: EPERM unless you are a safety process)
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

static int status(int once)
{
    int c = tipc_connect(TETHER_SVC_ENVELOPE);
    if (c < 0) { fprintf(stderr, "envelope not running: %s\n", strerror(errno)); return 1; }
    for (;;) {
        tmsg_hdr_t q = { TMSG_GET_STATUS, 0 };
        tether_status_t s;
        if (tipc_send(c, &q, sizeof(q), &s, sizeof(s)) != 0) { perror("send"); return 1; }
        printf("mode %-9s src %-8s op %-8s armed %d | v %5.1f km/h  v_max %5.1f km/h (cap %.0f) | "
               "lat %4.0f ms (g2g p95 %.0f, up p95 %.0f)%s | free %5.1f m (cam %.0f obs %.0f fence %.0f)%s%s %s\n",
               tether_mode_name((tether_mode_t)s.mode), tether_src_name((tether_src_t)s.veh.src),
               s.op[0] ? s.op : "-", s.armed, s.veh.v * 3.6, s.env.v_max * 3.6, s.env.v_cap * 3.6,
               s.lat.total_ms, s.lat.g2g_p95, s.lat.up_p95, s.lat.valid ? "" : " STALE",
               s.env.d_free, s.env.d_cam, s.env.d_obs > 999 ? 999 : s.env.d_obs,
               s.env.d_fence > 999 ? 999 : s.env.d_fence,
               s.env.clamped ? " CLAMPED" : "", s.veh.hazard ? " HAZARD" : "",
               s.mrm_reason ? tether_mrm_reason_name((tether_mrm_reason_t)s.mrm_reason) : "");
        if (once) return 0;
        usleep(200000);
    }
}

static int events(void)
{
    int c = tipc_connect(TETHER_SVC_RECORDER);
    if (c < 0) { fprintf(stderr, "recorder not running\n"); return 1; }
    uint32_t since = 0;
    tmsg_get_events_t q = { { TMSG_GET_EVENTS, 0 }, 0 };
    tether_events_reply_t r;
    if (tipc_send(c, &q, sizeof(q), &r, sizeof(r)) != 0) return 1;
    since = r.last_seq > 24 ? r.last_seq - 24 : 0;
    for (;;) {
        q.since = since;
        if (tipc_send(c, &q, sizeof(q), &r, sizeof(r)) != 0) return 1;
        for (uint32_t i = 0; i < r.n; i++) {
            printf("#%-5u %-22s %s  [%.12s]\n", r.ev[i].seq, r.ev[i].type, r.ev[i].detail, r.ev[i].hash);
            since = r.ev[i].seq;
        }
        if (r.n < TETHER_EVT_BATCH) return 0;
    }
}

int main(int argc, char **argv)
{
    tlog_init("tether-ctl");
    if (argc >= 3 && !strcmp(argv[1], "-U")) {     /* run as another identity */
        if (rt_drop_privileges(atoi(argv[2])) != 0) { perror("setuid"); return 1; }
        argv += 2; argc -= 2;
    }
    if (argc < 2) {
        fprintf(stderr, "usage: %s status|watch|events|mrm|inject KEY VAL|actuate ACCEL\n", argv[0]);
        return 2;
    }
    if (!strcmp(argv[1], "status")) return status(1);
    if (!strcmp(argv[1], "watch"))  return status(0);
    if (!strcmp(argv[1], "events")) return events();
    if (!strcmp(argv[1], "mrm")) {
        int c = tipc_connect(TETHER_SVC_MRM);
        if (c < 0) { fprintf(stderr, "mrm not running\n"); return 1; }
        tmsg_hdr_t q = { TMSG_MRM_STATUS, 0 };
        tether_mrm_status_t s;
        if (tipc_send(c, &q, sizeof(q), &s, sizeof(s)) != 0) { perror("send"); return 1; }
        printf("MRM active %d reason '%s' executed %u envelope heartbeat age %.1f ms\n",
               s.active, tether_mrm_reason_name((tether_mrm_reason_t)s.reason), s.count, s.env_hb_age_ms);
        return 0;
    }
    if (!strcmp(argv[1], "inject") && argc >= 3) {
        int c = tipc_connect(TETHER_SVC_ENVELOPE);
        if (c < 0) { fprintf(stderr, "envelope not running\n"); return 1; }
        tmsg_inject_t m;
        memset(&m, 0, sizeof(m));
        m.hdr.type = TMSG_INJECT;
        snprintf(m.key, sizeof(m.key), "%s", argv[2]);
        m.value = argc >= 4 ? atof(argv[3]) : 1.0;
        tether_status_t s;
        if (tipc_send(c, &m, sizeof(m), &s, sizeof(s)) != 0) { perror("send"); return 1; }
        printf("ok\n");
        return 0;
    }
    if (!strcmp(argv[1], "actuate") && argc >= 3) {
        int c = tipc_connect(TETHER_SVC_VEHICLE);
        if (c < 0) {
            if (errno == EACCES || errno == EPERM) {
                printf("uid %d: connecting to the vehicle channel REFUSED by the security policy: %s\n",
                       (int)geteuid(), strerror(errno));
                return 0;
            }
            fprintf(stderr, "vehicle not reachable: %s\n", strerror(errno));
            return 1;
        }
        tmsg_actuate_t m = { { TMSG_ACTUATE, 0 }, { atof(argv[2]), 0, false, SRC_OPERATOR } };
        tether_vstate_t s;
        printf("uid %d writing accel %.1f m/s^2 directly to the vehicle ... ", (int)geteuid(), m.act.accel);
        if (tipc_send(c, &m, sizeof(m), &s, sizeof(s)) != 0) {
            printf("REFUSED: %s\n", strerror(errno));
            return errno == EPERM ? 0 : 1;
        }
        printf("ACCEPTED (you are running as a safety identity)\n");
        return 0;
    }
    fprintf(stderr, "unknown command\n");
    return 2;
}
