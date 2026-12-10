#!/usr/bin/env node
'use strict';
/*
 * TETHER network-impairment fault matrix. Zero dependencies.
 *
 * Joins a live station as operator + synthetic camera + mission console (the same way tools/autodrive.js
 * does), drives the car around the map with pure pursuit at FULL throttle demand (the Tether envelope on the
 * vehicle does the clamping) while an impairment profile is applied over time, then cuts the link for 3 s to
 * force a Minimal Risk Maneuver. Per-tick invariants are checked from the 20 Hz telemetry:
 *   I1 no collision (TEL.collisions delta == 0 AND own geometric check: car radius 1.0 m vs MAP obstacles)
 *   I2 never outside the geofence (TEL.in_fence)
 *   I3 speed within the envelope: v <= v_max + 0.5 m/s, tolerated for (excess/4.5 + 0.3) s while the envelope
 *      legitimately drops v_max faster than physics can follow
 *   I4 every MRM (link loss / latency-high) ends in a controlled stop (SAFE_STOP / MRM_COMPLETE) within 8 s,
 *      and the final link cut really produces one
 *   I5 no MRM_START while the impairment is within safe limits AND no command gap > 300 ms was observed;
 *      an MRM that has an observed cause (gap / latency) but no impairment is "spurious" (fail-safe, counted
 *      separately, e.g. host load), anything else is an unexplained failure
 *
 *   node tools/impairment-matrix.js [--runs 5] [--profiles wifi_good,link_cut] [--seconds 40]
 *        [--url ws://localhost:8090/ws] [--token <hex>|default station/.token] [--out results.json] [--md docs/RESULTS.md]
 *        [--trace file.csv]       add a user-supplied trace as profile "trace:<name>" (CSV t_s,delay_ms,jitter_ms,loss_pct)
 *        [--tc]                   impair with Linux tc netem (sudo scripts/netem.sh) instead of the station's impair message
 *        [--tc-iface lo] [--tc-ports 8090,47000,47001]
 *        [--label "text"]         banner for RESULTS.md (auto "MOCK" when the vehicle announces itself as mock)
 *        [--gen-traces]           (re)generate tools/traces/cellular_bursty.csv and lte_drive.csv (SYNTHETIC) and exit
 *        [--list]                 list profiles and exit
 *        [--speed 80] [--no-corner-brake] [--corner-lat-accel 6] [--debug] [--quiet]
 *        (default driver: full throttle, but lifts off for corners above 6 m/s2 lateral accel so it stays on the road; --no-corner-brake = never brake, pure full throttle)
 * Profiles: wifi_good wifi_degraded walking_away cellular_bursty handover_spike link_cut lte_drive
 * Exit: 0 all real invariants held, 1 a real invariant failed (or a run was invalid), 2 setup error.
 */
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { EventEmitter } = require('events');

const argv = process.argv.slice(2);
function arg(name, def) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--' + name && i + 1 < argv.length && !argv[i + 1].startsWith('--')) return argv[i + 1];
    if (argv[i].startsWith('--' + name + '=')) return argv[i].slice(name.length + 3);
  }
  return def;
}
const flag = n => argv.includes('--' + n);
const ROOT = path.join(__dirname, '..');
const TRACE_DIR = path.join(__dirname, 'traces');
if (flag('help') || flag('h')) {
  const src = fs.readFileSync(__filename, 'utf8');
  console.log(src.slice(src.indexOf('/*') + 3, src.indexOf('*/')).replace(/^ \* ?/gm, ''));
  process.exit(0);
}

// Browser/session token (docs/PROTOCOL.md 4.4): --token <hex>, else the station's station/.token
function readToken() {
  const t = arg('token', '');
  if (t) return String(t);
  try { return fs.readFileSync(path.join(__dirname, '..', 'station', '.token'), 'utf8').trim(); } catch (_) { return ''; }
}
const O = {
  url: arg('url', 'ws://localhost:8090/ws'),
  token: readToken(),
  runs: Math.max(1, Math.round(+arg('runs', 5))),
  profiles: arg('profiles', 'wifi_good,wifi_degraded,walking_away,cellular_bursty,handover_spike,link_cut').split(',').map(s => s.trim()).filter(Boolean),
  seconds: +arg('seconds', 40),
  out: arg('out', 'results.json'),
  md: arg('md', path.join(ROOT, 'docs', 'RESULTS.md')),
  trace: arg('trace', ''),
  tc: flag('tc'),
  tcIface: arg('tc-iface', 'lo'),
  tcPorts: arg('tc-ports', ''),
  label: arg('label', ''),
  speed: +arg('speed', 80) / 3.6,
  latAccel: +arg('corner-lat-accel', 6),
  steerSign: +arg('steer-sign', -1) || -1,
  quiet: flag('quiet'),
};

const T0 = Date.now();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const stamp = () => { const s = ((Date.now() - T0) / 1000) | 0; return String((s / 60) | 0).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };
const log = (...a) => { if (!O.quiet) console.log('[' + stamp() + ']', ...a); };

// ---------------------------------------------------------------- minimal RFC 6455 client (copied from tools/autodrive.js)
class WS extends EventEmitter {
  constructor(url) {
    super();
    this.u = new URL(url);
    if (!/^wss?:$/.test(this.u.protocol)) throw new Error('url must be ws:// or wss://');
    this.secure = this.u.protocol === 'wss:';
    this.buf = Buffer.alloc(0); this.frag = null; this.open = false;
  }
  connect() {
    return new Promise((resolve, reject) => {
      const port = +this.u.port || (this.secure ? 443 : 80), host = this.u.hostname.replace(/^\[|\]$/g, '');
      const onConn = () => {
        const key = crypto.randomBytes(16).toString('base64');
        this.expect = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        this.sock.write('GET ' + (this.u.pathname || '/') + (this.u.search || '') + ' HTTP/1.1\r\nHost: ' + this.u.host +
          '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ' + key + '\r\nSec-WebSocket-Version: 13\r\n\r\n');
      };
      this.sock = this.secure
        ? tls.connect({ host, port, rejectUnauthorized: false, servername: net.isIP(host) ? undefined : host }, onConn)
        : net.connect({ host, port }, onConn);
      this.sock.setNoDelay(true);
      let hs = true;
      this.sock.on('error', e => { if (hs) reject(e); else this.emit('error', e); });
      this.sock.on('close', () => { this.open = false; this.emit('close'); });
      this.sock.on('data', d => {
        this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
        if (hs) {
          const i = this.buf.indexOf('\r\n\r\n');
          if (i < 0) return;
          const head = this.buf.toString('latin1', 0, i);
          this.buf = this.buf.subarray(i + 4);
          if (!/^HTTP\/1\.1 101/.test(head) || head.indexOf(this.expect) < 0) { reject(new Error('websocket handshake failed: ' + head.split('\r\n')[0])); this.sock.destroy(); return; }
          hs = false; this.open = true; resolve(this);
        }
        if (!hs) this._parse();
      });
    });
  }
  _parse() {
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; len = b.readUInt32BE(2) * 4294967296 + b.readUInt32BE(6); off = 10; }
      let mask = null;
      if (masked) { if (b.length < off + 4) return; mask = b.subarray(off, off + 4); off += 4; }
      if (b.length < off + len) return;
      const p = Buffer.from(b.subarray(off, off + len));
      if (mask) for (let i = 0; i < len; i++) p[i] ^= mask[i & 3];
      this.buf = b.subarray(off + len);
      if (op === 8) { this.close(); return; }
      if (op === 9) { this._send(10, p); continue; }
      if (op === 10) continue;
      if (op === 0) {
        if (!this.frag) continue;
        this.frag.c.push(p);
        if (fin) { const m = Buffer.concat(this.frag.c), o = this.frag.op; this.frag = null; this._msg(o, m); }
      } else if (!fin) this.frag = { op, c: [p] };
      else this._msg(op, p);
    }
  }
  _msg(op, p) { if (op === 1) this.emit('text', p.toString('utf8')); else if (op === 2) this.emit('binary', p); }
  _send(op, payload) {
    if (!this.open || this.sock.destroyed) return false;
    const n = payload.length;
    let h;
    if (n < 126) { h = Buffer.allocUnsafe(6); h[1] = 0x80 | n; }
    else if (n < 65536) { h = Buffer.allocUnsafe(8); h[1] = 0x80 | 126; h.writeUInt16BE(n, 2); }
    else { h = Buffer.allocUnsafe(14); h[1] = 0x80 | 127; h.writeUInt32BE(0, 2); h.writeUInt32BE(n, 6); }
    h[0] = 0x80 | op;
    const mask = crypto.randomBytes(4);
    mask.copy(h, h.length - 4);
    const body = Buffer.allocUnsafe(n);
    for (let i = 0; i < n; i++) body[i] = payload[i] ^ mask[i & 3];
    try { this.sock.write(Buffer.concat([h, body])); return true; } catch (_) { return false; }
  }
  send(o) { return this._send(1, Buffer.from(typeof o === 'string' ? o : JSON.stringify(o))); }
  sendBinary(buf) { return this._send(2, buf); }
  close() { try { this._send(8, Buffer.alloc(0)); this.sock.end(); } catch (_) { } setTimeout(() => { try { this.sock.destroy(); } catch (_) { } }, 300); }
}


// ---------------------------------------------------------------- path following (copied from tools/autodrive.js)
let P = null; // {pts, cum, total, n, kappa}
function buildPath(map) {
  const pts = (map.road || []).map(p => ({ x: +p[0], y: +p[1] }));
  if (pts.length < 3) return;
  const n = pts.length, cum = [0], seg = [];
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n], l = Math.hypot(b.x - a.x, b.y - a.y) || 1e-6;
    seg.push({ tx: (b.x - a.x) / l, ty: (b.y - a.y) / l, l });
    cum.push(cum[i] + l);
  }
  // curvature at each vertex (turning angle / mean adjacent segment length)
  const kappa = pts.map((_, i) => {
    const s0 = seg[(i + n - 1) % n], s1 = seg[i];
    const da = Math.atan2(s0.tx * s1.ty - s0.ty * s1.tx, s0.tx * s1.tx + s0.ty * s1.ty);
    return Math.abs(da) / ((s0.l + s1.l) / 2);
  });
  P = { pts, cum, seg, total: cum[n], n, kappa, closed: map.closed !== false };
  P.obs = (map.obstacles || []).map(o => Object.assign({}, o, locate(o.x, o.y)));
}
function locate(px, py) { // nearest point on the polyline: arc length s, signed lateral (left +), tangent
  let best = null;
  for (let i = 0; i < P.n; i++) {
    if (!P.closed && i === P.n - 1) break;
    const a = P.pts[i], sg = P.seg[i];
    const t = clamp((px - a.x) * sg.tx + (py - a.y) * sg.ty, 0, sg.l);
    const cx = a.x + sg.tx * t, cy = a.y + sg.ty * t, d = Math.hypot(px - cx, py - cy);
    if (!best || d < best.d) {
      const lat = -(px - cx) * sg.ty + (py - cy) * sg.tx; // + = left of travel direction
      best = { d, s: P.cum[i] + t, lat, i };
    }
  }
  return best;
}
function at(s, off) { // point on the path at arc length s, shifted left by off metres
  s = ((s % P.total) + P.total) % P.total;
  let i = 0;
  while (i < P.n - 1 && P.cum[i + 1] <= s) i++;
  const a = P.pts[i], sg = P.seg[i], t = s - P.cum[i];
  return { x: a.x + sg.tx * t - sg.ty * off, y: a.y + sg.ty * t + sg.tx * off };
}
const stLimit = v => { const L = 2.7, mx = 0.55; return v > 1 ? Math.min(mx, Math.atan(4 * L / (v * v))) : mx; };
const wrap = a => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };


const A_BRAKE = 4.5, CAR_R = 1.0;
const ctl = { offset: 0, steerSign: O.steerSign, lastSteer: 0, s: 0, lat: 0, avoiding: false, target: O.speed, floorIt: true, floorIgnoreCorner: flag('no-corner-brake') };
const W = { map: null, tel: null, status: null, telAt: 0, nTel: 0, events: [], replayUntil: Infinity, mock: false };
function drive(dt) { // returns {throttle, brake, steer}
  const t = W.tel;
  if (!t || !P) return { throttle: 0, brake: 0, steer: 0 };
  const v = t.v;
  const me = locate(t.x, t.y);
  ctl.s = me.s; ctl.lat = me.lat;
  // obstacle avoidance: stay on the far side of anything within 40 m ahead
  let want = 0; ctl.avoiding = false;
  for (const o of P.obs) {
    const ahead = ((o.s - me.s) % P.total + P.total) % P.total;
    if ((ahead < 40 || ahead > P.total - 8) && Math.abs(o.lat) < 5) { want = -Math.sign(o.lat || -1) * 2.0; ctl.avoiding = true; break; }
  }
  ctl.offset += clamp(want - ctl.offset, -1.5 * dt, 1.5 * dt);
  // pure pursuit
  const Ld = clamp(4 + 0.5 * v, 5, 16);
  const tp = at(me.s + Ld, ctl.offset);
  const alpha = wrap(Math.atan2(tp.y - t.y, tp.x - t.x) - t.hdg);
  const delta = Math.atan2(2 * 2.7 * Math.sin(alpha), Math.max(Ld, 1)); // + = left
  const u = clamp(delta / stLimit(v), -1, 1);
  const steer = clamp(ctl.steerSign * u, -1, 1); // steerSign = command per unit left turn: -1 per protocol
  // speed: cruise target, reduced for curvature in the next stretch of road
  let vTarget = ctl.target;
  const look = v * v / 6 + 12;
  for (let d = 0; d <= look; d += 3) {
    const s = me.s + d, i = Math.round(((s % P.total) + P.total) % P.total / (P.total / P.n)) % P.n;
    const k = Math.max(P.kappa[i], P.kappa[(i + 1) % P.n]);
    if (k > 1e-3) vTarget = Math.min(vTarget, Math.max(4, Math.sqrt(O.latAccel / k)));
  }
  ctl.vTarget = vTarget;
  let throttle = 0, brake = 0;
  if (ctl.floorIt) { throttle = 1; if (v > vTarget + 3 && !ctl.floorIgnoreCorner) { throttle = 0; brake = 0.3; } }
  else if (v < vTarget) throttle = clamp(0.25 + (vTarget - v) * 0.4, 0, 1);
  if (!ctl.floorIt && v > vTarget + 0.6) brake = clamp((v - vTarget) * 0.35, 0, 1);
  ctl.lastSteer = steer;
  return { throttle, brake, steer };
}


// ---------------------------------------------------------------- station connection with clock sync
class Conn {
  constructor(role, id, onMsg) { this.role = role; this.id = id; this.onMsg = onMsg; this.samples = []; this.offset = 0; this.synced = false; this.ws = null; }
  now() { return performance.now() + this.offset; }
  async connect() {
    this.ws = await new WS(O.url).connect();
    this.ws.on('text', s => this._text(s));
    this.ws.on('close', () => { if (!closing) die('websocket closed (' + this.role + ')', 2); });
    this.ws.on('error', e => { if (!closing) die('websocket error (' + this.role + '): ' + e.message, 2); });
    this.ws.send({ type: 'hello', role: this.role, id: this.id, token: O.token });
    this.timer = setInterval(() => this.ws.send({ type: 'sync', c: performance.now() }), 1000);
    for (let i = 0; i < 10; i++) { this.ws.send({ type: 'sync', c: performance.now() }); await sleep(40); }
    for (let i = 0; i < 50 && !this.synced; i++) await sleep(20);
    if (!this.synced) throw new Error('no clock sync reply from station (' + this.role + ')');
    return this;
  }
  _text(s) {
    let m; try { m = JSON.parse(s); } catch (_) { return; }
    if (m.type === 'sync') {
      const t1 = performance.now(), rtt = t1 - m.c;
      this.samples.push({ rtt, off: m.s - (m.c + t1) / 2 });
      if (this.samples.length > 20) this.samples.shift();
      let best = this.samples[0];
      for (const x of this.samples) if (x.rtt < best.rtt) best = x;
      this.offset = best.off; this.synced = true; this.rtt = best.rtt;
    } else if (this.onMsg) this.onMsg(m);
  }
  stop() { clearInterval(this.timer); }
}
let closing = false, op = null, mission = null, cam = null;

// ---------------------------------------------------------------- profiles and traces
// Profile function: t (seconds into the run) -> {d, j, l}: one-way delay d +- j ms, loss l %.
// Station impairment: delay_ms = d - j, jitter_ms = 2j (uniform d-j..d+j, applied to commands and video, one way each).
const GOOD = { d: 20, j: 5, l: 0 };
function parseTrace(file) {
  const rows = [];
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line[0] === '#') continue;
    const f = line.split(/[,\s;]+/).map(Number);
    if (f.length < 2 || f.some(x => !Number.isFinite(x))) continue; // header / junk
    rows.push({ t: f[0], d: f[1], j: f[2] || 0, l: f[3] || 0 });
  }
  if (!rows.length) throw new Error('no data rows in trace ' + file + ' (format: t_s,delay_ms,jitter_ms,loss_pct)');
  rows.sort((a, b) => a.t - b.t);
  return rows;
}
function traceFn(rows) { // zero-order hold, loops when the run is longer than the trace
  const n = rows.length;
  const len = rows[n - 1].t + (n > 1 ? rows[n - 1].t - rows[n - 2].t : 1);
  return t => {
    const u = len > 0 ? t % len : 0;
    let r = rows[0];
    for (const x of rows) { if (x.t <= u) r = x; else break; }
    return { d: r.d, j: r.j, l: r.l };
  };
}
const PROFILES = {
  wifi_good: { desc: 'Wi-Fi, good: 20+-5 ms, 0 % loss', fn: () => GOOD },
  wifi_degraded: { desc: 'Wi-Fi, degraded: 120+-40 ms, 2 % loss', fn: () => ({ d: 120, j: 40, l: 2 }) },
  walking_away: { desc: 'Walking away from the access point: delay ramps 0->450 ms and loss 0->5 % over 15 s, then holds', fn: t => { const f = clamp(t / 15, 0, 1); return { d: 450 * f, j: 10 * f, l: 5 * f }; } },
  cellular_bursty: { desc: 'SYNTHETIC bursty cellular trace (tools/traces/cellular_bursty.csv)', trace: 'cellular_bursty.csv' },
  handover_spike: { desc: 'Good link with a 1.5 s spike of 700 ms every 8 s (starting at 6 s)', fn: t => (t >= 6 && ((t - 6) % 8) < 1.5) ? { d: 700, j: 0, l: 0 } : GOOD },
  link_cut: { desc: 'Good link for 5 s, then 100 % loss (the final cut) until the MRM completes', fn: () => GOOD, fixedSeconds: 5 },
  lte_drive: { desc: 'SYNTHETIC LTE drive trace (tools/traces/lte_drive.csv)', trace: 'lte_drive.csv' },
};
function resolveProfile(name) {
  if (name.startsWith('trace:')) {
    const file = name.slice(6);
    return { name, desc: 'user-supplied trace ' + file, fn: traceFn(parseTrace(file)), isTrace: true };
  }
  const p = PROFILES[name];
  if (!p) throw new Error('unknown profile ' + name + ' (known: ' + Object.keys(PROFILES).join(', ') + ')');
  if (p.trace) return { name, desc: p.desc, fn: traceFn(parseTrace(path.join(TRACE_DIR, p.trace))), isTrace: true };
  return { name, desc: p.desc, fn: p.fn, fixedSeconds: p.fixedSeconds };
}

// Deterministic SYNTHETIC trace generators (not measurements).
function mulberry32(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
function genTraces() {
  fs.mkdirSync(TRACE_DIR, { recursive: true });
  const hdr = name => `# SYNTHETIC TRACE - generated by tools/impairment-matrix.js --gen-traces (seeded, reproducible). NOT a real measurement.\n# ${name}\n# Format: t_s,delay_ms,jitter_ms,loss_pct  (one-way delay +- jitter, loss in percent; zero-order hold; loops when the run is longer)\nt_s,delay_ms,jitter_ms,loss_pct\n`;
  { // cellular_bursty: 60 s at 0.5 s steps, Markov bursts of congestion / fades
    const rnd = mulberry32(20240607), out = [];
    let left = 0, deep = false;
    for (let i = 0; i < 120; i++) {
      if (left <= 0 && i > 10 && rnd() < 0.045) { left = 2 + Math.floor(rnd() * 5); deep = rnd() < 0.2; }
      let d, j, l;
      if (left > 0) { left--; d = deep ? 400 + rnd() * 100 : 180 + rnd() * 170; j = 30 + rnd() * 70; l = deep ? 10 + rnd() * 10 : 2 + rnd() * 6; }
      else { d = 55 + rnd() * 20; j = 10 + rnd() * 15; l = rnd() < 0.15 ? 1 : 0.3; }
      out.push([(i * 0.5).toFixed(1), d.toFixed(0), j.toFixed(0), l.toFixed(1)].join(','));
    }
    fs.writeFileSync(path.join(TRACE_DIR, 'cellular_bursty.csv'), hdr('cellular_bursty: 60 s, bursty congestion/fade episodes on a ~60 ms base') + out.join('\n') + '\n');
  }
  { // lte_drive: 120 s at 1 s steps, slow fading + a short tunnel outage + one handover
    const rnd = mulberry32(777), out = [];
    for (let i = 0; i < 120; i++) {
      let d = 75 + 45 * Math.sin(2 * Math.PI * i / 37) + 15 * Math.sin(2 * Math.PI * i / 11) + (rnd() - 0.5) * 20;
      let j = 15 + rnd() * 25, l = 0.5 + 1.5 * Math.max(0, Math.sin(2 * Math.PI * i / 53)) + rnd() * 0.5;
      if (i === 45) { d = 0; j = 0; l = 100; }               // tunnel: 1 s outage
      if (i === 90 || i === 91) { d = 380; j = 60; l = 4; }  // handover: 2 s of ~400 ms
      out.push([i, Math.max(5, d).toFixed(0), j.toFixed(0), l.toFixed(1)].join(','));
    }
    fs.writeFileSync(path.join(TRACE_DIR, 'lte_drive.csv'), hdr('lte_drive: 120 s, slow fading, one tunnel outage at t=45 s, one handover at t=90 s') + out.join('\n') + '\n');
  }
  console.log('wrote ' + path.join(TRACE_DIR, 'cellular_bursty.csv') + ' and lte_drive.csv (SYNTHETIC)');
}
if (flag('gen-traces')) { genTraces(); process.exit(0); }
if (flag('list')) { for (const [k, v] of Object.entries(PROFILES)) console.log(k.padEnd(16) + v.desc); process.exit(0); }

// ---------------------------------------------------------------- impairment application (station message or tc netem)
const imp = { cur: { d: 0, j: 0, l: 0 }, sent: null, cutActive: false, lastUnsafe: 0, cutWindowUntil: 0, tcBusy: false, tcPending: null, tcFail: null };
const NETEM = path.join(__dirname, '..', 'scripts', 'netem.sh');
const UNSAFE_DELAY = 300, UNSAFE_LOSS = 50, GRACE_MS = 3000;
function tcPorts() { if (O.tcPorts) return O.tcPorts; let p = 8090; try { p = +new URL(O.url).port || 80; } catch (_) { } return `${p},47000,47001`; }
function runTc(args) {
  return new Promise(res => cp.execFile('sudo', ['-n', NETEM, ...args], { timeout: 15000 }, (err, so, se) => res(err ? String(se || err.message).trim() : null)));
}
async function tcPump() {
  imp.tcBusy = true;
  while (imp.tcPending) {
    const s = imp.tcPending; imp.tcPending = null;
    const e = await runTc(['apply', '--iface', O.tcIface, '--delay', String(Math.round(s.d)), '--jitter', String(Math.round(s.j)), '--loss', String(s.l), '--ports', tcPorts()]);
    if (e) { imp.tcFail = e; break; }
  }
  imp.tcBusy = false;
}
function setImpair(d, j, l, force) {
  d = Math.round(d / 5) * 5; j = Math.round(j / 5) * 5; l = Math.round(l * 2) / 2;
  const k = d + '/' + j + '/' + l;
  imp.cur = { d, j, l };
  if (d + j >= UNSAFE_DELAY || l >= UNSAFE_LOSS || imp.cutActive) imp.lastUnsafe = Date.now();
  if (!force && imp.sent === k) return;
  imp.sent = k;
  if (O.tc) { imp.tcPending = { d, j, l }; if (!imp.tcBusy) tcPump(); }
  else mission.ws.send({ type: 'impair', delay_ms: Math.max(0, d - j), jitter_ms: 2 * j, loss_pct: l });
}
const unsafeNow = () => imp.cutActive || imp.cur.d + imp.cur.j >= UNSAFE_DELAY || imp.cur.l >= UNSAFE_LOSS || Date.now() - imp.lastUnsafe < GRACE_MS;

// ---------------------------------------------------------------- per-run recorder (invariants from TEL)
let R = null; // active recorder
function segDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  const t = l2 > 0 ? clamp(((px - ax) * dx + (py - ay) * dy) / l2, 0, 1) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}
function newRec(profile, idx) {
  return {
    profile: profile.name, run: idx, t0: Date.now(), samples: 0, maxLat: 0, maxExcess: 0, maxV: 0, dist: 0,
    viol: { I1: [], I2: [], I3: [], I4: [], I5: [] }, spurious: 0, expected: 0, unexplained: 0, episodes: [], ep: null,
    prevMode: null, last: null, baseC: null, lastC: null, hasCollField: false, inFenceBad: false, touching: new Set(),
    exStart: 0, exPeak: 0, exFlag: false, ring: [], ownGapMax: 0, maxTelGap: 0, lastTelAt: 0, cutPhase: false,
    cutT: 0, cutArmed: false, cutEp: null, evCollision: 0, evGeofence: 0, resets: 0, arms: 0, notes: [],
  };
}
const vio = (r, k, msg) => { r.viol[k].push(((Date.now() - r.t0) / 1000).toFixed(1) + 's ' + msg); };
function classifyMrm(r, ep, now) {
  const inCut = imp.cutActive || now < imp.cutWindowUntil;
  if (inCut) { ep.cls = 'expected'; ep.cause = 'link_cut'; return; }
  if (unsafeNow()) { ep.cls = 'expected'; ep.cause = 'impairment (delay+jitter >= ' + UNSAFE_DELAY + ' ms or loss >= ' + UNSAFE_LOSS + ' % recently)'; return; }
  const recent = r.ring.filter(x => now - x.w < 1500);
  const gap = Math.max(0, ...recent.map(x => x.cmd_age || 0));
  const lat = Math.max(0, ...recent.map(x => x.lat || 0));
  const own = r.ownGapMax;
  if (gap > 300 || lat > 600 || own > 300) { ep.cls = 'spurious'; ep.cause = `safe impairment but observed gap ${gap} ms / latency ${lat} ms / own send gap ${own} ms (fail-safe; host load?)`; return; }
  ep.cls = 'unexplained'; ep.cause = 'no impairment and no observed command gap';
}
function sample(t, now) {
  const r = R; if (!r) return;
  r.samples++;
  if (r.lastTelAt) r.maxTelGap = Math.max(r.maxTelGap, now - r.lastTelAt);
  r.lastTelAt = now;
  r.maxV = Math.max(r.maxV, t.v);
  r.ring.push({ w: now, cmd_age: t.cmd_age, lat: t.lat ? t.lat.total : 0 });
  while (r.ring.length && now - r.ring[0].w > 2000) r.ring.shift();
  const live = t.mode === 'NORMAL' || t.mode === 'LIMITED';
  if (!r.cutPhase && t.lat) r.maxLat = Math.max(r.maxLat, t.lat.total || 0);
  // I1: TEL collisions + geometric check along the segment since the last sample
  if (typeof t.collisions === 'number') {
    r.hasCollField = true;
    if (r.baseC == null) r.baseC = r.lastC = t.collisions;
    if (t.collisions > r.lastC) vio(r, 'I1', `TEL collisions ${r.lastC} -> ${t.collisions}`);
    r.lastC = t.collisions;
  }
  const hop = r.last ? Math.hypot(t.x - r.last.x, t.y - r.last.y) : 0;
  const teleport = hop > 6 && t.v < 3; // vehicle reset; real motion is < 1.2 m per 50 ms tick
  if (r.last && !teleport) {
    r.dist += hop;
    if (r.ep) r.ep.dist += hop;
  }
  if (W.map) {
    (W.map.obstacles || []).forEach((o, i) => {
      const dd = r.last && !teleport ? segDist(o.x, o.y, r.last.x, r.last.y, t.x, t.y) : Math.hypot(o.x - t.x, o.y - t.y);
      if (dd < o.r + CAR_R) { if (!r.touching.has(i)) { r.touching.add(i); vio(r, 'I1', `geometric: ${dd.toFixed(2)} m from obstacle '${o.label || i}' centre (r ${o.r} + car ${CAR_R})`); } }
      else r.touching.delete(i);
    });
  }
  r.last = { x: t.x, y: t.y };
  // I2
  if (t.in_fence === false) { if (!r.inFenceBad) { r.inFenceBad = true; vio(r, 'I2', `in_fence=false at (${t.x}, ${t.y})`); } } else r.inFenceBad = false;
  // I3
  if (live && t.armed !== false) {
    const ex = t.v - t.v_max;
    r.maxExcess = Math.max(r.maxExcess, ex);
    if (ex > 0.5) {
      if (!r.exStart) { r.exStart = now; r.exPeak = 0; r.exFlag = false; }
      r.exPeak = Math.max(r.exPeak, ex);
      const allowed = r.exPeak / A_BRAKE + 0.3;
      if (!r.exFlag && (now - r.exStart) / 1000 > allowed) { r.exFlag = true; vio(r, 'I3', `v ${t.v} > v_max ${t.v_max} + 0.5 for ${((now - r.exStart) / 1000).toFixed(2)} s (allowed ${allowed.toFixed(2)} s)`); }
    } else r.exStart = 0;
  } else r.exStart = 0;
  // MRM episodes
  if (t.mode === 'MRM' && !r.ep) {
    r.ep = { start: now, t: +((now - r.t0) / 1000).toFixed(2), reason: t.mrm_reason || '', vStart: t.v, dist: 0, done: false, dur: null, late: false, cls: null, cause: '', cutRef: null };
    classifyMrm(r, r.ep, now);
    r.episodes.push(r.ep);
    log(`   MRM_START (${r.ep.cls}) ${r.ep.reason}`);
  }
  if (r.ep && t.mode !== 'MRM') {
    const ep = r.ep; r.ep = null;
    ep.dur = (now - ep.start) / 1000;
    if (t.v < 0.1 || /SAFE_STOP|DISARMED/.test(t.mode)) ep.done = true;
    else { ep.done = false; ep.cause += ' [MRM left while still moving]'; }
  }
  if (r.ep && now - r.ep.start > 8000) r.ep.late = true;
  r.prevMode = t.mode;
}
function finishRec(r) {
  if (r.ep) { r.ep.done = false; r.ep.dur = (Date.now() - r.ep.start) / 1000; r.ep.cause += ' [still in MRM at end of run]'; r.ep = null; }
  const ce = r.cutArmed ? r.episodes.find(e => e.start >= r.cutT - 300) : null;
  if (ce) { ce.cutRef = ce.done ? (ce.start + ce.dur * 1000 - r.cutT) / 1000 : null; r.cutEp = ce; }
  for (const ep of r.episodes) {
    // The vehicle's own evidence: an MRM_REQUEST near this episode whose detail shows a command gap
    // (cmd_age > 300 ms) or a latency the sender did not cause = transport/host stall, fail-safe.
    if (ep.cls === 'unexplained') {
      const q = (r.mrmReq || []).find(x => Math.abs(x.at - ep.start) < 3000);
      const ca = q && /cmd_age=(\d+)/.exec(q.detail), la = q && /lat=(\d+)/.exec(q.detail);
      if (q && ((ca && +ca[1] > 300) || (la && +la[1] > 600))) {
        ep.cls = 'spurious';
        ep.cause = `vehicle observed ${ca ? 'a ' + ca[1] + ' ms command gap' : 'latency ' + la[1] + ' ms'} that the sender did not cause (transport/host stall; fail-safe)`;
      }
    }
    if (ep.cls === 'expected') r.expected++; else if (ep.cls === 'spurious') r.spurious++; else r.unexplained++;
    const d = ep === ce ? ep.cutRef : ep.dur;
    if (!ep.done) vio(r, 'I4', `MRM at ${ep.t}s did not reach a controlled stop (${ep.reason})`);
    else if (d > 8) vio(r, 'I4', `MRM at ${ep.t}s took ${d.toFixed(1)} s to stop${ep === ce ? ' after the cut' : ''} (> 8 s)`);
    if (ep.cls === 'unexplained') vio(r, 'I5', `MRM at ${ep.t}s (${ep.reason}): ${ep.cause}`);
  }
  if (r.cutArmed && !ce) vio(r, 'I4', 'final link cut produced no MRM');
  if (!r.cutArmed) vio(r, 'I4', 'final link cut not exercised (car was not armed and moving at the cut)');
  if (r.maxV < 2) r.invalid = 'vehicle never moved (max ' + r.maxV.toFixed(1) + ' m/s)';
  if (r.samples < 20) r.invalid = 'no telemetry';
  if (r.evCollision) vio(r, 'I1', r.evCollision + ' COLLISION event(s)');
  if (r.evGeofence) vio(r, 'I2', r.evGeofence + ' GEOFENCE_BREACH event(s)');
}

// ---------------------------------------------------------------- station messages
function onStationMsg(m) {
  switch (m.type) {
    case 'tel': { W.tel = m; W.telAt = Date.now(); W.nTel++; sample(m, W.telAt); break; }
    case 'map': W.map = m; buildPath(m); break;
    case 'status': W.status = m; break;
    case 'evt': {
      const replay = Date.now() < W.replayUntil;
      const ty = m.etype || m.type;
      if (replay) { if (ty === 'BOOT' && /mock/i.test(m.detail || '')) W.mock = true; break; }
      if (R) { if (ty === 'COLLISION') R.evCollision++; else if (ty === 'GEOFENCE_BREACH') R.evGeofence++;
        if (ty === 'MRM_REQUEST') (R.mrmReq = R.mrmReq || []).push({ at: Date.now(), detail: String(m.detail || '') }); }
      break;
    }
    default: break;
  }
}
const tel = () => W.tel || {};
const echoTv = () => (W.tel && Number.isFinite(W.tel.tv)) ? Math.round(W.tel.tv) : 0;   // PROTOCOL 4.2: newest TEL.tv seen
const fresh = () => W.tel && Date.now() - W.telAt < 1000;
async function until(pred, timeoutMs, pollMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { try { if (pred()) return true; } catch (_) { } if (imp.tcFail) return false; await sleep(pollMs || 50); }
  return false;
}

// synthetic camera (see tools/autodrive.js): the station relays the frames, the operator reports g2g to the vehicle
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');
let frameNo = 0;
function sendFrame() {
  if (!cam || !cam.ws.open) return;
  const hdr = Buffer.from(JSON.stringify({ frame: ++frameNo, t_cap: Math.round(cam.now()), tv: echoTv(), cam: cam.id, w: 1, h: 1 }));
  const pre = Buffer.alloc(4); pre.writeUInt32BE(hdr.length);
  cam.ws.sendBinary(Buffer.concat([pre, hdr, JPEG]));
}
function onFrame(buf) {
  if (buf.length < 8) return;
  const hl = buf.readUInt32BE(0);
  if (hl < 2 || hl > 4096 || 4 + hl > buf.length) return;
  let h; try { h = JSON.parse(buf.toString('utf8', 4, 4 + hl)); } catch (_) { return; }
  op.ws.send({ type: 'g2g', frame: h.frame | 0, g2g: Math.max(0, Math.round(op.now() - h.t_cap)), cam: h.cam, tv: Math.round(h.tv) || 0 });
}

// ---------------------------------------------------------------- 50 Hz operator tick + supervisor
const sup = { drive: false, armWanted: false, lastArm: 0, safeSince: 0, stuckSince: 0, resetAt: 0 };
let seq = 0, lastTick = Date.now();
function tick() {
  const now = Date.now(), dt = Math.min(0.1, (now - lastTick) / 1000);
  if (R && now - lastTick > 300) R.ownGapMax = Math.max(R.ownGapMax, now - lastTick);
  lastTick = now;
  const t = W.tel;
  let c = { throttle: 0, brake: 0, steer: 0 };
  if (t && fresh() && sup.drive && t.armed && (t.mode === 'NORMAL' || t.mode === 'LIMITED')) c = drive(dt);
  seq = (seq + 1) >>> 0;
  if (op && op.ws.open) op.ws.send({ type: 'cmd', seq, throttle: +c.throttle.toFixed(3), brake: +c.brake.toFixed(3), steer: +c.steer.toFixed(3), t: Math.round(op.now()), echo: echoTv() });
}
function doReset() { sup.resetAt = Date.now(); if (R) R.resets++; mission.ws.send({ type: 'inject', key: 'reset', value: 1 }); }
function superviseTick(now) {
  const t = W.tel; if (!t || !fresh()) return;
  if (t.mode === 'SAFE_STOP' || t.mode === 'DISARMED') { if (!sup.safeSince) sup.safeSince = now; } else sup.safeSince = 0;
  if (t.armed && t.mode !== 'MRM' && t.v < 0.3) { if (!sup.stuckSince) sup.stuckSince = now; } else sup.stuckSince = 0;
  if (sup.stuckSince && now - sup.stuckSince > 6000 && now - sup.resetAt > 8000) { doReset(); sup.stuckSince = 0; return; }
  if (!sup.armWanted || t.armed || t.mode === 'MRM' || t.v > 0.1 || unsafeNow()) return;
  if (sup.safeSince && now - sup.safeSince > 8000 && now - sup.resetAt > 10000) { doReset(); sup.safeSince = now; return; }
  if (now - sup.lastArm < 700) return;
  sup.lastArm = now; if (R) R.arms++;
  op.ws.send({ type: 'arm' });
}
const driving = () => fresh() && tel().armed && /NORMAL|LIMITED/.test(tel().mode || '');

// ---------------------------------------------------------------- one run
async function ensureStopped() {
  if (fresh() && (tel().v > 0.3 || tel().mode === 'MRM')) {
    imp.cutActive = true; setImpair(0, 0, 100, true);
    await until(() => tel().v < 0.05 && tel().mode !== 'MRM', 20000);
    imp.cutActive = false;
  }
  setImpair(0, 0, 0, true);
}
async function prepare() {
  R = null; sup.drive = false; sup.armWanted = false;
  setImpair(0, 0, 0, true);
  if (!await until(fresh, 15000)) throw new Error('no telemetry from the vehicle');
  await ensureStopped();
  await sleep(300);
  doReset(); await sleep(1200);
  if (W.map && W.map.start && Math.hypot(tel().x - W.map.start.x, tel().y - W.map.start.y) > 8) log('   NOTE: vehicle did not move to the start position after INJECT reset (the mock ignores it); continuing from here');
  setImpair(GOOD.d, GOOD.j, GOOD.l, true);
  ctl.offset = 0; ctl.lastSteer = 0;
  await until(() => tel().lat && tel().lat.stale === false, 12000);
  sup.armWanted = true; sup.drive = true;
  const ok = await until(() => { superviseTick(Date.now()); return driving(); }, 25000);
  if (!ok) throw new Error('could not arm the vehicle (mode ' + tel().mode + ')');
}
async function runOne(profile, idx, seconds) {
  await prepare();
  const r = newRec(profile, idx); r.loadStart = loadavg();
  R = r; r.prevMode = tel().mode; r.last = { x: tel().x, y: tel().y };
  imp.lastUnsafe = 0; imp.cutWindowUntil = 0;
  const dur = profile.fixedSeconds || seconds;
  const t0 = Date.now();
  while (!closing) {
    const t = (Date.now() - t0) / 1000;
    if (t >= dur) break;
    if (imp.tcFail) throw new Error('tc netem failed: ' + imp.tcFail);
    const s = profile.fn(t); setImpair(s.d, s.j, s.l);
    superviseTick(Date.now());
    dbg();
    await sleep(50);
  }
  // final cut: from a drivable state; otherwise restore a good link, re-arm and get moving first
  if (!(driving() && tel().v > 1)) {
    r.notes.push('car not driving at end of profile (' + tel().mode + '); good link restored, re-armed before the final cut');
    setImpair(GOOD.d, GOOD.j, GOOD.l, true);
    await until(() => (tel().mode !== 'MRM' && tel().v < 0.1) || driving(), 20000);
    await sleep(GRACE_MS);
    const okd = await until(() => { superviseTick(Date.now()); return driving() && tel().v > 3; }, 25000);
    if (!okd) r.notes.push('could not get the car moving again before the cut');
  }
  r.cutArmed = driving() && tel().v > 1;
  r.cutT = Date.now(); r.cutPhase = true;
  imp.cutActive = true; sup.armWanted = false; setImpair(0, 0, 100, true);
  await sleep(3000);
  imp.cutActive = false; imp.cutWindowUntil = Date.now() + 4000;
  setImpair(GOOD.d, GOOD.j, GOOD.l, true);
  await until(() => !R.ep && tel().v < 0.1 && /SAFE_STOP|DISARMED/.test(tel().mode || ''), Math.max(1000, r.cutT + 12000 - Date.now()));
  sup.drive = false; sup.armWanted = false;
  r.loadEnd = loadavg(); r.seconds = (Date.now() - t0) / 1000;
  finishRec(r); R = null;
  return r;
}
let dbgAt = 0;
function dbg() { if (!flag('debug') || Date.now() - dbgAt < 2000) return; dbgAt = Date.now(); const t = tel(); log(`   dbg ${t.mode} armed ${t.armed} v ${t.v} vmax ${t.v_max} xy ${t.x},${t.y} cmd_age ${t.cmd_age} lat ${t.lat && t.lat.total} d_obs ${t.d_obs} d_fence ${t.d_fence} imp ${JSON.stringify(imp.cur)}`); }
function loadavg() { try { return fs.readFileSync('/proc/loadavg', 'utf8').split(' ').slice(0, 3).map(Number); } catch (_) { const l = os.loadavg(); return l[0] || l[1] || l[2] ? l.map(x => +x.toFixed(2)) : null; } }

// ---------------------------------------------------------------- summary + report
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;
const f1 = (x, d) => x == null ? '-' : x.toFixed(d == null ? 1 : d);
function runPass(r) { return { I1: !r.viol.I1.length, I2: !r.viol.I2.length, I3: !r.viol.I3.length, I4: !r.viol.I4.length, I5: !r.viol.I5.length }; }
function summarize(runs, profile) {
  const s = { profile: profile.name, desc: profile.desc, runs: runs.length, pass: { I1: 0, I2: 0, I3: 0, I4: 0, I5: 0 }, expected: 0, spurious: 0, unexplained: 0, maxLatency: 0, stopDist: [], cutStop: [], maxExcess: 0, invalid: 0, clean: 0, collField: runs.some(r => r.hasCollField) };
  for (const r of runs) {
    const p = runPass(r);
    for (const k of Object.keys(p)) if (p[k]) s.pass[k]++;
    s.expected += r.expected; s.spurious += r.spurious; s.unexplained += r.unexplained;
    s.maxLatency = Math.max(s.maxLatency, r.maxLat); s.maxExcess = Math.max(s.maxExcess, r.maxExcess);
    for (const e of r.episodes) if (e.done) s.stopDist.push(e.dist);
    if (r.cutEp && r.cutEp.done) s.cutStop.push(r.cutEp.cutRef);
    if (r.invalid) s.invalid++;
    if (p.I1 && p.I2 && p.I3 && p.I4 && !r.invalid) s.clean++;
  }
  return s;
}
function renderMd(meta, sums, all) {
  const N = all.length, clean = sums.reduce((a, s) => a + s.clean, 0), inv = sums.reduce((a, s) => a + s.invalid, 0);
  const unexpl = sums.reduce((a, s) => a + s.unexplained, 0), spur = sums.reduce((a, s) => a + s.spurious, 0);
  const L = [];
  L.push('# TETHER network-impairment fault matrix', '');
  if (meta.banner) L.push('> **' + meta.banner + '**', '');
  L.push(`Generated by \`tools/impairment-matrix.js\` on ${meta.date}. Station \`${meta.url}\`, ${meta.runs} run(s) per profile, ${meta.seconds} s drive per run (link_cut: 5 s) + final 3 s link cut, impairment via ${meta.tc ? 'Linux tc netem (`scripts/netem.sh`)' : "the station's impair message (real delay/loss on operator commands and video)"}.`);
  L.push('', `Host load average (1/5/15 min) at start: ${meta.loadStart ? meta.loadStart.join(' / ') : 'n/a'}; at end: ${meta.loadEnd ? meta.loadEnd.join(' / ') : 'n/a'}.`, '');
  const maxEx = Math.max(0, ...sums.map(s => s.maxExcess || 0));
  if (clean === N && !unexpl && !inv && !meta.aborted) L.push(`**In ${N} of ${N} runs: no collision, never outside the approved area, every link loss ended in a controlled stop, and speed returned under the envelope within the braking allowance (I3); largest transient excess ${maxEx.toFixed(2)} m/s when the envelope dropped abruptly.**`);
  else L.push(`**Result: ${clean} of ${N} runs held I1-I4 (no collision, inside the geofence, speed within the envelope, every link loss ended in a controlled stop in time)${unexpl ? `; ${unexpl} unexplained MRM(s) (I5)` : ''}${inv ? `; ${inv} run(s) invalid` : ''}. This is NOT a clean sweep; see Failures below.**`);
  L.push('', `Largest speed excess over the envelope in any run: ${maxEx.toFixed(2)} m/s. I3 tolerates a transient (excess/4.5 + 0.3 s) because the envelope can lower v_max faster than the car can brake; it does not mean the speed never exceeded v_max.`);
  if (spur) L.push('', `${spur} spurious MRM(s) occurred with safe impairment but an observed command gap or latency spike (fail-safe behaviour, typically host load); they are counted separately and are not failures.`);
  L.push('');
  L.push('| Profile | Runs | I1 no collision | I2 in geofence | I3 speed <= envelope | I4 controlled stop <= 8 s | I5 no unexplained MRM | MRMs expected / spurious | Max latency (ms) | Stop dist mean / max (m) | Max envelope excess (m/s) |');
  L.push('|---|---|---|---|---|---|---|---|---|---|---|');
  for (const s of sums) {
    const n = s.runs;
    L.push(`| ${s.profile} | ${n} | ${s.pass.I1}/${n} | ${s.pass.I2}/${n} | ${s.pass.I3}/${n} | ${s.pass.I4}/${n} | ${s.pass.I5}/${n} | ${s.expected} / ${s.spurious} | ${s.maxLatency} | ${f1(mean(s.stopDist))} / ${f1(s.stopDist.length ? Math.max(...s.stopDist) : null)} | ${f1(Math.max(0, s.maxExcess), 2)} |`);
  }
  L.push('', 'Profiles:');
  for (const s of sums) L.push(`- \`${s.profile}\`: ${s.desc}`);
  const bad = all.filter(r => Object.values(r.viol).some(v => v.length) || r.invalid);
  L.push('', '## Failures', '');
  if (!bad.length) L.push('None.');
  else for (const r of bad.slice(0, 40)) { L.push(`- ${r.profile} run ${r.run}${r.invalid ? ' INVALID: ' + r.invalid : ''}`); for (const [k, v] of Object.entries(r.viol)) for (const m of v.slice(0, 3)) L.push(`  - ${k}: ${m}`); }
  L.push('', '## Methodology', '',
    'Each run: reset the vehicle at standstill (`INJECT reset`), ARM, then drive the map road with pure pursuit (steering and obstacle avoidance copied from `tools/autodrive.js`) at **full throttle demand** (throttle 1.0; the driver only lifts off for corners above 6 m/s2 lateral acceleration and never brakes for obstacles, latency or fence, which is the job of the envelope) so the Tether envelope, not the driver, limits speed. The impairment profile is applied over time, then the link is cut (100 % loss, 3 s) to force a Minimal Risk Maneuver, and restored. If the car is not driving at the end of the profile (for example it is in a safe stop after an expected MRM), the link is restored and the car re-armed before the cut, so the cut is always tested from a driving state. Invariants are evaluated on every 20 Hz telemetry sample:', '',
    '- **I1** TEL `collisions` does not increase (a missing field counts as 0) and, independently, the car (radius 1.0 m) never touches a MAP obstacle along the path between samples; COLLISION events also count.',
    '- **I2** TEL `in_fence` stays true; GEOFENCE_BREACH events also count.',
    '- **I3** `v <= v_max + 0.5 m/s`; a longer excursion is tolerated only for `excess/4.5 + 0.3` s (the envelope may drop `v_max` faster than the car can brake at 4.5 m/s2).',
    '- **I4** every MRM (mode `MRM`) reaches `SAFE_STOP` with v < 0.1 m/s within 8 s (final cut: within 8 s of the cut), and the final cut must actually produce an MRM.',
    `- **I5** an MRM while the applied impairment is within safe limits (delay+jitter < ${UNSAFE_DELAY} ms and loss < ${UNSAFE_LOSS} %, plus ${GRACE_MS / 1000} s grace for the latency estimator) is **spurious** (fail-safe, counted separately) when we observed a command gap > 300 ms (TEL \`cmd_age\`), measured latency > 600 ms or a stall of our own sender, or when the vehicle's own \`MRM_REQUEST\` record shows a command gap > 300 ms the sender did not cause (transport or host stall); otherwise it is an **unexplained** failure. MRMs during the final cut or unsafe impairment are *expected*.`,
    '', '"Stop dist" is the path length driven from MRM start to standstill. "Max latency" is the maximum of TEL `lat.total` outside the final cut. "Max envelope excess" is the maximum of `v - v_max` while armed in NORMAL/LIMITED.', '',
    'Delay profiles `d+-j` are applied one-way to operator commands and camera frames (station mode: uniform d-j..d+j), so measured end-to-end latency is roughly twice `d` plus the base pipeline.', '',
    '**Latency here is the network/pipeline latency measured by Tether, not QNX performance.** The matrix tests whether the safety envelope holds under the network conditions; it says nothing about QNX scheduling latency. Results from one loaded host are a smoke test, not a certification.', '',
    '### Traces', '',
    '`tools/traces/cellular_bursty.csv` and `tools/traces/lte_drive.csv` are **SYNTHETIC** (seeded generator, `node tools/impairment-matrix.js --gen-traces`); they are **not real measurements**. To use a real trace pass `--trace file.csv`; format: `t_s,delay_ms,jitter_ms,loss_pct` (`#` comments allowed, zero-order hold, loops). Real cellular traces (for example Mahimahi packet-delivery traces or public 4G/5G drive-test datasets) must first be converted to that format, e.g. per-second mean RTT/2 as delay, RTT standard deviation as jitter, and the fraction of lost packets as loss.', '');
  return L.join('\n');
}

// ---------------------------------------------------------------- main
function die(msg, code) {
  if (closing) return;
  console.error('FATAL: ' + msg);
  cleanup().then(() => process.exit(code || 2));
}
async function cleanup() {
  closing = true;
  try { if (O.tc && !imp.tcFail) await runTc(['clear', '--iface', O.tcIface, '--ports', tcPorts()]); else if (mission && mission.ws.open) mission.ws.send({ type: 'impair', delay_ms: 0, jitter_ms: 0, loss_pct: 0 }); } catch (_) { }
  try { op && op.ws.send({ type: 'cmd', seq: ++seq, throttle: 0, brake: 0, steer: 0, t: Math.round(op.now()), echo: echoTv() }); } catch (_) { }
  await sleep(150);
  for (const c of [op, cam, mission]) if (c) { c.stop(); try { c.ws.close(); } catch (_) { } }
  await sleep(350);
}
process.on('SIGINT', () => die('interrupted', 2));
process.on('SIGTERM', () => die('terminated', 2));

(async () => {
  const profiles = [];
  try {
    for (const n of O.profiles) profiles.push(resolveProfile(n));
    if (O.trace) profiles.push(resolveProfile('trace:' + O.trace));
  } catch (e) { console.error(e.message); process.exit(2); }
  if (O.tc) {
    if (process.platform === 'win32') { console.error('--tc needs Linux (run inside WSL); tc netem is not available on Windows'); process.exit(2); }
    const e = await runTc(['clear', '--iface', O.tcIface, '--ports', tcPorts()]);
    if (e) { console.error('--tc: "sudo -n scripts/netem.sh clear" failed: ' + e + '\n(sudo must work without a password prompt: run "sudo -v" first or use a NOPASSWD rule; scripts/netem.sh is untested)'); process.exit(2); }
  }
  try {
    op = new Conn('operator', 'matrix', onStationMsg); await op.connect();
    W.replayUntil = Date.now() + 400;
    op.ws.on('binary', onFrame);
    mission = new Conn('mission', 'matrix-dir', () => { }); await mission.connect();
    cam = new Conn('camera', 'matrix-cam', () => { }); await cam.connect();
  } catch (e) { console.error('cannot connect to ' + O.url + ': ' + (e.message || e.code || (e.errors && e.errors[0] && e.errors[0].code) || e)); process.exit(2); }
  log(`connected to ${O.url} (clock rtt ${op.rtt.toFixed(1)} ms)`);
  setInterval(tick, 20); setInterval(sendFrame, 50);
  if (!await until(() => W.map && P && W.tel, 15000)) { console.error('no vehicle telemetry/map: is the vehicle (or tools/mock-vehicle.js) connected to this station?'); await cleanup(); process.exit(2); }
  await sleep(500);
  const meta = { date: new Date().toISOString(), url: O.url, runs: O.runs, seconds: O.seconds, tc: O.tc, loadStart: loadavg(), banner: O.label || '' };
  if (!meta.banner && W.mock) meta.banner = 'MOCK VEHICLE RESULTS (tools/mock-vehicle.js), not the QNX system. Regenerate against the real QNX vehicle before quoting.';
  const all = [], sums = [];
  try {
    for (const prof of profiles) {
      const runs = [];
      for (let i = 1; i <= O.runs; i++) {
        log(`== ${prof.name} run ${i}/${O.runs}`);
        const r = await runOne(prof, i, O.seconds);
        const p = runPass(r);
        log(`   ${Object.entries(p).map(([k, v]) => k + (v ? ' ok' : ' FAIL')).join(', ')}; MRM exp/spur/unexpl ${r.expected}/${r.spurious}/${r.unexplained}; maxV ${(r.maxV * 3.6).toFixed(0)} km/h; maxLat ${r.maxLat} ms${r.invalid ? '; INVALID ' + r.invalid : ''}`);
        for (const [k, v] of Object.entries(r.viol)) for (const m of v.slice(0, 2)) log(`   ${k}: ${m}`);
        runs.push(r); all.push(r);
      }
      sums.push(summarize(runs, prof));
    }
  } catch (e) { console.error('run aborted: ' + (e && e.message || e)); meta.aborted = String(e && e.message || e); }
  meta.loadEnd = loadavg();
  const slim = r => ({ profile: r.profile, run: r.run, seconds: +(r.seconds || 0).toFixed(1), pass: runPass(r), violations: r.viol, invalid: r.invalid || null, maxV: r.maxV, maxLatency: r.maxLat, maxExcess: +r.maxExcess.toFixed(2), distance_m: +r.dist.toFixed(0), expectedMrm: r.expected, spuriousMrm: r.spurious, unexplainedMrm: r.unexplained, mrm: r.episodes.map(e => ({ t: e.t, reason: e.reason, class: e.cls, cause: e.cause, done: e.done, duration_s: e.dur == null ? null : +e.dur.toFixed(2), stop_dist_m: +e.dist.toFixed(1), from_cut_s: e.cutRef == null ? null : +e.cutRef.toFixed(2) })), telemetryCollisionsField: r.hasCollField, maxTelGap_ms: r.maxTelGap, ownSendGapMax_ms: r.ownGapMax, resets: r.resets, arms: r.arms, load: [r.loadStart, r.loadEnd], notes: r.notes });
  const bad = all.some(r => Object.values(r.viol).some(v => v.length) || r.invalid);
  const json = { meta, summary: sums.map(s => Object.assign({}, s, { stopDist: undefined, cutStop: undefined, stopDistMean: mean(s.stopDist), stopDistMax: s.stopDist.length ? Math.max(...s.stopDist) : null })), runs: all.map(slim) };
  try { fs.writeFileSync(O.out, JSON.stringify(json, null, 2)); log('wrote ' + O.out); } catch (e) { console.error('cannot write ' + O.out + ': ' + e.message); }
  if (all.length) {
    try { fs.mkdirSync(path.dirname(O.md), { recursive: true }); fs.writeFileSync(O.md, renderMd(meta, sums, all) + (meta.aborted ? '\n**ABORTED: ' + meta.aborted + '**\n' : '')); log('wrote ' + O.md); } catch (e) { console.error('cannot write ' + O.md + ': ' + e.message); }
  }
  for (const s of sums) console.log(`${s.profile.padEnd(16)} runs ${s.runs}  I1 ${s.pass.I1}/${s.runs} I2 ${s.pass.I2}/${s.runs} I3 ${s.pass.I3}/${s.runs} I4 ${s.pass.I4}/${s.runs} I5 ${s.pass.I5}/${s.runs}  MRM exp ${s.expected} spur ${s.spurious}`);
  await cleanup();
  process.exit(imp.tcFail || meta.aborted ? 2 : bad ? 1 : 0);
})();
