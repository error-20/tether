/*
 * Tether core: envelope math, vehicle model, world geometry, latency windows.
 * Pure C99, no OS dependencies except clock_gettime. Unit tested on host and QNX.
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#include "tether.h"
#include <math.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#ifndef M_PI
#define M_PI 3.14159265358979323846
#endif

/* ------------------------------------------------------------------ */
void tether_profile_default(tether_profile_t *p)
{
    p->v_cap            = 80.0 / 3.6;  /* StVFernLV */
    p->a_brake          = 4.5;         /* envelope assumes 4.5 m/s^2 (wet road margin) */
    p->a_brake_max      = 8.0;
    p->a_mrm            = 3.5;         /* comfortable, controlled */
    p->a_accel_max      = 3.0;
    p->d_margin         = 3.0;
    p->cam_range        = 40.0;
    p->lane_half_width  = 2.2;
    p->t_camera_ms      = 40.0;
    p->t_actuation_ms   = 50.0;
    p->lat_mrm_ms       = 600.0;
    p->lat_stale_ms     = 500.0;
    p->cmd_stale_ms     = 300.0;
    p->env_hb_timeout_ms= 50.0;
    p->steer_max        = 0.55;
    p->wheelbase        = 2.7;
}

uint64_t tether_now_ns(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ull + (uint64_t)ts.tv_nsec;
}

uint64_t tether_wall_ms(void)
{
    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    return (uint64_t)ts.tv_sec * 1000ull + (uint64_t)ts.tv_nsec / 1000000ull;
}

const char *tether_mode_name(tether_mode_t m)
{
    switch (m) {
    case MODE_DISARMED:  return "DISARMED";
    case MODE_NORMAL:    return "NORMAL";
    case MODE_LIMITED:   return "LIMITED";
    case MODE_MRM:       return "MRM";
    case MODE_SAFE_STOP: return "SAFE_STOP";
    }
    return "?";
}

const char *tether_src_name(tether_src_t s)
{
    switch (s) {
    case SRC_NONE:     return "NONE";
    case SRC_OPERATOR: return "OPERATOR";
    case SRC_ENVELOPE: return "ENVELOPE";
    case SRC_MRM:      return "MRM";
    }
    return "?";
}

const char *tether_mrm_reason_name(tether_mrm_reason_t r)
{
    switch (r) {
    case MRM_NONE:          return "";
    case MRM_LINK_LOSS:     return "link loss";
    case MRM_LATENCY_HIGH:  return "latency above threshold";
    case MRM_LATENCY_STALE: return "latency unknown";
    case MRM_VIDEO_LOSS:    return "operator video lost";
    case MRM_ENVELOPE_LOST: return "envelope controller lost";
    case MRM_GEOFENCE:      return "left approved area";
    case MRM_MANUAL:        return "operator requested";
    case MRM_ENVELOPE_RESTART: return "envelope restarted while moving";
    }
    return "?";
}

/* ------------------------------------------------------------------ */
/* World                                                               */
/* ------------------------------------------------------------------ */

void tether_world_default(tether_world_t *w)
{
    memset(w, 0, sizeof(*w));
    /* Closed loop: rounded rectangle 300 x 160 m centred on the origin. */
    const double hx = 150.0, hy = 80.0, r = 40.0;
    const double cx[4] = {  hx - r, -hx + r, -hx + r,  hx - r };
    const double cy[4] = {  hy - r,  hy - r, -hy + r, -hy + r };
    const double a0[4] = { 0.0, M_PI / 2, M_PI, 3 * M_PI / 2 };
    int n = 0;
    for (int c = 0; c < 4; c++) {
        for (int k = 0; k <= 8 && n < TETHER_MAX_POLY; k++) {
            double a = a0[c] + (M_PI / 2) * k / 8.0;
            w->road[n].x = cx[c] + r * cos(a);
            w->road[n].y = cy[c] + r * sin(a);
            n++;
        }
    }
    w->n_road = n;
    w->road_width = 7.0;

    /* Approved operating area: covers the loop except the north-west corner,
     * so driving there leaves the approved area (geofence demo). */
    const tvec2_t fence[] = {
        { 175, -105 }, { 175, 105 }, { -40, 105 }, { -40, 55 },
        { -175, 55 }, { -175, -105 }
    };
    w->n_fence = (int)(sizeof(fence) / sizeof(fence[0]));
    memcpy(w->fence, fence, sizeof(fence));

    /* Obstacles on the right side of the lane (a small swerve passes them). The loop runs counter-clockwise: east side north-bound. */
    w->n_obs = 3;
    w->obs[0].x = 152.5; w->obs[0].y =  10.0; w->obs[0].r = 1.6; strcpy(w->obs[0].label, "parked van");
    w->obs[1].x =  60.0; w->obs[1].y = -82.5; w->obs[1].r = 1.2; strcpy(w->obs[1].label, "cyclist");
    w->obs[2].x =  40.0; w->obs[2].y =  82.5; w->obs[2].r = 1.8; strcpy(w->obs[2].label, "roadworks");

    /* Start on the south straight heading east (+x). */
    w->start_x = -60.0; w->start_y = -80.0; w->start_hdg = 0.0;
}

bool tether_point_in_poly(const tvec2_t *poly, int n, double x, double y)
{
    bool in = false;
    for (int i = 0, j = n - 1; i < n; j = i++) {
        if (((poly[i].y > y) != (poly[j].y > y)) &&
            (x < (poly[j].x - poly[i].x) * (y - poly[i].y) / (poly[j].y - poly[i].y) + poly[i].x))
            in = !in;
    }
    return in;
}

double tether_ray_poly(const tvec2_t *poly, int n, double x, double y, double hdg)
{
    double dx = cos(hdg), dy = sin(hdg), best = -1.0;
    for (int i = 0, j = n - 1; i < n; j = i++) {
        double ex = poly[i].x - poly[j].x, ey = poly[i].y - poly[j].y;
        double den = dx * ey - dy * ex;
        if (fabs(den) < 1e-12) continue;
        double wx = poly[j].x - x, wy = poly[j].y - y;
        double t = (wx * ey - wy * ex) / den;     /* along ray */
        double u = (wx * dy - wy * dx) / den;     /* along edge */
        if (t >= 0.0 && u >= 0.0 && u <= 1.0) {
            if (best < 0.0 || t < best) best = t;
        }
    }
    return best;
}

double tether_arc_poly(const tvec2_t *poly, int n, double x, double y, double hdg,
                       double curvature, double max_range)
{
    const double ds = 0.25;
    if (!isfinite(curvature)) curvature = 0.0;
    for (double s = 0.0; s <= max_range; s += ds) {
        if (!tether_point_in_poly(poly, n, x, y)) return s;
        x += cos(hdg) * ds;
        y += sin(hdg) * ds;
        hdg += curvature * ds;
    }
    return max_range;
}

double tether_arc_obstacles(const tether_world_t *w, double x, double y, double hdg,
                            double curvature, double footprint, double max_range)
{
    const double ds = 0.25;
    for (double s = 0.0; s <= max_range; s += ds) {
        for (int i = 0; i < w->n_obs; i++) {
            double dx = w->obs[i].x - x, dy = w->obs[i].y - y, rr = w->obs[i].r + footprint;
            if (dx * dx + dy * dy < rr * rr) return s;
        }
        x += cos(hdg) * ds;
        y += sin(hdg) * ds;
        hdg += curvature * ds;
    }
    return max_range;
}

double tether_ray_obstacles(const tether_world_t *w, double x, double y, double hdg,
                            double half_width, double max_range)
{
    double dx = cos(hdg), dy = sin(hdg), best = max_range;
    for (int i = 0; i < w->n_obs; i++) {
        double rx = w->obs[i].x - x, ry = w->obs[i].y - y;
        double along = rx * dx + ry * dy;
        double lateral = fabs(-rx * dy + ry * dx);
        if (along <= 0.0) continue;
        if (lateral > half_width + w->obs[i].r) continue;
        double d = along - w->obs[i].r;
        if (d < 0.0) d = 0.0;
        if (d < best) best = d;
    }
    return best;
}

int tether_world_contact(const tether_world_t *w, double x, double y, double car_r)
{
    for (int i = 0; i < w->n_obs; i++) {
        double dx = w->obs[i].x - x, dy = w->obs[i].y - y;
        if (dx * dx + dy * dy < (w->obs[i].r + car_r) * (w->obs[i].r + car_r)) return i;
    }
    return -1;
}

int tether_world_to_json(const tether_world_t *w, char *buf, size_t len)
{
    size_t o = 0;
#define APP(...) do { int _k = snprintf(buf + o, o < len ? len - o : 0, __VA_ARGS__); \
                      if (_k < 0) { return -1; } o += (size_t)_k; } while (0)
    APP("{\"road\":[");
    for (int i = 0; i < w->n_road; i++) APP("%s[%.1f,%.1f]", i ? "," : "", w->road[i].x, w->road[i].y);
    APP("],\"road_width\":%.1f,\"closed\":true,\"fence\":[", w->road_width);
    for (int i = 0; i < w->n_fence; i++) APP("%s[%.1f,%.1f]", i ? "," : "", w->fence[i].x, w->fence[i].y);
    APP("],\"obstacles\":[");
    for (int i = 0; i < w->n_obs; i++)
        APP("%s{\"x\":%.1f,\"y\":%.1f,\"r\":%.1f,\"label\":\"%s\"}", i ? "," : "",
            w->obs[i].x, w->obs[i].y, w->obs[i].r, w->obs[i].label);
    APP("],\"start\":{\"x\":%.1f,\"y\":%.1f,\"hdg\":%.3f}}", w->start_x, w->start_y, w->start_hdg);
#undef APP
    return o < len ? (int)o : -1;
}

/* ------------------------------------------------------------------ */
/* Vehicle model: kinematic bicycle with first-order actuator lag      */
/* ------------------------------------------------------------------ */

void tether_vehicle_init(tether_vstate_t *s, const tether_world_t *w)
{
    memset(s, 0, sizeof(*s));
    s->x = w->start_x; s->y = w->start_y; s->hdg = w->start_hdg;
}

void tether_vehicle_step(tether_vstate_t *s, const tether_actuate_t *cmd,
                         const tether_profile_t *p, double dt)
{
    /* A non-finite command is a fault: brake at the physical limit and hold
     * the current steering. The state must never become non-finite. */
    double a_req = isfinite(cmd->accel) ? tether_clampd(cmd->accel, -p->a_brake_max, p->a_accel_max)
                                        : -p->a_brake_max;
    double st_req = isfinite(cmd->steer) ? tether_clampd(cmd->steer, -p->steer_max, p->steer_max)
                                         : s->steer;
    if (!isfinite(dt) || dt <= 0.0) return;

    /* actuator lag: tau 0.1 s for longitudinal, 0.15 s for steering */
    s->a += (a_req - s->a) * tether_clampd(dt / 0.10, 0.0, 1.0);
    s->steer += (st_req - s->steer) * tether_clampd(dt / 0.15, 0.0, 1.0);

    /* rolling resistance + drag */
    double a_eff = s->a - 0.15 - 0.0004 * s->v * s->v;
    if (s->v <= 0.0 && a_eff < 0.0) a_eff = 0.0;

    double v0 = s->v;
    double v1 = v0 + a_eff * dt;
    if (v1 < 0.0) v1 = 0.0;
    double vm = 0.5 * (v0 + v1);

    s->hdg += vm / p->wheelbase * tan(s->steer) * dt;
    while (s->hdg >  M_PI) s->hdg -= 2 * M_PI;
    while (s->hdg < -M_PI) s->hdg += 2 * M_PI;
    s->x += vm * cos(s->hdg) * dt;
    s->y += vm * sin(s->hdg) * dt;
    s->odo += vm * dt;
    s->v = v1;
    s->hazard = cmd->hazard;
    s->src = cmd->src;
    s->t_ns += (uint64_t)(dt * 1e9);
}

/* ------------------------------------------------------------------ */
/* Latency window                                                      */
/* ------------------------------------------------------------------ */

void tether_latwin_add(tether_latwin_t *w, double ms, uint64_t now_ns)
{
    /* A latency cannot be negative or non-finite: such a sample is a lie or a
     * fault and is dropped (clamping a negative value to 0 would lower the
     * envelope's delay, i.e. loosen it). */
    if (!isfinite(ms) || ms < 0.0 || ms > 60000.0) return;
    w->s[w->head] = (float)ms;
    w->t_ns[w->head] = now_ns;
    w->head = (w->head + 1) % TETHER_LAT_WIN;
    if (w->count < TETHER_LAT_WIN) w->count++;
    w->last_ns = now_ns;
    w->total_samples++;
}

static int cmp_float(const void *a, const void *b)
{
    float x = *(const float *)a, y = *(const float *)b;
    return (x > y) - (x < y);
}

#include <stdlib.h>
int tether_latwin_stats(const tether_latwin_t *w, uint64_t now_ns, double horizon_ms,
                        double *mean, double *p95, double *last)
{
    float tmp[TETHER_LAT_WIN];
    int n = 0;
    double sum = 0.0;
    uint64_t horizon_ns = (uint64_t)(horizon_ms * 1e6);
    for (int i = 0; i < w->count; i++) {
        int idx = (w->head - 1 - i + TETHER_LAT_WIN) % TETHER_LAT_WIN;
        if (now_ns - w->t_ns[idx] > horizon_ns) continue;
        tmp[n++] = w->s[idx];
        sum += w->s[idx];
    }
    if (last) *last = w->count ? w->s[(w->head - 1 + TETHER_LAT_WIN) % TETHER_LAT_WIN] : 0.0;
    if (n == 0) { if (mean) *mean = 0; if (p95) *p95 = 0; return 0; }
    qsort(tmp, (size_t)n, sizeof(float), cmp_float);
    int k = (int)ceil(0.95 * n) - 1;
    if (k < 0) k = 0;
    if (mean) *mean = sum / n;
    if (p95) *p95 = tmp[k];
    return n;
}

double tether_latwin_trend(const tether_latwin_t *w, uint64_t now_ns, double horizon_ms)
{
    double sx = 0, sy = 0, sxx = 0, sxy = 0;
    int n = 0;
    uint64_t horizon_ns = (uint64_t)(horizon_ms * 1e6);
    for (int i = 0; i < w->count; i++) {
        int idx = (w->head - 1 - i + TETHER_LAT_WIN) % TETHER_LAT_WIN;
        uint64_t age = now_ns - w->t_ns[idx];
        if (age > horizon_ns) continue;
        double x = -(double)age / 1e9;           /* seconds, now = 0 */
        double y = w->s[idx];
        sx += x; sy += y; sxx += x * x; sxy += x * y; n++;
    }
    if (n < 4) return 0.0;
    double den = n * sxx - sx * sx;
    if (den < 1e-9) return 0.0;
    return (n * sxy - sx * sy) / den;
}

/* ------------------------------------------------------------------ */
/* Connectivity map and anticipation                                   */
/* ------------------------------------------------------------------ */

static bool cov_cell(double x, double y, int *ix, int *iy)
{
    *ix = (int)floor((x - TETHER_COV_X0) / TETHER_COV_CELL);
    *iy = (int)floor((y - TETHER_COV_Y0) / TETHER_COV_CELL);
    return *ix >= 0 && *ix < TETHER_COV_W && *iy >= 0 && *iy < TETHER_COV_H;
}

void tether_cov_update(tether_covmap_t *m, double x, double y, double lat_ms)
{
    int ix, iy;
    if (!cov_cell(x, y, &ix, &iy) || lat_ms <= 0) return;
    if (lat_ms > 65000) lat_ms = 65000;
    uint16_t *c = &m->ms[iy][ix];
    if (*c == 0) { *c = (uint16_t)lat_ms; m->n_known++; }
    else {
        /* EWMA that rises fast and decays slowly: remember bad spots. */
        double a = lat_ms > *c ? 0.05 : 0.002;   /* per 10 ms update */
        double v = *c + a * (lat_ms - *c);
        *c = (uint16_t)(v < 1 ? 1 : v);
    }
}

double tether_cov_lookup(const tether_covmap_t *m, double x, double y)
{
    int ix, iy;
    if (!cov_cell(x, y, &ix, &iy)) return 0.0;
    return m->ms[iy][ix];
}

const char *tether_ant_name(tether_ant_t a)
{
    switch (a) {
    case ANT_NONE:     return "";
    case ANT_TREND:    return "trend";
    case ANT_COVERAGE: return "coverage";
    }
    return "?";
}

void tether_anticipate(double total_ms, double trend_ms_s, const tether_covmap_t *m,
                       const tether_vstate_t *s, tether_anticip_t *o)
{
    o->total = total_ms;
    o->trend = trend_ms_s;
    o->pred = total_ms + (trend_ms_s > 0 ? trend_ms_s * 0.5 : 0.0);
    /* Where the car will be in ~2 s (5..40 m ahead): take the worst
     * remembered cell along the way. */
    double look = tether_clampd(s->v * 2.0, 5.0, 40.0), worst = 0.0;
    if (m) {
        for (double d = 5.0; d <= look + 1e-9; d += 5.0) {
            double v = tether_cov_lookup(m, s->x + d * cos(s->hdg), s->y + d * sin(s->hdg));
            if (v > worst) worst = v;
        }
    }
    o->ahead = worst;
    double used = total_ms, cap = total_ms + 400.0;
    o->ant = ANT_NONE;
    /* Anticipate only meaningful changes (> 30 ms) so noise does not flicker. */
    if (o->pred > used + 30.0)  { used = o->pred;  o->ant = ANT_TREND; }
    if (o->ahead > used + 30.0) { used = o->ahead; o->ant = ANT_COVERAGE; }
    if (used > cap) used = cap;
    o->used = used;
}

/* ------------------------------------------------------------------ */
/* Envelope                                                            */
/* ------------------------------------------------------------------ */

double tether_vmax_for(double d_free, double t, double a)
{
    /* Fail safe: a non-finite or negative delay is not "zero delay". */
    if (!isfinite(d_free) || !isfinite(t) || !isfinite(a)) return 0.0;
    if (d_free <= 0.0 || a <= 0.0 || t < 0.0) return 0.0;
    double v = a * (-t + sqrt(t * t + 2.0 * d_free / a));
    return isfinite(v) && v > 0.0 ? v : 0.0;
}

double tether_regulatory_vmax(double v_cap, double lat_sum_ms)
{
    /* StVFernLV Annex 1 no. 2.6.3: the adapted speed gives the same travel
     * delay ("Fahrtverzug", v * t) as a 0.2 s sum of glass-to-glass and
     * control-command latency. Our reading: relative to the permitted maximum
     * speed, v_adapt = v_cap * 0.2 / t_sum (matches the 2.6.4 table). */
    if (!isfinite(v_cap) || v_cap <= 0.0) return 0.0;
    if (!isfinite(lat_sum_ms) || lat_sum_ms < 0.0) return 0.0;
    if (lat_sum_ms <= 200.0) return v_cap;
    return v_cap * 200.0 / lat_sum_ms;
}

double tether_stop_dist(double v, double t, double a)
{
    return v * t + v * v / (2.0 * a);
}

void tether_envelope_compute(const tether_profile_t *p, const tether_world_t *w,
                             const tether_vstate_t *s, double t_lat_s,
                             tether_env_out_t *out)
{
    out->v_cap = p->v_cap;
    out->d_cam = p->cam_range;
    out->d_obs = tether_ray_obstacles(w, s->x, s->y, s->hdg, p->lane_half_width, p->cam_range * 2);
    /* Also along the path the car is actually turning onto: a car steering back
     * towards a parked van it has just swerved around must see the van early. */
    double d_arc = tether_arc_obstacles(w, s->x, s->y, s->hdg, tan(s->steer) / p->wheelbase,
                                        1.2, p->cam_range * 2);
    if (d_arc < out->d_obs) out->d_obs = d_arc;
    out->in_fence = tether_point_in_poly(w->fence, w->n_fence, s->x, s->y);
    double df = out->in_fence ? tether_ray_poly(w->fence, w->n_fence, s->x, s->y, s->hdg) : 0.0;
    out->d_fence = df < 0.0 ? 1e4 : df;
    if (out->in_fence) {
        /* The fence must hold for any turn the car can still make, not only the
         * current wheel angle: steering keeps turning (actuator lag) and the
         * speed-dependent limit widens as the car brakes. Check the current arc
         * and the tightest arc allowed at this speed (4 m/s^2 lateral) both ways. */
        double vv = s->v > 1.0 ? s->v : 1.0;
        double k_lat = 4.0 / (vv * vv), k_max = tan(p->steer_max) / p->wheelbase;
        if (k_lat > k_max) k_lat = k_max;
        const double ks[3] = { tan(s->steer) / p->wheelbase, k_lat, -k_lat };
        for (int i = 0; i < 3; i++) {
            double da = tether_arc_poly(w->fence, w->n_fence, s->x, s->y, s->hdg, ks[i], p->cam_range * 2);
            if (da < out->d_fence) out->d_fence = da;
        }
    }

    /* The operator can only react to what they can see: obstacles beyond
     * camera range are unknown, so free space is bounded by the camera range. */
    double d = out->d_cam;
    if (out->d_obs < d)   d = out->d_obs;
    if (out->d_fence < d) d = out->d_fence;
    double d_hazard = d;
    d -= p->d_margin;
    if (d < 0.0) d = 0.0;
    out->d_free = d;
    out->t_lat_s = t_lat_s;
    if (!isfinite(t_lat_s) || t_lat_s < 0.0) { out->v_max = 0.0; return; }

    double v = tether_vmax_for(d, t_lat_s, p->a_brake);
    /* Creep: inside the margin the operator may still edge forward (e.g. to
     * steer around a parked car) at walking pace, but only as long as the
     * car body (1.0 m footprint) can stop 0.5 m short of the hazard under the full latency. */
    double raw = d_hazard - 1.5;   /* 1.0 m car footprint + 0.5 m */
    if (raw > 0.0) {
        double vc = tether_vmax_for(raw, t_lat_s, p->a_brake);
        if (vc > 0.8) vc = 0.8;
        if (vc > v) v = vc;
    }
    if (v > p->v_cap) v = p->v_cap;
    out->v_max = v;
}

bool tether_envelope_perception(const tether_profile_t *p, tether_env_out_t *out, double d_perc)
{
    if (!isfinite(d_perc) || d_perc < 0.0) return false;
    double d = d_perc - p->d_margin;
    if (d < 0.0) d = 0.0;
    if (d >= out->d_free) return false;
    out->d_free = d;
    if (d_perc < out->d_obs) out->d_obs = d_perc;
    if (!isfinite(out->t_lat_s) || out->t_lat_s < 0.0) { out->v_max = 0.0; return true; }
    double v = tether_vmax_for(d, out->t_lat_s, p->a_brake);
    double raw = d_perc - 1.5;                     /* same creep rule as for a mapped obstacle */
    if (raw > 0.0) {
        double vc = tether_vmax_for(raw, out->t_lat_s, p->a_brake);
        if (vc > 0.8) vc = 0.8;
        if (vc > v) v = vc;
    }
    if (v < out->v_max) out->v_max = v;
    return true;
}

int tether_shadow_eval(const tether_profile_t *p, double v_real, double d_perc,
                       double lat_total_ms, bool lat_valid, double *v_max)
{
    if (!isfinite(v_real) || v_real < 0.0) v_real = 0.0;
    if (!lat_valid || !isfinite(lat_total_ms) || lat_total_ms < 0.0 || lat_total_ms > p->lat_mrm_ms) {
        *v_max = 0.0;                              /* Tether would run the minimal risk maneuver */
        return v_real > 0.5 ? SHADOW_STOP : SHADOW_OK;
    }
    tether_env_out_t e;
    memset(&e, 0, sizeof(e));
    e.d_cam = e.d_obs = e.d_fence = p->cam_range;
    e.d_free = p->cam_range - p->d_margin;
    if (e.d_free < 0.0) e.d_free = 0.0;
    e.t_lat_s = lat_total_ms / 1000.0;
    e.v_max = tether_vmax_for(e.d_free, e.t_lat_s, p->a_brake);
    if (e.v_max > p->v_cap) e.v_max = p->v_cap;
    tether_envelope_perception(p, &e, d_perc);
    double va = tether_regulatory_vmax(p->v_cap, lat_total_ms);
    if (va < e.v_max) e.v_max = va;
    *v_max = e.v_max;
    return v_real > e.v_max + 0.5 ? SHADOW_LIMIT : SHADOW_OK;
}

void tether_envelope_clamp(const tether_profile_t *p, const tether_vstate_t *s,
                           const tether_opcmd_t *op, tether_env_out_t *env,
                           tether_actuate_t *act)
{
    /* A non-finite operator command means "stop", never "pass through". */
    bool bad = !isfinite(op->throttle) || !isfinite(op->brake) || !isfinite(op->steer);
    double thr = bad ? 0.0 : tether_clampd(op->throttle, 0.0, 1.0);
    double brk = bad ? 1.0 : tether_clampd(op->brake, 0.0, 1.0);
    if (!isfinite(env->v_max) || env->v_max < 0.0) env->v_max = 0.0;
    double a_op = thr * p->a_accel_max - brk * p->a_brake_max;

    /* Speed-dependent steering limit keeps lateral acceleration below ~4 m/s^2. */
    double st_lim = p->steer_max;
    if (s->v > 1.0) {
        double lim = atan(4.0 * p->wheelbase / (s->v * s->v));
        if (lim < st_lim) st_lim = lim;
    }
    /* Protocol: operator steer -1 = full left. Vehicle: positive wheel angle
     * turns counter-clockwise (left). Hence the sign flip. */
    act->steer = bad ? s->steer : -tether_clampd(op->steer, -1.0, 1.0) * st_lim;
    act->hazard = false;

    /* Longitudinal envelope. Below v_max: a P-controller on (v_max - v) limits
     * acceleration so the car settles at v_max. Above v_max: the envelope brakes
     * on its own. It acts on board, so its reaction time is the local actuation
     * delay, not the operator's network latency: it brings the car to a stop
     * within the free space using at least the deceleration that requires
     * (up to the physical limit). The planning deceleration a_brake is lower
     * than a_brake_max, which is the margin.
     * The controller aims 0.6 m/s (about 2 km/h) under v_max: while v_max falls
     * at up to a_brake (approaching a hazard) the car follows through ~150 ms
     * of actuation lag, and this offset absorbs that lag below the limit instead
     * of above it (found by the impairment matrix, docs/RESULTS.md). */
    double v_target = env->v_max - 0.6;
    if (v_target < 0.0) v_target = 0.0;
    double err = v_target - s->v;
    double a_lim;
    if (err >= 0.0) {
        a_lim = tether_clampd(1.5 * err, 0.0, p->a_accel_max);
    } else {
        double d_left = env->d_free - s->v * (p->t_actuation_ms / 1000.0);
        double a_need = d_left > 0.2 ? s->v * s->v / (2.0 * d_left) : p->a_brake_max;
        double a_p = -4.0 * err;   /* 0.5 m/s over -> 2 m/s^2: back under v_max within ~0.3 s */
        a_lim = -tether_clampd(a_need > a_p ? a_need : a_p, 0.0, p->a_brake_max);
    }

    if (a_op > a_lim + 1e-9) {
        act->accel = a_lim;
        act->src = SRC_ENVELOPE;
        env->clamped = true;
    } else {
        act->accel = a_op;
        act->src = SRC_OPERATOR;
        env->clamped = false;
    }
}

static double wrap_pi(double a)
{
    while (a > M_PI) a -= 2 * M_PI;
    while (a < -M_PI) a += 2 * M_PI;
    return a;
}

/* Lane reference from the road centreline (closed polyline): the curvature the
 * car must drive to stay parallel to the road at its current lateral offset.
 * Returns false when the car is not in a lane (off the road, or not heading
 * along it), in which case the caller keeps the arc it is on. */
bool tether_lane_curvature(const tether_world_t *w, const tether_profile_t *p,
                           const tether_vstate_t *s, double *k_out)
{
    if (!w || w->n_road < 3 || !isfinite(s->x) || !isfinite(s->y) || !isfinite(s->hdg)) return false;
    int n = w->n_road, bi = -1;
    double bd = 1e18, bt = 0;
    for (int i = 0; i < n; i++) {
        tvec2_t a = w->road[i], b = w->road[(i + 1) % n];
        double ex = b.x - a.x, ey = b.y - a.y, L2 = ex * ex + ey * ey;
        if (L2 < 1e-9) continue;
        double t = tether_clampd(((s->x - a.x) * ex + (s->y - a.y) * ey) / L2, 0.0, 1.0);
        double qx = a.x + t * ex - s->x, qy = a.y + t * ey - s->y, d = qx * qx + qy * qy;
        if (d < bd) { bd = d; bi = i; bt = t; }
    }
    if (bi < 0 || sqrt(bd) > w->road_width / 2 + 1.0) return false;      /* not on the road */
    tvec2_t a = w->road[bi], b = w->road[(bi + 1) % n];
    double th = atan2(b.y - a.y, b.x - a.x);
    int dir = cos(wrap_pi(th - s->hdg)) >= 0 ? 1 : -1;                    /* driving with or against the vertex order */
    if (dir < 0) th = wrap_pi(th + M_PI);
    double herr = wrap_pi(th - s->hdg);
    if (fabs(herr) > M_PI / 4) return false;                              /* not heading along the road */

    /* road direction a look-ahead distance further on */
    double look = tether_clampd(s->v * 0.8, 4.0, 20.0), left = look;
    double seg = sqrt((b.x - a.x) * (b.x - a.x) + (b.y - a.y) * (b.y - a.y));
    left -= dir > 0 ? seg * (1.0 - bt) : seg * bt;
    int i = bi;
    double th2 = th;
    for (int guard = 0; left > 0 && guard < n; guard++) {
        i = ((i + dir) % n + n) % n;
        tvec2_t c = w->road[i], d = w->road[(i + 1) % n];
        double l = sqrt((d.x - c.x) * (d.x - c.x) + (d.y - c.y) * (d.y - c.y));
        th2 = atan2(d.y - c.y, d.x - c.x);
        if (dir < 0) th2 = wrap_pi(th2 + M_PI);
        left -= l;
    }
    /* feed-forward: the road's turn over the look-ahead; feedback: align with the lane (0.25 rad/m per rad) */
    double k = wrap_pi(th2 - th) / look + 0.25 * herr;
    double k_max = tan(p->steer_max) / p->wheelbase;
    *k_out = tether_clampd(k, -k_max, k_max);
    return true;
}

/* Deterministic MRM. Braking is constant. Steering:
 *   1. stop in lane: follow the road at the current lateral offset, if the car
 *      is in a lane and that path is free (obstacles, approved area) for the
 *      whole stopping distance;
 *   2. otherwise hold the arc the car is on: the path the envelope checked
 *      while driving.
 * w may be NULL (no world model): then always 2. */
void tether_mrm_command(const tether_profile_t *p, const tether_world_t *w,
                        const tether_vstate_t *s, tether_actuate_t *act)
{
    act->accel = s->v > 0.05 ? -p->a_mrm : -1.0;  /* hold at standstill */
    double st = isfinite(s->steer) ? tether_clampd(s->steer, -p->steer_max, p->steer_max) : 0.0;
    double k_lane;
    if (s->v > 0.05 && tether_lane_curvature(w, p, s, &k_lane)) {
        double d_stop = s->v * s->v / (2.0 * p->a_mrm) + 3.0;
        double k_hold = tan(st) / p->wheelbase;
        bool in = tether_point_in_poly(w->fence, w->n_fence, s->x, s->y);
        double lane_free = tether_arc_obstacles(w, s->x, s->y, s->hdg, k_lane, 1.2, d_stop);
        double hold_free = tether_arc_obstacles(w, s->x, s->y, s->hdg, k_hold, 1.2, d_stop);
        if (in) {
            double f1 = tether_arc_poly(w->fence, w->n_fence, s->x, s->y, s->hdg, k_lane, d_stop);
            double f2 = tether_arc_poly(w->fence, w->n_fence, s->x, s->y, s->hdg, k_hold, d_stop);
            if (f1 < lane_free) lane_free = f1;
            if (f2 < hold_free) hold_free = f2;
        }
        if (lane_free >= d_stop - 1e-9 || lane_free >= hold_free) st = atan(k_lane * p->wheelbase);
    }
    if (s->v > 1.0) {                             /* lateral acceleration <= 4 m/s^2 */
        double lim = atan(4.0 * p->wheelbase / (s->v * s->v));
        st = tether_clampd(st, -lim, lim);
    }
    act->steer = st;
    act->hazard = true;
    act->src = SRC_MRM;
}
