/*
 * Unit tests for the Tether safety core. Runs on the host and on QNX.
 *   make test            (host)
 *   /data/tether/bin/test_core   (QNX target)
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "tether.h"
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int g_fail, g_pass;
#define CHECK(cond, ...) do { if (cond) g_pass++; else { g_fail++; printf("FAIL %s:%d: ", __FILE__, __LINE__); printf(__VA_ARGS__); printf("\n"); } } while (0)
#define NEAR(a, b, tol) (fabs((a) - (b)) <= (tol))

static void test_vmax_physics(void)
{
    /* Defining property: at v_max the stopping distance equals the free space. */
    double ds[] = { 5, 12, 25, 40, 80, 150 };
    double ts[] = { 0.0, 0.1, 0.3, 0.6, 1.0, 2.0 };
    for (size_t i = 0; i < sizeof(ds) / sizeof(ds[0]); i++)
        for (size_t j = 0; j < sizeof(ts) / sizeof(ts[0]); j++) {
            double v = tether_vmax_for(ds[i], ts[j], 4.5);
            double s = tether_stop_dist(v, ts[j], 4.5);
            CHECK(NEAR(s, ds[i], 1e-6), "stop_dist(v_max(d=%.0f,t=%.1f)) = %.6f", ds[i], ts[j], s);
        }
    /* Monotonic: more latency -> lower v_max; more free space -> higher v_max. */
    CHECK(tether_vmax_for(40, 0.6, 4.5) < tether_vmax_for(40, 0.3, 4.5), "latency monotonic");
    CHECK(tether_vmax_for(60, 0.3, 4.5) > tether_vmax_for(40, 0.3, 4.5), "distance monotonic");
    CHECK(tether_vmax_for(0, 0.3, 4.5) == 0.0, "zero free space -> zero speed");
    CHECK(tether_vmax_for(-3, 0.3, 4.5) == 0.0, "negative free space -> zero speed");
    /* Spec example: 50 km/h with 300 ms is ~4.2 m blind. */
    CHECK(NEAR(50 / 3.6 * 0.3, 4.17, 0.01), "50 km/h * 300 ms = 4.17 m");
}

static void test_envelope_cap_and_clamp(void)
{
    tether_profile_t p; tether_world_t w; tether_vstate_t s; tether_env_out_t e;
    tether_profile_default(&p);
    tether_world_default(&w);
    w.n_obs = 0;
    p.cam_range = 500;                       /* huge free space: the cap must bind */
    tether_vehicle_init(&s, &w);
    s.x = 0; s.y = 0; s.hdg = 0;             /* centre of approved area, heading east */
    tether_envelope_compute(&p, &w, &s, 0.1, &e);
    CHECK(NEAR(e.v_max, 80 / 3.6, 1e-9), "80 km/h cap binds (v_max=%.2f)", e.v_max);

    /* Operator floors it above v_max: must be clamped to deceleration. */
    p.cam_range = 30;
    tether_envelope_compute(&p, &w, &s, 0.5, &e);
    s.v = e.v_max + 5;
    tether_opcmd_t op = { 1.0, 0.0, 0.0 };
    tether_actuate_t a;
    tether_envelope_clamp(&p, &s, &op, &e, &a);
    CHECK(e.clamped && a.src == SRC_ENVELOPE && a.accel < 0, "over v_max: clamped to braking (a=%.2f)", a.accel);

    /* Operator brakes hard: never overridden. */
    op.throttle = 0; op.brake = 1;
    tether_envelope_clamp(&p, &s, &op, &e, &a);
    CHECK(!e.clamped && a.src == SRC_OPERATOR && NEAR(a.accel, -p.a_brake_max, 1e-9), "operator braking passes through");

    /* Below v_max a gentle throttle passes through. */
    s.v = 1.0; op.throttle = 0.1; op.brake = 0;
    tether_envelope_clamp(&p, &s, &op, &e, &a);
    CHECK(!e.clamped && a.src == SRC_OPERATOR, "gentle throttle below v_max passes");

    /* Steering limited at speed (lateral acceleration). */
    s.v = 20; op.steer = 1.0;
    tether_envelope_clamp(&p, &s, &op, &e, &a);
    double lat_acc = s.v * s.v * tan(a.steer) / p.wheelbase;
    CHECK(fabs(lat_acc) <= 4.0 + 1e-6, "lateral acceleration limited (%.2f m/s^2)", lat_acc);

    /* Steering sign (docs/PROTOCOL.md): steer -1 = left = counter-clockwise. */
    {
        tether_vstate_t c; tether_vehicle_init(&c, &w);
        c.x = 0; c.y = 0; c.hdg = 0; c.v = 5;
        tether_opcmd_t left = { 0.2, 0, -1.0 };
        tether_env_out_t e2; tether_actuate_t a2;
        for (int i = 0; i < 100; i++) {
            tether_envelope_compute(&p, &w, &c, 0.2, &e2);
            tether_envelope_clamp(&p, &c, &left, &e2, &a2);
            tether_vehicle_step(&c, &a2, &p, 0.01);
        }
        CHECK(c.hdg > 0.05 && c.y > 0, "steer -1 turns left (hdg %.2f rad, y %.2f m)", c.hdg, c.y);
    }
}

static void test_geometry(void)
{
    tether_world_t w;
    tether_world_default(&w);
    CHECK(tether_point_in_poly(w.fence, w.n_fence, 0, 0), "origin inside approved area");
    CHECK(!tether_point_in_poly(w.fence, w.n_fence, -100, 80), "north-west corner outside approved area");
    /* Heading west on the north straight from x=0: fence at x=-40. */
    double d = tether_ray_poly(w.fence, w.n_fence, 0, 80, M_PI);
    CHECK(NEAR(d, 40, 1e-6), "ray to fence = %.3f (expect 40)", d);
    /* Obstacle in path: cyclist at (60,-82.5) r 1.2, from (0,-80) heading east. */
    double o = tether_ray_obstacles(&w, 0, -80, 0, 2.2, 200);
    CHECK(NEAR(o, 58.8, 1e-6), "obstacle distance = %.3f (expect 58.8)", o);
    /* Swerve 3 m left (y = -77): cyclist out of corridor. */
    o = tether_ray_obstacles(&w, 0, -77, 0, 2.2, 200);
    CHECK(o >= 200, "swerved past obstacle (%.1f)", o);
    /* Matrix finding: swerved 2 m left past the van (x 152.5, y 10), steering back
     * right while level with it. The straight ray sees nothing; the arc must. */
    {
        double straight = tether_ray_obstacles(&w, 147.5, 4.0, M_PI / 2 - 0.10, 2.2, 80);
        double arc = tether_arc_obstacles(&w, 147.5, 4.0, M_PI / 2 - 0.10, -tan(0.25) / 2.7, 1.2, 80);
        CHECK(arc < 8.0 && arc < straight, "steering back towards the van: arc sees it at %.1f m (straight ray %.1f m)", arc, straight);
        double clear = tether_arc_obstacles(&w, 147.5, 4.0, M_PI / 2, 0.0, 1.2, 80);
        CHECK(clear >= 80, "driving straight past with 5 m clearance: arc clear (%.1f)", clear);
    }
    CHECK(tether_world_contact(&w, 60, -82.5, 1.0) == 1, "contact with the cyclist detected");
    CHECK(tether_world_contact(&w, 60, -78.0, 1.0) == -1, "passing 4.5 m away is no contact");
    char json[4096];
    CHECK(tether_world_to_json(&w, json, sizeof(json)) > 100, "world json");
    CHECK(strstr(json, "\"fence\"") && strstr(json, "cyclist"), "world json content");
}

static void test_envelope_geofence(void)
{
    tether_profile_t p; tether_world_t w; tether_vstate_t s; tether_env_out_t e;
    tether_profile_default(&p);
    tether_world_default(&w);
    tether_vehicle_init(&s, &w);
    s.x = -20; s.y = 80; s.hdg = M_PI;       /* 20 m before the approved-area boundary */
    tether_envelope_compute(&p, &w, &s, 0.3, &e);
    CHECK(NEAR(e.d_fence, 20, 1e-6), "d_fence %.2f", e.d_fence);
    CHECK(NEAR(e.d_free, 20 - p.d_margin, 1e-6), "geofence bounds free space (%.2f)", e.d_free);
    CHECK(tether_stop_dist(e.v_max, 0.3, p.a_brake) <= 20 - p.d_margin + 1e-6, "can stop before the boundary");
}

static void test_vehicle_and_mrm(void)
{
    tether_profile_t p; tether_world_t w; tether_vstate_t s;
    tether_profile_default(&p);
    tether_world_default(&w);
    tether_vehicle_init(&s, &w);
    tether_actuate_t a = { 2.0, 0, false, SRC_OPERATOR };
    for (int i = 0; i < 500; i++) tether_vehicle_step(&s, &a, &p, 0.01);
    CHECK(s.v > 8 && s.v < 11, "accelerates (v=%.2f after 5 s)", s.v);
    double v0 = s.v, x0 = s.odo;
    int steps = 0;
    while (s.v > 0.0 && steps < 2000) { tether_mrm_command(&p, NULL, &s, &a); tether_vehicle_step(&s, &a, &p, 0.01); steps++; }
    double dist = s.odo - x0, t = steps * 0.01;
    CHECK(s.v == 0.0, "MRM reaches standstill");
    CHECK(s.hazard, "hazards on during MRM");
    double expect = v0 * v0 / (2 * p.a_mrm);
    CHECK(dist < expect * 1.2 + 1.0 && dist > expect * 0.6, "MRM distance %.1f m (ideal %.1f)", dist, expect);
    CHECK(t < v0 / p.a_mrm + 0.6, "MRM time %.2f s", t);
    for (int i = 0; i < 100; i++) { tether_mrm_command(&p, NULL, &s, &a); tether_vehicle_step(&s, &a, &p, 0.01); }
    CHECK(s.v == 0.0, "holds at standstill");

    /* MRM on a curve: the car stays on the arc it was driving (the path the
     * envelope checked), it does not straighten out and leave the curve. */
    tether_vehicle_init(&s, &w);
    tether_actuate_t c = { 1.5, 0.06, false, SRC_OPERATOR };
    for (int i = 0; i < 500; i++) tether_vehicle_step(&s, &c, &p, 0.01);
    double st0 = s.steer, k = tan(st0) / p.wheelbase, h0 = s.hdg, o0 = s.odo;
    CHECK(s.v > 5 && fabs(st0) > 0.05, "driving a curve before the MRM (v=%.1f steer=%.3f)", s.v, st0);
    steps = 0;
    double worst = 0;
    while (s.v > 0.0 && steps < 2000) {
        tether_mrm_command(&p, NULL, &s, &a); tether_vehicle_step(&s, &a, &p, 0.01); steps++;
        if (fabs(s.steer - st0) > worst) worst = fabs(s.steer - st0);
    }
    CHECK(s.v == 0.0 && a.src == SRC_MRM && a.hazard, "MRM on a curve reaches standstill");
    CHECK(worst < 0.005, "MRM holds the wheel angle on a curve (max deviation %.4f rad)", worst);
    CHECK(NEAR(s.hdg - h0, k * (s.odo - o0), 0.02), "MRM stop follows the arc (heading change %.3f, arc %.3f)", s.hdg - h0, k * (s.odo - o0));
    /* a wheel angle above the lateral-acceleration limit is brought down to it; non-finite state is safe */
    tether_vstate_t f = s; f.v = 20.0; f.steer = 0.5;
    tether_mrm_command(&p, NULL, &f, &a);
    CHECK(a.steer <= atan(4.0 * p.wheelbase / 400.0) + 1e-9 && a.steer > 0, "MRM steering respects the lateral limit at speed (%.4f)", a.steer);
    f.steer = NAN; tether_mrm_command(&p, NULL, &f, &a);
    CHECK(a.steer == 0.0 && isfinite(a.accel), "MRM with non-finite steering state commands straight");
    /* Stop in lane: MRM entered on the south straight just before the south-east
     * corner (r = 40 m). The car follows the road round the corner at its
     * lateral offset instead of running straight off it. */
    {
        tether_world_t e = w; e.n_obs = 0;
        double worst_hold = 0, worst_lane = 0;
        for (int mode = 0; mode < 2; mode++) {
            tether_vehicle_init(&s, &e);
            s.x = 105.0; s.y = -81.5; s.hdg = 0.0; s.v = 14.0; s.steer = 0.0;   /* 1.5 m right of the centreline */
            int n = 0;
            while (s.v > 0.0 && n++ < 2000) {
                tether_mrm_command(&p, mode ? &e : NULL, &s, &a); tether_vehicle_step(&s, &a, &p, 0.01);
                /* distance from the centreline: corner centre (110,-40) r 40 once past x = 110 */
                double off = s.x <= 110.0 ? fabs(s.y + 80.0) : fabs(hypot(s.x - 110.0, s.y + 40.0) - 40.0);
                if (mode) { if (off > worst_lane) worst_lane = off; } else if (off > worst_hold) worst_hold = off;
            }
        }
        CHECK(worst_lane < e.road_width / 2, "MRM stop in lane: stays on the road through the corner (max %.2f m from the centreline)", worst_lane);
        CHECK(worst_hold > e.road_width / 2, "without the lane reference the same stop leaves the road (%.2f m)", worst_hold);
        /* in-lane stop on a straight keeps the lateral offset and straightens a swerve */
        tether_vehicle_init(&s, &e);
        s.x = -40.0; s.y = -78.5; s.hdg = 0.12; s.v = 12.0; s.steer = 0.05;
        int n = 0;
        while (s.v > 0.0 && n++ < 2000) { tether_mrm_command(&p, &e, &s, &a); tether_vehicle_step(&s, &a, &p, 0.01); }
        CHECK(fabs(s.hdg) < 0.03 && fabs(s.y + 80.0) < e.road_width / 2, "MRM on a straight ends parallel to the road, on it (hdg %.3f, y %.2f)", s.hdg, s.y);
        /* an obstacle in the lane path: fall back to the arc the car is on (the path the envelope checked) */
        tether_world_t o = e; o.n_obs = 1; o.obs[0].x = 5.0; o.obs[0].y = -80.0; o.obs[0].r = 1.5;
        tether_vehicle_init(&s, &o);
        s.x = -10.0; s.y = -80.0; s.hdg = 0.0; s.v = 10.0; s.steer = 0.12;      /* already swerving left around it */
        n = 0; bool hit = false;
        while (s.v > 0.0 && n++ < 2000) { tether_mrm_command(&p, &o, &s, &a); tether_vehicle_step(&s, &a, &p, 0.01); if (tether_world_contact(&o, s.x, s.y, 1.0) >= 0) { hit = true; break; } }
        CHECK(s.v == 0.0 && !hit, "MRM with a blocked lane path stops clear of the obstacle on the held arc");
        /* off the road or across it: not a lane, hold the arc */
        double k;
        s.x = 0; s.y = 0; s.hdg = 0; s.v = 5;
        CHECK(!tether_lane_curvature(&e, &p, &s, &k), "lane reference refused away from the road");
        s.x = 0; s.y = -80; s.hdg = M_PI / 2;
        CHECK(!tether_lane_curvature(&e, &p, &s, &k), "lane reference refused when heading across the road");
        s.hdg = M_PI; CHECK(tether_lane_curvature(&e, &p, &s, &k) && fabs(k) < 1e-6, "lane reference works in both driving directions");
    }
}

static void test_perception_and_shadow(void)
{
    tether_profile_t p; tether_world_t w; tether_vstate_t s; tether_env_out_t e, e0;
    tether_profile_default(&p); tether_world_default(&w); w.n_obs = 0; tether_vehicle_init(&s, &w);
    tether_envelope_compute(&p, &w, &s, 0.15, &e0);
    e = e0;
    CHECK(!tether_envelope_perception(&p, &e, -1.0) && e.v_max == e0.v_max, "perception 'path clear' changes nothing");
    CHECK(!tether_envelope_perception(&p, &e, NAN) && !tether_envelope_perception(&p, &e, 1e6) && e.v_max == e0.v_max && e.d_free == e0.d_free,
          "non-finite or far perception never loosens the envelope");
    CHECK(tether_envelope_perception(&p, &e, 12.0) && e.v_max < e0.v_max && e.d_free < e0.d_free, "object at 12 m tightens (v_max %.2f -> %.2f)", e0.v_max, e.v_max);
    CHECK(tether_stop_dist(e.v_max, 0.15, p.a_brake) <= 12.0 - 1.5 + 1e-6 || e.v_max <= 0.8 + 1e-9, "car can stop short of the detected object (%.2f m needed)", tether_stop_dist(e.v_max, 0.15, p.a_brake));
    double v12 = e.v_max;
    CHECK(!tether_envelope_perception(&p, &e, 30.0) && e.v_max == v12, "a later, farther detection does not loosen within the cycle");
    e = e0; tether_envelope_perception(&p, &e, 0.5);
    CHECK(e.v_max == 0.0, "object at the bumper: v_max 0 (%.2f)", e.v_max);

    double vm;
    CHECK(tether_shadow_eval(&p, 10.0, -1.0, 150.0, true, &vm) == SHADOW_OK && vm > 10.0, "shadow: 36 km/h at 150 ms is inside the envelope (v_max %.1f)", vm);
    double vm_hi;
    CHECK(tether_shadow_eval(&p, 20.0, -1.0, 450.0, true, &vm_hi) == SHADOW_LIMIT && vm_hi < vm, "shadow: 72 km/h at 450 ms would be limited (v_max %.1f)", vm_hi);
    CHECK(vm_hi <= tether_regulatory_vmax(p.v_cap, 450.0) + 1e-9, "shadow respects the Annex 1 adapted speed");
    CHECK(tether_shadow_eval(&p, 10.0, 8.0, 150.0, true, &vm) == SHADOW_LIMIT && vm < 10.0, "shadow: detected object at 8 m limits (v_max %.1f)", vm);
    CHECK(tether_shadow_eval(&p, 10.0, -1.0, p.lat_mrm_ms + 50, true, &vm) == SHADOW_STOP && vm == 0.0, "shadow: latency above the MRM threshold would stop");
    CHECK(tether_shadow_eval(&p, 10.0, -1.0, 150.0, false, &vm) == SHADOW_STOP, "shadow: unknown latency would stop");
    CHECK(tether_shadow_eval(&p, 0.2, -1.0, 150.0, false, &vm) == SHADOW_OK, "shadow: a parked car is never 'stopped'");
    CHECK(tether_shadow_eval(&p, NAN, -1.0, NAN, true, &vm) == SHADOW_OK && vm == 0.0, "shadow: non-finite input is safe");
}

static void test_closed_loop_latency_response(void)
{
    /* Drive toward an obstacle with full throttle; the envelope must stop the
     * car before it, for any latency the envelope is told about. */
    double lats[] = { 0.1, 0.3, 0.6 };
    for (int k = 0; k < 3; k++) {
        tether_profile_t p; tether_world_t w; tether_vstate_t s; tether_env_out_t e;
        tether_profile_default(&p);
        tether_world_default(&w);
        tether_vehicle_init(&s, &w);
        s.x = -60; s.y = -80; s.hdg = 0;   /* cyclist at x = 60 - 1.2 */
        tether_opcmd_t op = { 1.0, 0, 0 };
        tether_actuate_t a;
        double max_v = 0, over_t = 0, over_peak = 0, over_worst = 0;
        int i3_violation = 0;
        for (int i = 0; i < 6000; i++) {
            tether_envelope_compute(&p, &w, &s, lats[k], &e);
            tether_envelope_clamp(&p, &s, &op, &e, &a);
            tether_vehicle_step(&s, &a, &p, 0.01);
            if (s.v > max_v) max_v = s.v;
            /* matrix invariant I3: never more than 0.5 m/s over v_max for longer
             * than the braking allowance (excess/4.5 + 0.3 s) */
            double ex = s.v - e.v_max;
            if (ex > 0.5) { over_t += 0.01; if (ex > over_peak) over_peak = ex; }
            else { if (over_t > over_worst) over_worst = over_t; over_t = 0; over_peak = 0; }
            if (over_t > over_peak / 4.5 + 0.3) i3_violation = 1;
        }
        CHECK(!i3_violation, "lat %.1f s: speed stays within the envelope (I3), worst excursion %.2f s", lats[k], over_worst);
        double gap = (60 - 1.2) - (s.x + 0.0);
        CHECK(gap > 0.5, "lat %.1f s: stopped %.2f m before obstacle (max %.1f km/h)", lats[k], gap, max_v * 3.6);
        CHECK(s.v < 0.5, "lat %.1f s: at (near) standstill, v=%.2f", lats[k], s.v);
    }
}

static void test_latency_window(void)
{
    tether_latwin_t w;
    memset(&w, 0, sizeof(w));
    uint64_t t = 1000000000ull;
    for (int i = 1; i <= 100; i++) tether_latwin_add(&w, i, t + (uint64_t)i * 1000000ull);
    double mean, p95, last;
    int n = tether_latwin_stats(&w, t + 100000000ull, 2000, &mean, &p95, &last);
    CHECK(n == TETHER_LAT_WIN, "window holds last %d (n=%d)", TETHER_LAT_WIN, n);
    CHECK(NEAR(last, 100, 1e-6), "last sample");
    CHECK(p95 >= 95 && p95 <= 100, "p95 = %.1f", p95);
    n = tether_latwin_stats(&w, t + 10000000000ull, 2000, &mean, &p95, &last);
    CHECK(n == 0, "old samples expire");
}

static void test_anticipation(void)
{
    /* Trend: latency rising 200 ms/s over the last second. */
    tether_latwin_t w;
    memset(&w, 0, sizeof(w));
    uint64_t t0 = 5000000000ull;
    for (int i = 0; i <= 20; i++) tether_latwin_add(&w, 100 + 200.0 * i * 0.05, t0 + (uint64_t)i * 50000000ull);
    double tr = tether_latwin_trend(&w, t0 + 1000000000ull, 1000);
    CHECK(NEAR(tr, 200, 1.0), "trend %.2f ms/s (expect 200)", tr);
    memset(&w, 0, sizeof(w));
    for (int i = 0; i <= 20; i++) tether_latwin_add(&w, 150, t0 + (uint64_t)i * 50000000ull);
    CHECK(NEAR(tether_latwin_trend(&w, t0 + 1000000000ull, 1000), 0, 1e-6), "flat trend = 0");

    /* Coverage map learns, remembers bad spots, ignores out-of-map points. */
    static tether_covmap_t m;
    memset(&m, 0, sizeof(m));
    CHECK(tether_cov_lookup(&m, 5, 5) == 0, "unknown cell = 0");
    for (int i = 0; i < 100; i++) tether_cov_update(&m, 5, 5, 500);
    CHECK(NEAR(tether_cov_lookup(&m, 5, 5), 500, 1), "learned 500 ms");
    for (int i = 0; i < 100; i++) tether_cov_update(&m, 5, 5, 200);
    double after = tether_cov_lookup(&m, 5, 5);
    CHECK(after > 350 && after < 500, "bad spot decays slowly (%.0f after 1 s of good)", after);
    tether_cov_update(&m, 9999, 9999, 300);
    CHECK(m.n_known == 1, "out-of-map ignored (n=%u)", m.n_known);

    /* Anticipate: a remembered dead zone 20 m ahead tightens the envelope. */
    tether_vstate_t s;
    memset(&s, 0, sizeof(s));
    s.x = -20; s.y = 5; s.hdg = 0; s.v = 10;
    tether_anticip_t a;
    tether_anticipate(220, 0, &m, &s, &a);
    CHECK(a.ant == ANT_COVERAGE && a.used > 300 && a.used <= 220 + 400, "coverage anticipation (used %.0f)", a.used);
    tether_anticipate(220, 300, NULL, &s, &a);
    CHECK(a.ant == ANT_TREND && NEAR(a.used, 370, 1e-6), "trend anticipation (used %.0f)", a.used);
    tether_anticipate(220, 20, NULL, &s, &a);
    CHECK(a.ant == ANT_NONE && a.used == 220, "small trend ignored");
    s.hdg = M_PI;   /* driving away from the dead zone */
    tether_anticipate(220, 0, &m, &s, &a);
    CHECK(a.ant == ANT_NONE, "dead zone behind: no anticipation");
    /* Anticipation only tightens: v_max(used) <= v_max(total). */
    CHECK(tether_vmax_for(37, 0.5, 4.5) <= tether_vmax_for(37, 0.22, 4.5), "anticipation never loosens");
}

static void write_chain(const char *path, const uint8_t *key, int n, char last_hash[65])
{
    FILE *f = fopen(path, "w");
    char prev[65], h[65], line[512];
    memset(prev, '0', 64); prev[64] = 0;
    for (int i = 1; i <= n; i++) {
        char d[48]; snprintf(d, sizeof(d), "event %d | with pipe", i);
        tether_chain_line(key, (uint32_t)i, 1000 + i, "TEST", d, prev, h, line, sizeof(line));
        fputs(line, f);
        memcpy(prev, h, 65);
    }
    fclose(f);
    memcpy(last_hash, prev, 65);
}

static void write_head(const char *path, const uint8_t *key, uint32_t seq, const char hash[65])
{
    char buf[200];
    tether_chain_head(key, seq, hash, buf, sizeof(buf));
    FILE *f = fopen(path, "w"); fputs(buf, f); fclose(f);
}

static void test_hash_chain(void)
{
    char hex[65];
    tsha256_hex("abc", 3, hex);
    CHECK(!strcmp(hex, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"), "sha256(abc)");
    tsha256_hex("", 0, hex);
    CHECK(!strcmp(hex, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"), "sha256('')");
    tsha256_hex("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq", 56, hex);
    CHECK(!strcmp(hex, "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"), "sha256(448-bit)");
    /* RFC 4231 test case 2 */
    uint8_t mac[32];
    thmac_sha256((const uint8_t *)"Jefe", 4, "what do ya want for nothing?", 28, mac);
    thex(mac, 32, hex);
    CHECK(!strcmp(hex, "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"), "HMAC-SHA256 RFC 4231 #2");

    uint8_t key[32], other[32];
    for (int i = 0; i < 32; i++) { key[i] = (uint8_t)(i * 7 + 1); other[i] = (uint8_t)(i * 7 + 2); }
    const char *log = "/tmp/tether_test_chain.log", *head = "/tmp/tether_test_chain.head";
    char last[65];
    int bad; char err[200];

    write_chain(log, key, 5, last);
    write_head(head, key, 5, last);
    int n = tether_chain_verify_file(log, key, head, &bad, err, sizeof(err));
    CHECK(n == 5 && bad == 0, "intact keyed chain + head verifies (%d, %s)", n, err);

    /* audit claim 4a: truncation was accepted. Now the head says 5. */
    write_chain(log, key, 3, last);
    n = tether_chain_verify_file(log, key, head, &bad, err, sizeof(err));
    CHECK(bad != 0, "truncated log detected (%s)", err);

    /* audit claim 4b: an empty log verified OK */
    FILE *f = fopen(log, "w"); fclose(f);
    n = tether_chain_verify_file(log, key, head, &bad, err, sizeof(err));
    CHECK(bad != 0, "emptied log detected (%s)", err);

    /* audit claim 4c: a fully re-hashed forgery verified OK. Without the key the
     * forger can only produce plain SHA-256 or a different key's chain. */
    char fl[65];
    write_chain(log, NULL, 5, fl);             /* forger recomputes with plain SHA-256 */
    n = tether_chain_verify_file(log, key, head, &bad, err, sizeof(err));
    CHECK(bad == 1, "re-hashed (unkeyed) forgery rejected at line %d (%s)", bad, err);
    write_chain(log, other, 5, fl);            /* forger uses another key */
    write_head(head, other, 5, fl);            /* ...and forges the head with it */
    n = tether_chain_verify_file(log, key, head, &bad, err, sizeof(err));
    CHECK(bad != 0, "forgery with a different key rejected (%s)", err);

    /* naive edit of one line */
    write_chain(log, key, 5, last);
    write_head(head, key, 5, last);
    f = fopen(log, "r+");
    char all[4096]; size_t L = fread(all, 1, sizeof(all), f); all[L] = 0;
    char *p3 = strstr(all, "event 3"); p3[6] = '9';
    rewind(f); fwrite(all, 1, L, f); fclose(f);
    n = tether_chain_verify_file(log, key, head, &bad, err, sizeof(err));
    CHECK(bad == 3 && n == 2, "edited line detected at line %d (%s)", bad, err);

    /* audit: trailing junk after a NUL byte verified OK */
    write_chain(log, key, 5, last);
    f = fopen(log, "a"); fwrite("6|1|X|y\0junk\n", 1, 13, f); fclose(f);
    n = tether_chain_verify_file(log, key, head, &bad, err, sizeof(err));
    CHECK(bad == 6, "embedded NUL / junk line rejected (%s)", err);

    /* missing head: completeness cannot be shown -> not OK */
    write_chain(log, key, 5, last);
    unlink(head);
    n = tether_chain_verify_file(log, key, head, &bad, err, sizeof(err));
    CHECK(bad != 0, "missing head record is not accepted (%s)", err);
    unlink(log);
}

/* ---- audit claim 1 and new NaN findings (docs/AUDIT.md) ---- */
static void test_audit_nonfinite(void)
{
    tether_profile_t p; tether_world_t w; tether_vstate_t s; tether_env_out_t e; tether_actuate_t a;
    tether_profile_default(&p); tether_world_default(&w);
    const double bad_t[] = { NAN, INFINITY, -INFINITY, -0.5 };
    for (int i = 0; i < 4; i++) {
        tether_vehicle_init(&s, &w); s.v = 10;
        tether_envelope_compute(&p, &w, &s, bad_t[i], &e);
        tether_opcmd_t full = { 1, 0, 0 };
        tether_envelope_clamp(&p, &s, &full, &e, &a);
        CHECK(isfinite(e.v_max) && e.v_max == 0.0 && a.accel < 0.0 && a.src == SRC_ENVELOPE,
              "t_lat=%g: v_max %g, full throttle -> accel %g (must brake)", bad_t[i], e.v_max, a.accel);
    }
    CHECK(tether_vmax_for(37, NAN, 4.5) == 0.0 && tether_vmax_for(NAN, 0.3, 4.5) == 0.0 &&
          tether_vmax_for(37, -1.0, 4.5) == 0.0 && tether_vmax_for(INFINITY, 0.3, 4.5) == 0.0,
          "vmax_for: non-finite or negative inputs give 0");

    const tether_opcmd_t badcmd[] = { { NAN, 0, 0 }, { 1, NAN, 0 }, { 0.2, 0, NAN }, { INFINITY, 0, 0 } };
    for (int i = 0; i < 4; i++) {
        tether_vehicle_init(&s, &w); s.v = 10;
        tether_envelope_compute(&p, &w, &s, 0.3, &e);
        tether_envelope_clamp(&p, &s, &badcmd[i], &e, &a);
        CHECK(isfinite(a.accel) && a.accel < 0.0 && isfinite(a.steer), "non-finite operator command %d -> braking (accel %g)", i, a.accel);
    }

    /* vehicle model never becomes non-finite */
    tether_vehicle_init(&s, &w); s.v = 10;
    tether_actuate_t na = { NAN, NAN, false, SRC_ENVELOPE };
    for (int i = 0; i < 100; i++) tether_vehicle_step(&s, &na, &p, 0.01);
    CHECK(isfinite(s.v) && isfinite(s.x) && isfinite(s.y) && isfinite(s.hdg) && s.v < 10,
          "vehicle fed NaN commands stays finite and brakes (v %g)", s.v);

    /* latency window drops NaN / inf / negative samples */
    tether_latwin_t lw; memset(&lw, 0, sizeof(lw));
    uint64_t t0 = 1000000000ull;
    for (int i = 0; i < 10; i++) tether_latwin_add(&lw, 100, t0 + (uint64_t)i * 1000000ull);
    tether_latwin_add(&lw, NAN, t0 + 11000000ull);
    tether_latwin_add(&lw, INFINITY, t0 + 12000000ull);
    tether_latwin_add(&lw, -1e9, t0 + 13000000ull);
    double mean, p95, last;
    int cnt = tether_latwin_stats(&lw, t0 + 14000000ull, 2000, &mean, &p95, &last);
    CHECK(cnt == 10 && mean == 100 && p95 == 100, "latency window rejects NaN/inf/negative (n %d mean %g)", cnt, mean);
}

/* ---- StVFernLV Annex 1 no. 2.6.3/2.6.4 ---- */
static void test_regulatory(void)
{
    const double cap = 80.0 / 3.6;
    CHECK(NEAR(tether_regulatory_vmax(cap, 200) * 3.6, 80, 1e-9), "sum 0.2 s: no adaptation (80 km/h)");
    CHECK(NEAR(tether_regulatory_vmax(cap, 150) * 3.6, 80, 1e-9), "sum below 0.2 s: cap");
    /* 2.6.4 table at 0.25 s: 80 -> 64 km/h (and 50 -> 40 for a 50 km/h limit) */
    CHECK(NEAR(tether_regulatory_vmax(cap, 250) * 3.6, 64, 1e-9), "2.6.4: 80 km/h at 0.25 s -> 64 km/h");
    CHECK(NEAR(tether_regulatory_vmax(50 / 3.6, 250) * 3.6, 40, 1e-9), "2.6.4: 50 km/h at 0.25 s -> 40 km/h");
    /* same travel delay ("Fahrtverzug") as at 0.2 s */
    double v = tether_regulatory_vmax(cap, 470);
    CHECK(NEAR(v * 0.47, cap * 0.2, 1e-9), "travel delay preserved at 0.47 s (%.1f km/h)", v * 3.6);
    CHECK(tether_regulatory_vmax(cap, NAN) == 0.0 && tether_regulatory_vmax(cap, -5) == 0.0, "non-finite sum -> 0");
}

/* ---- audit: turning into the geofence breached it (straight ray only) ---- */
static void test_geofence_turning(void)
{
    tether_profile_t p; tether_world_t w; tether_vstate_t s; tether_env_out_t e; tether_actuate_t a;
    tether_profile_default(&p); tether_world_default(&w);
    w.n_obs = 0;
    tether_vehicle_init(&s, &w);
    /* The audit's case: driving PARALLEL to the y=105 edge, 5 m from it, at
     * 15 m/s, then full left steer + full throttle. The straight ray never sees
     * the edge; the car must still stop inside. (A start heading straight at the
     * edge from 12 m at 15 m/s would be physically impossible to stop.) */
    s.x = 0; s.y = 100; s.hdg = 0.0; s.v = 15;
    tether_opcmd_t op = { 1.0, 0.0, -1.0 };                    /* full throttle, full left */
    bool always_in = true;
    for (int i = 0; i < 1000; i++) {
        tether_envelope_compute(&p, &w, &s, 0.3, &e);
        tether_envelope_clamp(&p, &s, &op, &e, &a);
        tether_vehicle_step(&s, &a, &p, 0.01);
        if (!tether_point_in_poly(w.fence, w.n_fence, s.x, s.y)) { always_in = false; break; }
    }
    CHECK(always_in, "turning hard into the approved-area boundary: never leaves it (x %.1f y %.1f v %.1f)", s.x, s.y, s.v);
    /* a left turn towards the north edge reaches it sooner than the straight ray */
    double arc = tether_arc_poly(w.fence, w.n_fence, 60, 95, M_PI / 2 - 0.6, 1.0 / 56.0, 80);
    double ray = tether_ray_poly(w.fence, w.n_fence, 60, 95, M_PI / 2 - 0.6);
    CHECK(arc < ray, "fence: turning arc %.1f m < straight ray %.1f m", arc, ray);
}

int main(void)
{
    test_vmax_physics();
    test_envelope_cap_and_clamp();
    test_geometry();
    test_envelope_geofence();
    test_vehicle_and_mrm();
    test_perception_and_shadow();
    test_closed_loop_latency_response();
    test_latency_window();
    test_anticipation();
    test_hash_chain();
    test_audit_nonfinite();
    test_regulatory();
    test_geofence_turning();
    printf("%d passed, %d failed\n", g_pass, g_fail);
    return g_fail ? 1 : 0;
}
