/*
 * Tether - vehicle-side safety unit for remote-driven cars.
 * Shared types, configuration and message definitions.
 *
 * SPDX-License-Identifier: Apache-2.0
 */
#ifndef TETHER_H
#define TETHER_H

#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>

/* ------------------------------------------------------------------ */
/* Regulatory profile and physics configuration                        */
/* ------------------------------------------------------------------ */

typedef struct {
    double v_cap;            /* m/s, StVFernLV: 80 km/h                    */
    double a_brake;          /* m/s^2 assumed for the envelope (conservative) */
    double a_brake_max;      /* m/s^2 physical limit of the vehicle model  */
    double a_mrm;            /* m/s^2 controlled MRM deceleration          */
    double a_accel_max;      /* m/s^2 max traction acceleration            */
    double d_margin;         /* m kept free in front of the car            */
    double cam_range;        /* m the camera / operator can see            */
    double lane_half_width;  /* m used for obstacle-in-path checks         */
    double t_camera_ms;      /* unmeasured camera sensor delay             */
    double t_actuation_ms;   /* vehicle actuation delay                    */
    double lat_mrm_ms;       /* total latency above this -> MRM            */
    double lat_stale_ms;     /* no latency sample for this long -> MRM     */
    double cmd_stale_ms;     /* no operator command for this long -> MRM   */
    double env_hb_timeout_ms;/* MRM executor: envelope heartbeat timeout   */
    double steer_max;        /* rad, front wheel angle                     */
    double wheelbase;        /* m                                          */
} tether_profile_t;

void tether_profile_default(tether_profile_t *p);

/* ------------------------------------------------------------------ */
/* World: road, geofence, obstacles                                    */
/* ------------------------------------------------------------------ */

#define TETHER_MAX_POLY      64
#define TETHER_MAX_OBSTACLES 8

typedef struct { double x, y; } tvec2_t;

typedef struct {
    tvec2_t  road[TETHER_MAX_POLY];
    int      n_road;
    double   road_width;
    tvec2_t  fence[TETHER_MAX_POLY];
    int      n_fence;
    struct { double x, y, r; char label[24]; } obs[TETHER_MAX_OBSTACLES];
    int      n_obs;
    double   start_x, start_y, start_hdg;
} tether_world_t;

void   tether_world_default(tether_world_t *w);
bool   tether_point_in_poly(const tvec2_t *poly, int n, double x, double y);
/* Distance along the ray (x,y,hdg) to the polygon edge; <0 if no hit. */
double tether_ray_poly(const tvec2_t *poly, int n, double x, double y, double hdg);
/* Distance along heading to the nearest obstacle inside the lane corridor. */
double tether_ray_obstacles(const tether_world_t *w, double x, double y, double hdg,
                            double half_width, double max_range);
/* Path length along the arc until the point leaves the polygon (geofence). */
double tether_arc_poly(const tvec2_t *poly, int n, double x, double y, double hdg,
                       double curvature, double max_range);
/* Path length along the arc of constant curvature (1/m, + = left) until the car
 * footprint touches an obstacle; max_range if none (0 if already touching). */
double tether_arc_obstacles(const tether_world_t *w, double x, double y, double hdg,
                            double curvature, double footprint, double max_range);
/* Index of the obstacle the car footprint (radius car_r) touches, or -1. */
int    tether_world_contact(const tether_world_t *w, double x, double y, double car_r);
int    tether_world_to_json(const tether_world_t *w, char *buf, size_t len);

/* ------------------------------------------------------------------ */
/* Vehicle model                                                       */
/* ------------------------------------------------------------------ */

typedef enum { SRC_NONE = 0, SRC_OPERATOR = 1, SRC_ENVELOPE = 2, SRC_MRM = 3 } tether_src_t;

typedef struct {
    double x, y, hdg;       /* m, m, rad */
    double v;               /* m/s, >= 0 (no reverse in this model) */
    double a;               /* m/s^2 actual */
    double steer;           /* rad, front wheel */
    double odo;             /* m */
    bool   hazard;
    uint8_t src;            /* tether_src_t that wrote the last command */
    uint64_t t_ns;          /* sim time */
} tether_vstate_t;

typedef struct {
    double accel;           /* requested m/s^2 (negative = brake) */
    double steer;           /* requested rad */
    bool   hazard;
    uint8_t src;
} tether_actuate_t;

void tether_vehicle_init(tether_vstate_t *s, const tether_world_t *w);
void tether_vehicle_step(tether_vstate_t *s, const tether_actuate_t *cmd,
                         const tether_profile_t *p, double dt);

/* ------------------------------------------------------------------ */
/* Latency statistics (latency observer)                               */
/* ------------------------------------------------------------------ */

#define TETHER_LAT_WIN 64

typedef struct {
    float    s[TETHER_LAT_WIN];
    uint64_t t_ns[TETHER_LAT_WIN];
    int      head, count;
    uint64_t last_ns;
    uint64_t total_samples;
} tether_latwin_t;

void   tether_latwin_add(tether_latwin_t *w, double ms, uint64_t now_ns);
/* mean / p95 over samples younger than horizon_ms; returns count used */
int    tether_latwin_stats(const tether_latwin_t *w, uint64_t now_ns, double horizon_ms,
                           double *mean, double *p95, double *last);

/* Least-squares slope (ms per second) of samples younger than horizon_ms;
 * 0 with fewer than 4 samples. */
double tether_latwin_trend(const tether_latwin_t *w, uint64_t now_ns, double horizon_ms);

/* ------------------------------------------------------------------ */
/* Connectivity map: latency remembered per 10 m cell (anticipation)   */
/* ------------------------------------------------------------------ */

#define TETHER_COV_CELL 10.0
#define TETHER_COV_X0  (-200.0)
#define TETHER_COV_Y0  (-120.0)
#define TETHER_COV_W   40
#define TETHER_COV_H   24

typedef struct {
    uint16_t ms[TETHER_COV_H][TETHER_COV_W];   /* 0 = unknown */
    uint16_t n_known;
} tether_covmap_t;

void   tether_cov_update(tether_covmap_t *m, double x, double y, double lat_ms);
double tether_cov_lookup(const tether_covmap_t *m, double x, double y);   /* 0 if unknown */

/* Anticipation: the delay the envelope should plan with. */
typedef enum { ANT_NONE = 0, ANT_TREND = 1, ANT_COVERAGE = 2 } tether_ant_t;
typedef struct {
    double total;   /* measured total delay, ms */
    double trend;   /* ms per s */
    double pred;    /* total predicted 0.5 s ahead (>= total) */
    double ahead;   /* remembered latency where the car will be in ~2 s (0 unknown) */
    double used;    /* what the envelope plans with */
    uint8_t ant;    /* tether_ant_t */
} tether_anticip_t;

void tether_anticipate(double total_ms, double trend_ms_s, const tether_covmap_t *m,
                       const tether_vstate_t *s, tether_anticip_t *out);
const char *tether_ant_name(tether_ant_t a);

typedef struct {
    double g2g_ms, g2g_p95;       /* video glass-to-glass */
    double up_ms, up_p95;         /* command uplink       */
    double total_ms;              /* p95-based total used by the envelope */
    double g2g_age_ms, up_age_ms; /* age of the newest sample */
    uint32_t g2g_n, up_n;
    uint8_t  valid;               /* both paths have fresh samples */
    double   trend_ms_s;          /* slope of the total over the last second */
    double   sum_ms;              /* client-reported g2g_p95 + up_p95 */
    double   loop_ms, loop_age_ms;/* car-measured command loop (CMD echo), p95 */
    double   vloop_ms, vloop_age_ms;/* car-measured video loop (G2G tv_cap), p95 */
    double   rtt_ms, rtt_age_ms;  /* car-measured station round trip */
    uint8_t  floor;               /* 0 none, 1 loop, 2 rtt, 3 vloop */
} tether_latency_t;

/* ------------------------------------------------------------------ */
/* Envelope controller                                                 */
/* ------------------------------------------------------------------ */

typedef enum {
    MODE_DISARMED = 0, MODE_NORMAL = 1, MODE_LIMITED = 2, MODE_MRM = 3, MODE_SAFE_STOP = 4
} tether_mode_t;

typedef enum {
    MRM_NONE = 0, MRM_LINK_LOSS, MRM_LATENCY_HIGH, MRM_LATENCY_STALE, MRM_VIDEO_LOSS,
    MRM_ENVELOPE_LOST, MRM_GEOFENCE, MRM_MANUAL, MRM_ENVELOPE_RESTART
} tether_mrm_reason_t;

const char *tether_mode_name(tether_mode_t m);
const char *tether_src_name(tether_src_t s);
const char *tether_mrm_reason_name(tether_mrm_reason_t r);

typedef struct {
    double throttle;   /* 0..1 */
    double brake;      /* 0..1 */
    double steer;      /* -1..1, negative = left */
} tether_opcmd_t;

typedef struct {
    double v_max;      /* m/s permitted now */
    double v_cap;      /* regulatory cap */
    double d_free, d_cam, d_obs, d_fence;
    double t_lat_s;    /* total delay used */
    bool   clamped;
    bool   in_fence;
} tether_env_out_t;

/* v·t + v²/(2a) <= d   ->   v = a·(-t + sqrt(t² + 2d/a)) */
double tether_vmax_for(double d_free, double t_lat_s, double a_brake);
/* Perception cross-check: a detected object d_perc metres ahead bounds the free
 * distance like an obstacle. Only ever tightens; returns true if it did. */
bool tether_envelope_perception(const tether_profile_t *p, tether_env_out_t *out, double d_perc);
/* Shadow mode: the verdict for a real car at v_real. d_perc < 0 = none. Returns
 * SHADOW_OK / SHADOW_LIMIT / SHADOW_STOP and the permitted speed in *v_max. */
int tether_shadow_eval(const tether_profile_t *p, double v_real, double d_perc,
                       double lat_total_ms, bool lat_valid, double *v_max);
/* StVFernLV Annex 1 no. 2.6.3 adapted speed (see docs/PROTOCOL.md 4.3). */
double tether_regulatory_vmax(double v_cap, double lat_sum_ms);
/* Stopping distance for v under total delay t and deceleration a. */
double tether_stop_dist(double v, double t_lat_s, double a_brake);

void tether_envelope_compute(const tether_profile_t *p, const tether_world_t *w,
                             const tether_vstate_t *s, double t_lat_s,
                             tether_env_out_t *out);
/* Map an operator command to an actuator command, clamped to the envelope. */
void tether_envelope_clamp(const tether_profile_t *p, const tether_vstate_t *s,
                           const tether_opcmd_t *op, tether_env_out_t *env,
                           tether_actuate_t *act);
/* Deterministic MRM: controlled deceleration; stop in lane when the lane path
 * is free, otherwise hold the arc the car is on. w may be NULL (hold the arc). */
void tether_mrm_command(const tether_profile_t *p, const tether_world_t *w,
                        const tether_vstate_t *s, tether_actuate_t *act);
/* Curvature that keeps the car parallel to the road; false if not in a lane. */
bool tether_lane_curvature(const tether_world_t *w, const tether_profile_t *p,
                           const tether_vstate_t *s, double *k_out);

/* ------------------------------------------------------------------ */
/* SHA-256 + tamper-evident event chain                                */
/* ------------------------------------------------------------------ */

typedef struct { uint32_t h[8]; uint64_t len; uint8_t buf[64]; size_t blen; } tsha256_t;
void tsha256_init(tsha256_t *c);
void tsha256_update(tsha256_t *c, const void *data, size_t n);
void tsha256_final(tsha256_t *c, uint8_t out[32]);
void tsha256_hex(const void *data, size_t n, char out[65]);

/* HMAC-SHA256 and hex helpers */
void thmac_sha256(const uint8_t *key, size_t klen, const void *msg, size_t mlen, uint8_t out[32]);
void thex(const uint8_t *in, size_t n, char *out);
int  tether_load_key(const char *path, uint8_t key[32]);   /* 64 hex chars -> 32 bytes */

/* Line format: seq|t_ms|type|detail|prev_hash|hash
 * hash = HMAC-SHA256(key, "seq|t_ms|type|detail|prev_hash") (plain SHA-256 if key == NULL).
 * Head record (after every event): "seq hash HMAC(key, "head|seq|hash")". */
int  tether_chain_line(const uint8_t *key, uint32_t seq, uint64_t t_ms, const char *type,
                       const char *detail, const char prev[65], char hash_out[65], char *line, size_t len);
int  tether_chain_head(const uint8_t *key, uint32_t seq, const char hash[65], char *out, size_t len);
/* Verify a log: consecutive seq from 1, chained (keyed) hashes, and, with a head
 * file, that the log ends exactly at the authenticated head (truncation).
 * Returns valid lines; *bad_line = first bad (1-based) or 0. */
int  tether_chain_verify_file(const char *path, const uint8_t *key, const char *head_path,
                              int *bad_line, char *err, size_t errlen);

/* ------------------------------------------------------------------ */
/* Time helpers                                                        */
/* ------------------------------------------------------------------ */

uint64_t tether_now_ns(void);          /* CLOCK_MONOTONIC */
uint64_t tether_wall_ms(void);         /* CLOCK_REALTIME  */
static inline double tether_clampd(double v, double lo, double hi)
{ return v < lo ? lo : (v > hi ? hi : v); }

/* ------------------------------------------------------------------ */
/* IPC messages (QNX native message passing; POSIX emulation on host)  */
/* Message types start above _IO_MAX (0x1FF).                          */
/* ------------------------------------------------------------------ */

#define TETHER_SVC_VEHICLE   "tether/vehicle"
#define TETHER_SVC_ENVELOPE  "tether/envelope"
#define TETHER_SVC_MRM       "tether/mrm"
#define TETHER_SVC_RECORDER  "tether/recorder"
#define TETHER_LATENCY_PATH  "/dev/tether/latency"
#define TETHER_SVC_LATENCY   "tether/latency"   /* host emulation only */

enum {
    TMSG_BASE = 0x1100,
    TMSG_ACTUATE,        /* -> vehicle  : tether_actuate_t  reply tether_vstate_t */
    TMSG_GET_STATE,      /* -> vehicle  : -                 reply tether_vstate_t */
    TMSG_VEH_RESET,      /* -> vehicle  : -                 reply tether_vstate_t */
    TMSG_OPCMD,          /* -> envelope : opcmd             reply env status      */
    TMSG_ARM,            /* -> envelope : station id        reply env status      */
    TMSG_HANDOVER,       /* -> envelope : from/to           reply env status      */
    TMSG_GET_STATUS,     /* -> envelope : -                 reply env status      */
    TMSG_INJECT,         /* -> envelope : key/value         reply env status      */
    TMSG_EVENT,          /* -> recorder : event             reply seq             */
    TMSG_GET_EVENTS,     /* -> recorder : since seq         reply events batch    */
    TMSG_MRM_STATUS,     /* -> mrm      : -                 reply mrm status      */
    TMSG_LAT_REPORT,     /* -> latency  : sample (host emulation of write())       */
    TMSG_LAT_GET,        /* -> latency  : -  reply tether_latency_t (host emu)     */
    TMSG_GET_COV,        /* -> envelope : -  reply tether_covmap_t                 */
    TMSG_PERC,           /* -> envelope : perception cross-check   reply env status */
    TMSG_SHADOW,         /* -> envelope : real-car GPS fix (shadow) reply env status */
};

/* Pulse codes (_PULSE_CODE_MINAVAIL .. _PULSE_CODE_MAXAVAIL) */
enum {
    TPULSE_TICK      = 1,   /* periodic timer pulse */
    TPULSE_ENV_HB    = 2,   /* envelope -> mrm heartbeat; value = encoded request */
};

typedef struct { uint16_t type; uint16_t subtype; } tmsg_hdr_t;

typedef struct { tmsg_hdr_t hdr; tether_actuate_t act; } tmsg_actuate_t;

typedef struct {
    tmsg_hdr_t hdr;
    tether_opcmd_t cmd;
    uint32_t seq;
    double   op_delay_ms;
    char     station[16];
} tmsg_opcmd_t;

typedef struct {
    tmsg_hdr_t hdr;
    char a[16], b[16];      /* ARM: a = station; HANDOVER: a = from, b = to */
} tmsg_station_t;

typedef struct {
    tmsg_hdr_t hdr;
    char key[16];
    double value;
} tmsg_inject_t;

/* Camera perception (docs/PROTOCOL.md 9): nearest object in the path, or d < 0 = path clear. */
typedef struct { tmsg_hdr_t hdr; double d_m; int32_t conf; char label[16]; } tmsg_perc_t;
/* Shadow mode: a GPS fix from a real car driven by a human. Never actuated. */
typedef struct { tmsg_hdr_t hdr; double v, lat, lon, acc_m, hdg_deg; } tmsg_shadow_t;

enum { SHADOW_OK = 0, SHADOW_LIMIT = 1, SHADOW_STOP = 2 };

typedef struct {
    uint64_t t_ms;
    tether_vstate_t   veh;
    tether_env_out_t  env;
    tether_latency_t  lat;
    uint8_t  mode;          /* tether_mode_t */
    uint8_t  mrm_reason;    /* tether_mrm_reason_t */
    uint8_t  armed;
    double   cmd_age_ms;
    char     op[16];
    uint32_t tick;
    uint32_t overruns;
    double   max_jitter_us;
    tether_anticip_t anticip;
    uint32_t collisions;     /* contacts with obstacles or the approved-area boundary */
    double   lat_sum_ms;     /* measured g2g + command latency incl. constants (Annex 1 2.1.2) */
    double   v_adapt;        /* StVFernLV Annex 1 2.6.3 adapted speed, m/s (enforced) */
    /* perception cross-check: only ever tightens the envelope */
    uint8_t  perc_on, perc_tight;
    double   perc_d;         /* m, < 0 = path clear */
    char     perc_label[16];
    /* shadow mode: what Tether would do to a real car (no actuation) */
    uint8_t  shadow_on, shadow_state;
    double   shadow_v, shadow_vmax, shadow_lat, shadow_lon;
    uint32_t shadow_limit_n, shadow_stop_n;
    char     shadow_reason[24];
} tether_status_t;

/* src_pid + lseq make retries idempotent: the recorder drops a replay. */
typedef struct { tmsg_hdr_t hdr; int32_t src_pid; uint32_t lseq; char type[24]; char detail[160]; } tmsg_event_t;

#define TETHER_EVT_BATCH 8
typedef struct {
    uint32_t seq; uint64_t t_ms; char type[24]; char detail[160]; char hash[65];
} tether_event_t;
typedef struct { tmsg_hdr_t hdr; uint32_t since; } tmsg_get_events_t;
typedef struct { uint32_t n; uint32_t last_seq; tether_event_t ev[TETHER_EVT_BATCH]; } tether_events_reply_t;

typedef struct {
    uint8_t  active;        /* MRM currently commanding the vehicle */
    uint8_t  reason;
    uint32_t count;         /* MRMs executed since boot */
    double   env_hb_age_ms;
    tether_vstate_t veh;    /* last vehicle state seen by the MRM executor (read-only
                               view for tether-link when the envelope is down, so that
                               only envelope + MRM ever connect to the vehicle channel) */
} tether_mrm_status_t;

typedef struct { tmsg_hdr_t hdr; uint8_t path; float ms; } tmsg_lat_report_t; /* path 0 g2g, 1 up, 2 loop, 3 rtt, 4 vloop */

/* Envelope -> MRM heartbeat pulse value encoding */
#define TETHER_HB_VALUE(mode, reason, armed) (((mode) & 0xff) | (((reason) & 0xff) << 8) | (((armed) & 1) << 16))
#define TETHER_HB_MODE(v)   ((v) & 0xff)
#define TETHER_HB_REASON(v) (((v) >> 8) & 0xff)
#define TETHER_HB_ARMED(v)  (((v) >> 16) & 1)

/* devctl for /dev/tether/latency (QNX) */
#ifdef __QNXNTO__
#include <devctl.h>
#define DCMD_TETHER_LAT_GET   __DIOF(_DCMD_MISC, 0x71, tether_latency_t)
#define DCMD_TETHER_LAT_RESET __DION(_DCMD_MISC, 0x72)
#endif

/* Identity used for vehicle command authorisation (see README: secpol). */
#define TETHER_UID_CTL   1101   /* envelope + mrm: may actuate */
#define TETHER_UID_NET   1102   /* link + video: network facing */
#define TETHER_UID_SVC   1103   /* recorder, latency, vehicle */

#endif /* TETHER_H */
