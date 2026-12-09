/*
 * tether-vehicle: simulated car (kinematic bicycle + actuator lag) at 100 Hz.
 *
 * Authorisation: only the envelope controller and the MRM executor may write
 * actuator commands. On QNX the sender's effective uid is read from the kernel
 * (ConnectClientInfoExt) and anything that is not TETHER_UID_CTL gets EPERM.
 * Arbitration: an MRM command wins over envelope commands for 100 ms.
 * Last-resort failsafe: with no actuator command for 200 ms, the vehicle brakes
 * on its own with hazard lights.
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "tether.h"
#include "tipc.h"
#include <errno.h>
#include <math.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "udp.h"

/* -e host[:port] or -e /path/file (first non-comment token). Empty -> disabled. */
static int mirror_open(const char *arg)
{
    char buf[128] = "";
    if (!arg) return -1;
    if (arg[0] == '/') {
        FILE *f = fopen(arg, "r");
        char line[256];
        if (!f) return -1;
        while (fgets(line, sizeof(line), f)) {
            if (line[0] == '#' || line[0] == '\n') continue;
            if (sscanf(line, "%127s", buf) == 1) break;
        }
        fclose(f);
    } else snprintf(buf, sizeof(buf), "%s", arg);
    if (!buf[0]) return -1;
    int port = 4210;
    char *c = strchr(buf, ':');
    if (c) { *c = 0; port = atoi(c + 1); }
    int fd = udp_client(buf, port);
    if (fd >= 0) tlog("mirroring the vehicle to a physical car at %s:%d (50 Hz V packets)", buf, port);
    return fd;
}

int main(int argc, char **argv)
{
    int uid = 0, opt, strict = 1;
    const char *mirror_arg = NULL;
    while ((opt = getopt(argc, argv, "U:oe:")) != -1) {
        if (opt == 'e') mirror_arg = optarg;   /* physical car (ESP32), docs/PROTOCOL.md 1b */
        if (opt == 'U') uid = atoi(optarg);
        if (opt == 'o') strict = 0;            /* open mode: no uid check (development) */
    }
    tlog_init("tether-vehicle");
    signal(SIGPIPE, SIG_IGN);

    tether_profile_t prof; tether_world_t world; tether_vstate_t st;
    tether_profile_default(&prof);
    tether_world_default(&world);
    tether_vehicle_init(&st, &world);

    rt_fifo(40);
    rt_lock_memory();
    tipc_srv_t *srv = tipc_server(TETHER_SVC_VEHICLE);
    if (!srv) return 1;
    int mirror = mirror_open(mirror_arg);
    uint32_t mirror_seq = 0;
    if (rt_drop_privileges(uid) != 0) tlog("drop privileges to %d failed", uid);
    if (tipc_timer(srv, 10000000ull, TPULSE_TICK, 40) != 0) { tlog("timer: %s", strerror(errno)); return 1; }
    char d[96]; rt_describe(d, sizeof(d));
    tlog("running at 100 Hz (%s), actuation restricted to uid %d%s", d, TETHER_UID_CTL,
         strict ? "" : " [OPEN MODE]");

    tether_actuate_t cur = { -1.0, 0.0, false, SRC_NONE };
    uint64_t last_cmd_ns = 0, last_mrm_ns = 0, last_tick = tether_now_ns();
    uint32_t rejected = 0;
    bool failsafe = false;

    union { tmsg_hdr_t hdr; tmsg_actuate_t act; uint8_t raw[512]; } m;
    tipc_info_t info;
    for (;;) {
        int n = tipc_recv(srv, &m, sizeof(m), &info);
        if (n < 0) { tlog("recv: %s", strerror(errno)); return 1; }
        uint64_t now = tether_now_ns();

        if (info.is_pulse) {
            if (info.code != TPULSE_TICK) continue;
            double dt = (now - last_tick) / 1e9;
            last_tick = now;
            if (dt > 0.05) dt = 0.05;
            tether_actuate_t eff = cur;
            if (now - last_cmd_ns > 200000000ull) {
                if (!failsafe && last_cmd_ns) tlog("FAILSAFE: no actuator command for 200 ms, braking");
                failsafe = true;
                eff.accel = -prof.a_mrm; eff.hazard = true; eff.src = SRC_NONE;
            } else failsafe = false;
            tether_vehicle_step(&st, &eff, &prof, dt);
            if (mirror >= 0 && (++mirror_seq & 1) == 0)   /* 50 Hz, non-blocking */
                udp_sendf(mirror, "V %u %.3f %.4f %d %s", mirror_seq / 2, st.v, st.steer,
                          st.hazard ? 1 : 0, tether_src_name((tether_src_t)st.src));
            continue;
        }

        if (n < (int)sizeof(tmsg_hdr_t) || (m.hdr.type == TMSG_ACTUATE && n < (int)sizeof(tmsg_actuate_t))) {
            tipc_error(srv, info.rcvid, EINVAL); continue;
        }
        switch (m.hdr.type) {
        case TMSG_ACTUATE:
#ifdef __QNXNTO__
            /* Fail closed: if the kernel cannot tell us who is asking, refuse. */
            if (strict && info.euid != TETHER_UID_CTL) {
#else
            if (strict && info.euid != -1 && info.euid != TETHER_UID_CTL) {
#endif
                if ((rejected++ % 100) == 0)
                    tlog("REJECTED actuator command from pid %d uid %d (not a safety process)", info.pid, info.euid);
                tipc_error(srv, info.rcvid, EPERM);
                break;
            }
            if (!isfinite(m.act.act.accel) || !isfinite(m.act.act.steer)) {
                /* a non-finite actuation is a fault in the sender: brake */
                m.act.act.accel = -prof.a_brake_max; m.act.act.steer = st.steer;
            }
            if (m.act.act.src == SRC_MRM) last_mrm_ns = now;
            if (m.act.act.src == SRC_MRM || now - last_mrm_ns > 100000000ull) {
                cur = m.act.act;
                last_cmd_ns = now;
            }
            tipc_reply(srv, info.rcvid, &st, sizeof(st));
            break;
        case TMSG_GET_STATE:
            tipc_reply(srv, info.rcvid, &st, sizeof(st));
            break;
        case TMSG_VEH_RESET:
            if (st.v < 0.1) {
                tether_vehicle_init(&st, &world);
                tlog("vehicle reset to start position");
            }
            tipc_reply(srv, info.rcvid, &st, sizeof(st));
            break;
        default:
            tipc_error(srv, info.rcvid, ENOSYS);
        }
    }
}
