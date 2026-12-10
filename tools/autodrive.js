#!/usr/bin/env node
'use strict';
/*
 * TETHER demo director / autopilot. Zero dependencies.
 *
 * Joins the station as a real operator (plus a camera and a "mission" console), speaking the
 * browser protocol of docs/PROTOCOL.md, and drives the car around the map with pure pursuit.
 * It exercises the REAL relay path: synthetic camera frames -> station -> operator -> g2g -> QNX.
 *
 *   node tools/autodrive.js --scenario drive --seconds 30
 *   node tools/autodrive.js --scenario demo  [--captions demo.srt] [--ssh-kill]
 *   node tools/autodrive.js --scenario soak  --minutes 10
 *
 * Options
 *   --url ws://localhost:8090/ws    station (ws:// to the HTTP port; wss:// accepted, self-signed OK)
 *   --token <hex>                   station session token (default: read station/.token)
 *   --id autopilot                  operator id (the camera is <id>-cam, the console <id>-dir; ids are [A-Za-z0-9_-]{1,15}, 6.1)
 *   --speed 50                      cruise speed, km/h (the vehicle envelope clamps it anyway)
 *   --seconds N | --minutes N       duration (drive: default until Ctrl-C; soak: default 3 min)
 *   --no-camera                     do not stream synthetic frames (use when a real phone is the camera)
 *   --captions file.srt             write the demo narration as SRT subtitles
 *   --pace 1.0                      demo time scale (0.5 = twice as fast)
 *   --ssh-kill                      demo: also slay tether-video / tether-envelope on the QNX target (WSL only)
 *   --max-mrm N                     soak: fail when more than N MRMs happen
 *   --steer-sign auto|-1|1          -1 = protocol (negative = left). auto verifies against the vehicle's response
 *   --quiet                         no live status line
 * Exit code: 0 = all expectations met, 1 = an expectation failed, 2 = connection/setup error.
 */
const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const { EventEmitter } = require('events');

// ---------------------------------------------------------------- CLI
const argv = process.argv.slice(2);
function arg(name, def) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--' + name && i + 1 < argv.length && !argv[i + 1].startsWith('--')) return argv[i + 1];
    if (argv[i].startsWith('--' + name + '=')) return argv[i].slice(name.length + 3);
  }
  return def;
}
const flag = n => argv.includes('--' + n);
if (flag('help') || flag('h') || argv.includes('-h')) {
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
  id: arg('id', 'autopilot'),
  scenario: arg('scenario', 'drive'),
  speed: +arg('speed', 50) / 3.6,
  seconds: arg('seconds') != null ? +arg('seconds') : (arg('minutes') != null ? +arg('minutes') * 60 : null),
  camera: !flag('no-camera'),
  captions: arg('captions', ''),
  pace: +arg('pace', 1),
  sshKill: flag('ssh-kill'),
  maxMrm: arg('max-mrm') != null ? +arg('max-mrm') : Infinity,
  steerSign: arg('steer-sign', 'auto'),
  quiet: flag('quiet'),
};
if (!['drive', 'demo', 'soak'].includes(O.scenario)) { console.error('unknown --scenario ' + O.scenario); process.exit(2); }
if (O.seconds == null && O.scenario === 'soak') O.seconds = 180;

const T0 = Date.now();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const stamp = () => { const s = ((Date.now() - T0) / 1000) | 0; return String((s / 60) | 0).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };
let liveShown = false;
function log(...a) {
  if (liveShown && process.stdout.isTTY) process.stdout.write('\r\x1b[K');
  liveShown = false;
  console.log('[' + stamp() + ']', ...a);
}

// ---------------------------------------------------------------- minimal RFC 6455 client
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

// A station connection with the clock sync of PROTOCOL.md section 2 (lowest RTT of the last 20).
class Conn {
  constructor(role, id) { this.role = role; this.id = id; this.samples = []; this.offset = 0; this.synced = false; this.ws = null; }
  now() { return performance.now() + this.offset; }
  async connect() {
    this.ws = await new WS(O.url).connect();
    this.ws.on('text', s => this._text(s));
    this.ws.on('close', () => { if (!closing) fatal('websocket closed (' + this.role + ')', 2); });
    this.ws.on('error', e => { if (!closing) fatal('websocket error (' + this.role + '): ' + e.message, 2); });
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

// ---------------------------------------------------------------- shared state
const W = { replayUntil: Infinity, map: null, tel: null, status: null, events: [], telAt: 0, nTel: 0 };
let closing = false;
const results = [];   // {ok, what, soft}
function expect(ok, what, soft) {
  results.push({ ok: !!ok, what, soft: !!soft });
  log((ok ? 'PASS ' : soft ? 'WARN ' : 'FAIL ') + what);
  return !!ok;
}
function fatal(msg, code) { if (closing) return; log('FATAL: ' + msg); finish(code || 2); }

function onStationMsg(m) {
  switch (m.type) {
    case 'tel': {
      const prev = W.tel; W.tel = m; W.telAt = Date.now(); W.nTel++;
      observeTel(prev, m);
      break;
    }
    case 'map': W.map = m; buildPath(m); break;
    case 'status': W.status = m; break;
    case 'evt': {
      const replay = Date.now() < W.replayUntil; // the station replays its event history to every new client
      const e = Object.assign({ wall: replay ? 0 : Date.now(), replay }, m);
      W.events.push(e);
      if (replay) break;
      log('EVT ' + (m.etype || m.type) + (m.detail ? ' - ' + m.detail : ''));
      if (m.etype === 'MRM_START') stats.mrm.push(m.detail || '');
      break;
    }
    default: break;
  }
}
const evIdx = () => W.events.length;
const hasEvt = (re, since) => W.events.slice(since || 0).some(e => !e.replay && re.test(e.etype || ''));

// ---------------------------------------------------------------- path following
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

const ctl = { offset: 0, steerSign: O.steerSign === 'auto' ? -1 : (+O.steerSign || -1), evidence: 0, flipped: false, lastSteer: 0, s: 0, lat: 0, avoiding: false, target: O.speed };
function observeTel(prev, t) { // verify the steering sign against what the vehicle really does
  if (O.steerSign !== 'auto' || !prev || t.v < 2 || prev.v < 2) return;
  const dh = wrap(t.hdg - prev.hdg);
  ctl.evidence += ctl.lastSteer * dh; // protocol: negative steer = left = positive dhdg, so the sum is < 0
  if (ctl.evidence > 0.04 && !ctl.flipped) {
    ctl.steerSign = -ctl.steerSign; ctl.flipped = true; ctl.evidence = 0;
    log('NOTE steering sign appears inverted vs docs/PROTOCOL.md (positive steer turned the vehicle left); autodrive compensates');
    stats.signInverted = true;
  } else if (ctl.evidence > 0.04) { ctl.evidence = 0; }
  if (ctl.evidence < -0.3) ctl.evidence = -0.3;
}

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
    if (k > 1e-3) vTarget = Math.min(vTarget, Math.max(4, Math.sqrt(3.0 / k)));
  }
  ctl.vTarget = vTarget;
  let throttle = 0, brake = 0;
  if (ctl.floorIt) { throttle = 1; if (v > vTarget + 3 && !ctl.floorIgnoreCorner) { throttle = 0; brake = 0.3; } }
  else if (v < vTarget) throttle = clamp(0.25 + (vTarget - v) * 0.4, 0, 1);
  if (!ctl.floorIt && v > vTarget + 0.6) brake = clamp((v - vTarget) * 0.35, 0, 1);
  ctl.lastSteer = steer;
  return { throttle, brake, steer };
}

// ---------------------------------------------------------------- control loop
let op = null, mission = null, cam = null;
const sup = { enabled: false, armWanted: false, lastArm: 0, safeSince: 0, stuckSince: 0, resetAt: 0 };
const stats = { mrm: [], armed: 0, maxV: 0, dist: 0, clampSeen: false, limitedSeen: false, minVmax: 99, maxTotal: 0, srcSeen: {}, signInverted: false, arms: 0, resets: 0 };
let seq = 0, lastTick = Date.now(), lastTelForDist = null;

function tick() {
  const now = Date.now(), dt = Math.min(0.1, (now - lastTick) / 1000); lastTick = now;
  const t = W.tel;
  let c = { throttle: 0, brake: 0, steer: 0 };
  const fresh = t && now - W.telAt < 1000;
  if (t && fresh) {
    stats.maxV = Math.max(stats.maxV, t.v);
    if (t.armed) stats.armed += dt;
    if (t.clamp || t.src === 'ENVELOPE') stats.clampSeen = true;
    if (t.mode === 'LIMITED') stats.limitedSeen = true;
    stats.srcSeen[t.src] = true;
    if (t.mode === 'NORMAL' || t.mode === 'LIMITED') { stats.minVmax = Math.min(stats.minVmax, t.v_max); }
    if (t.lat) stats.maxTotal = Math.max(stats.maxTotal, t.lat.total || 0);
    if (lastTelForDist !== t) { stats.dist += t.v * dt; lastTelForDist = t; }
    if (sup.enabled && t.armed && (t.mode === 'NORMAL' || t.mode === 'LIMITED')) c = drive(dt);
    supervise(t, now);
  }
  seq = (seq + 1) >>> 0;
  op.ws.send({ type: 'cmd', seq, throttle: +c.throttle.toFixed(3), brake: +c.brake.toFixed(3), steer: +c.steer.toFixed(3), t: Math.round(op.now()), echo: echoTv() });
}

function supervise(t, now) {
  const stopped = t.v < 0.1;
  // armed state
  if (t.mode === 'SAFE_STOP' || t.mode === 'DISARMED') {
    if (!sup.safeSince) sup.safeSince = now;
  } else sup.safeSince = 0;
  // stuck while "armed" in front of an obstacle (creep mode refused to move): reset the vehicle
  if (t.armed && t.mode !== 'MRM' && t.v < 0.3 && sup.enabled) { if (!sup.stuckSince) sup.stuckSince = now; } else sup.stuckSince = 0;
  if (sup.stuckSince && now - sup.stuckSince > 6000 && now - sup.resetAt > 8000) {
    log('stuck at standstill for 6 s (fence/obstacle): reset vehicle');
    doReset(); sup.stuckSince = 0;
    return;
  }
  if (!sup.armWanted || t.armed || t.mode === 'MRM') return;
  if (now - sup.lastArm < 700) return;
  if (!stopped) return;
  // a safe stop that does not accept ARM (e.g. facing the obstacle that caused it): reset after 4 s
  if (t.mode === 'SAFE_STOP' && sup.safeSince && now - sup.safeSince > 4000 && now - sup.resetAt > 6000 && sup.rejected >= 3) {
    log('ARM refused repeatedly in SAFE_STOP: reset vehicle');
    doReset(); sup.rejected = 0; return;
  }
  sup.lastArm = now; stats.arms++;
  op.ws.send({ type: 'arm' });
  const ev = W.events.slice(-3).filter(e => /ARM_REJECTED/.test(e.etype || '') && now - e.wall < 1500).length;
  sup.rejected = ev ? (sup.rejected || 0) + 1 : 0;
}
function doReset() { sup.resetAt = Date.now(); stats.resets++; inject('reset', 1); }
function inject(key, value) { mission.ws.send({ type: 'inject', key, value }); }
function impair(delay_ms, jitter_ms, loss_pct) { mission.ws.send({ type: 'impair', delay_ms, jitter_ms, loss_pct }); }

async function until(pred, timeoutMs, label, pollMs) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) { try { if (pred()) return true; } catch (_) { } await sleep(pollMs || 50); }
  if (label) log('timeout waiting for: ' + label);
  return false;
}
const tel = () => W.tel || {};
const echoTv = () => (W.tel && Number.isFinite(W.tel.tv)) ? Math.round(W.tel.tv) : 0;   // PROTOCOL 4.2: newest TEL.tv seen
async function ensureArmed(timeoutMs, label) {
  sup.armWanted = true; sup.rejected = 0;
  return until(() => tel().armed && /NORMAL|LIMITED/.test(tel().mode || ''), timeoutMs, label || 'armed');
}

// ---------------------------------------------------------------- synthetic camera
// 1x1 JPEG (baseline, valid); the station only relays the bytes. g2g here is capture -> relay -> receive,
// without browser decode/draw time, so it is a lower bound of what a real operator page measures.
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=', 'base64');
let frameNo = 0;
function sendFrame() {
  if (!cam || !cam.ws.open) return;
  const hdr = Buffer.from(JSON.stringify({ frame: ++frameNo, t_cap: Math.round(cam.now()), tv: echoTv(), cam: cam.id, w: 1, h: 1 }));
  const pre = Buffer.alloc(4); pre.writeUInt32BE(hdr.length);
  cam.ws.sendBinary(Buffer.concat([pre, hdr, JPEG]));
}
function onFrame(buf) { // operator side: report glass-to-glass for each received frame
  if (buf.length < 8) return;
  const hl = buf.readUInt32BE(0);
  if (hl < 2 || hl > 4096 || 4 + hl > buf.length) return;
  let h; try { h = JSON.parse(buf.toString('utf8', 4, 4 + hl)); } catch (_) { return; }
  const g = Math.max(0, Math.round(op.now() - h.t_cap));
  op.ws.send({ type: 'g2g', frame: h.frame | 0, g2g: g, cam: h.cam, tv: Math.round(h.tv) || 0 });
}

// ---------------------------------------------------------------- live line
function live() {
  const t = W.tel;
  if (!t) { if (!O.quiet) { /* waiting */ } return; }
  const st = W.status || {};
  const line = `${(t.mode || '?').padEnd(9)} v ${(t.v * 3.6).toFixed(0).padStart(3)} km/h  v_max ${((t.v_max || 0) * 3.6).toFixed(0).padStart(3)}  lat ${String(t.lat ? t.lat.total : '-').padStart(4)} ms  src ${(t.src || '-').padEnd(8)}` +
    (st.impair && (st.impair.delay_ms || st.impair.loss_pct) ? `  impair ${st.impair.delay_ms}ms/${st.impair.loss_pct}%` : '') + (ctl.avoiding ? '  [avoid]' : '') + (flag('debug') ? `  xy ${t.x.toFixed(0)},${t.y.toFixed(0)} hdg ${t.hdg.toFixed(2)} xtrack ${ctl.lat.toFixed(1)} off ${ctl.offset.toFixed(1)} vT ${(ctl.vTarget * 3.6).toFixed(0)} d_obs ${t.d_obs} d_fence ${t.d_fence} d_cam ${t.d_cam} infence ${t.in_fence} ${t.mrm_reason || ""}` : '');
  if (O.quiet) return;
  if (process.stdout.isTTY) { process.stdout.write('\r\x1b[K[' + stamp() + '] ' + line); liveShown = true; }
  else if (((Date.now() - T0) / 1000 | 0) % 2 === 0 && Date.now() - live.last > 1500) { live.last = Date.now(); console.log('[' + stamp() + '] ' + line); }
}
live.last = 0;

// ---------------------------------------------------------------- captions
const caps = [];
function caption(text) {
  const ts = (Date.now() - scenarioStart) / 1000;
  caps.push({ t: ts, text });
  log('>> ' + text);
  if (O.captions) writeSrt();
}
let scenarioStart = Date.now();
function srtTime(s) { const ms = Math.round(s * 1000); const p = (n, w) => String(n).padStart(w, '0'); return p(ms / 3600000 | 0, 2) + ':' + p((ms / 60000 | 0) % 60, 2) + ':' + p((ms / 1000 | 0) % 60, 2) + ',' + p(ms % 1000, 3); }
function writeSrt() {
  try {
    fs.writeFileSync(O.captions, caps.map((c, i) => {
      const end = i + 1 < caps.length ? caps[i + 1].t : c.t + 5;
      return (i + 1) + '\n' + srtTime(c.t) + ' --> ' + srtTime(Math.max(c.t + 1, end - 0.05)) + '\n' + c.text + '\n';
    }).join('\n'));
  } catch (e) { log('cannot write captions: ' + e.message); }
}

// ---------------------------------------------------------------- scenarios
const P_ = s => sleep(s * 1000 * O.pace);

async function scenDrive() {
  scenarioStart = Date.now();
  sup.enabled = true;
  caption('Drive: arm and follow the road at ' + (O.speed * 3.6).toFixed(0) + ' km/h');
  expect(await ensureArmed(25000, 'armed'), 'operator armed');
  const end = O.seconds ? Date.now() + O.seconds * 1000 : Infinity;
  while (Date.now() < end && !closing) await sleep(200);
  expect(stats.maxV > 2, 'vehicle moved under operator control (max ' + (stats.maxV * 3.6).toFixed(1) + ' km/h)');
}

async function scenSoak() {
  scenarioStart = Date.now();
  sup.enabled = true;
  caption('Soak: drive for ' + (O.seconds / 60).toFixed(1) + ' min, re-arm after every MRM');
  expect(await ensureArmed(25000, 'armed'), 'operator armed');
  const end = Date.now() + O.seconds * 1000;
  let lastRep = Date.now();
  while (Date.now() < end && !closing) {
    await sleep(500);
    if (Date.now() - lastRep > 30000) { lastRep = Date.now(); log(`soak: ${stats.mrm.length} MRM, ${(stats.dist / 1000).toFixed(2)} km, armed ${stats.armed.toFixed(0)} s`); }
  }
  const reasons = {};
  for (const r of stats.mrm) reasons[r] = (reasons[r] || 0) + 1;
  log(`soak result: ${stats.mrm.length} MRM(s), distance ${(stats.dist / 1000).toFixed(2)} km, armed ${stats.armed.toFixed(0)} s of ${O.seconds}, resets ${stats.resets}, arm attempts ${stats.arms}`);
  for (const [r, n] of Object.entries(reasons)) log(`  MRM x${n}: ${r}`);
  expect(stats.armed > 0.5 * O.seconds, 'armed for more than half of the soak (' + stats.armed.toFixed(0) + ' s)');
  expect(stats.mrm.length <= O.maxMrm, `MRM count ${stats.mrm.length} <= ${O.maxMrm}`);
  expect(stats.dist > 100, 'distance driven > 100 m');
}

function qnxKill(cmd) {
  const ssh = path.join(__dirname, '..', 'qnx', 'target', 'qnx-ssh.sh');
  return new Promise(res => cp.execFile('sh', [ssh, cmd], { timeout: 20000 }, (err, so, se) => { log('qnx: ' + cmd + ' (exit ' + (err ? (err.code != null ? err.code : err.signal) : 0) + (se ? ', ' + String(se).trim().slice(0, 80) : '') + ')'); res(!err); }));
}
function inWsl() { try { return /microsoft/i.test(fs.readFileSync('/proc/version', 'utf8')); } catch (_) { return false; } }

async function waitStopped(timeoutMs) { return until(() => tel().v < 0.05 && /SAFE_STOP|DISARMED/.test(tel().mode || ''), timeoutMs, 'safe stop'); }
async function restoreAndRearm(label) {
  impair(0, 0, 0);
  sup.armWanted = false;
  await until(() => tel().lat && tel().lat.stale === false && W.status && W.status.video_up, 10000, 'video timing back', 100);
  await P_(1);
  if (tel().mode === 'SAFE_STOP' || tel().mode === 'MRM') { await until(() => tel().v < 0.05, 15000, 'standstill'); doReset(); await P_(1); }
  const ok = await ensureArmed(25000, 'armed after ' + label);
  return ok;
}

async function scenDemo() {
  scenarioStart = Date.now();
  sup.enabled = true;
  const camBefore = () => tel().d_cam;
  // 0:00
  caption('Remote driving: the driver is far away and sees the road late. 300 ms of delay at 50 km/h is 4 m driven blind.');
  await P_(4);
  // 0:20 arm + drive
  caption('Tether, the safety unit on the car (QNX 8.0): the operator arms and drives.');
  if (tel().mode === 'SAFE_STOP' || tel().mode === 'MRM') { await until(() => tel().v < 0.05, 15000); doReset(); await P_(1); }
  expect(await ensureArmed(25000, 'armed'), 'operator armed (ARM accepted)');
  await until(() => stats.maxV > 3, 30000, 'vehicle moving');
  await P_(10);
  expect(stats.maxV > 3, 'vehicle drives under operator control (max ' + (stats.maxV * 3.6).toFixed(0) + ' km/h)');
  // 0:40 envelope
  caption('Floor it towards the parked van: every 10 ms Tether computes the fastest speed from which the car can still stop. The envelope clamps the driver.');
  const camRange = Math.round(camBefore() || 60);
  const vMaxBefore = tel().v_max;
  ctl.floorIt = true; ctl.floorIgnoreCorner = false;
  inject('cam_range', 15);
  const clamped = await until(() => stats.clampSeen && tel().src === 'ENVELOPE', 15000, 'envelope intervention', 50) ||
    hasEvt(/ENVELOPE_(INTERVENTION|CLAMP)/);
  expect(clamped || stats.clampSeen, 'envelope intervention (src ENVELOPE / clamp)');
  await P_(5);
  expect(tel().mode !== 'MRM', 'no MRM while the envelope clamps');
  ctl.floorIt = false;
  inject('cam_range', camRange);
  await P_(3);
  // 0:55 walking away
  caption('Walking away from the router: latency climbs, v_max falls, the car slows down smoothly before it becomes dangerous.');
  const totalBefore = (tel().lat || {}).total || 0, vmaxRef = tel().v_max;
  inject('cam_range', Math.min(camRange, 40));
  const steps = 16;
  let minVmax = 99, maxTot = 0, limited = false;
  for (let i = 1; i <= steps; i++) {
    const f = i / steps;
    impair(Math.round(170 * f), Math.round(30 * f), 0);
    await P_(1);
    if (tel().mode === 'NORMAL' || tel().mode === 'LIMITED') { minVmax = Math.min(minVmax, tel().v_max); limited = limited || tel().mode === 'LIMITED'; }
    maxTot = Math.max(maxTot, (tel().lat || {}).total || 0);
  }
  expect(maxTot > totalBefore + 80, `measured latency rose (${totalBefore} -> ${maxTot} ms)`);
  expect(minVmax < vmaxRef - 0.3 || limited, `v_max fell (${(vmaxRef * 3.6).toFixed(0)} -> ${(minVmax * 3.6).toFixed(0)} km/h) / mode LIMITED=${limited}`, true);
  expect(tel().mode !== 'MRM', 'no MRM below the latency threshold');
  await P_(2);
  // 1:30 link cut
  caption('Link cut. The car does not wait for a human: minimal risk maneuver, controlled stop, hazard lights, logged.');
  const n1 = evIdx(); const mrmN = stats.mrm.length;
  sup.armWanted = false;
  impair(0, 0, 100);
  const started = await until(() => hasEvt(/^MRM_START/, n1) || tel().mode === 'MRM', 10000, 'MRM start');
  expect(started, 'MRM_START after link cut');
  expect(await waitStopped(25000), 'MRM: controlled stop (SAFE_STOP)');
  expect(hasEvt(/^MRM_COMPLETE/, n1) || tel().mode === 'SAFE_STOP', 'MRM_COMPLETE / SAFE_STOP');
  expect(tel().hazard === true, 'hazard lights on', true);
  await P_(4);
  // restore
  caption('Link restored: reset, re-arm, drive on. Every intervention is in a SHA-256 hash chain (tether-verify).');
  expect(await restoreAndRearm('link restored'), 'operator re-armed after the link came back');
  await until(() => tel().v > 2, 20000, 'moving again');
  await P_(4);
  expect(tel().v > 2, 'driving again after re-arm (' + (tel().v * 3.6).toFixed(0) + ' km/h)');
  // 2:00 kills
  if (O.sshKill) {
    if (!inWsl()) { log('--ssh-kill ignored: not running in WSL (needs qnx/target/qnx-ssh.sh)'); }
    else {
      caption('Seven isolated QNX processes. Kill the video process in the middle of an MRM: the MRM keeps running and SLM restarts it.');
      const n2 = evIdx();
      sup.armWanted = false; impair(0, 0, 100);
      await until(() => hasEvt(/^MRM_START/, n2) || tel().mode === 'MRM', 10000, 'MRM start (kill scenario)');
      await qnxKill('slay -9 tether-video');
      expect(await until(() => hasEvt(/^MRM_COMPLETE/, n2) || tel().mode === 'SAFE_STOP', 25000, 'MRM complete after video kill'), 'MRM completed although tether-video was killed');
      impair(0, 0, 0);
      await P_(4);
      expect(await restoreAndRearm('video kill'), 're-armed after tether-video restart (SLM)');
      await P_(4);
      caption('Now kill the envelope controller itself while driving: the MRM executor stops the car alone.');
      const n3 = evIdx();
      await qnxKill('slay -9 tether-envelope');
      expect(await until(() => hasEvt(/^MRM_(START|ESCALATED|REQUEST)/, n3) || tel().mode === 'MRM', 10000, 'MRM after envelope kill'), 'MRM after tether-envelope was killed');
      expect(await waitStopped(25000), 'car stopped without the envelope');
      expect(await until(() => hasEvt(/^ENVELOPE_START/, n3), 20000, 'ENVELOPE_START'), 'envelope restarted (ENVELOPE_START)');
      expect(await restoreAndRearm('envelope restart'), 're-armed on the restarted envelope');
      await P_(3);
    }
  }
  caption('Tether: the unit on the car that makes remote driving safe.');
  await P_(3);
  const mrmDuring = stats.mrm.length - mrmN;
  log(`demo summary: max ${(stats.maxV * 3.6).toFixed(0)} km/h, max latency ${stats.maxTotal} ms, ${stats.mrm.length} MRM(s)`);
  void mrmDuring;
}

// ---------------------------------------------------------------- main
function finish(code) {
  if (closing) return;
  closing = true;
  if (liveShown && process.stdout.isTTY) process.stdout.write('\r\x1b[K');
  try { op && op.ws && op.ws.send({ type: 'cmd', seq: ++seq, throttle: 0, brake: 0, steer: 0, t: Math.round(op.now()), echo: echoTv() }); } catch (_) { }
  const failed = results.filter(r => !r.ok && !r.soft);
  if (code == null) code = failed.length ? 1 : 0;
  console.log(`\nautodrive ${O.scenario}: ${results.filter(r => r.ok).length} passed, ${failed.length} failed, ${results.filter(r => !r.ok && r.soft).length} warning(s)  ->  exit ${code}`);
  for (const f of failed) console.log('  FAILED: ' + f.what);
  if (stats.signInverted) console.log('  NOTE: the vehicle turns the opposite way from docs/PROTOCOL.md (positive steer = left); autodrive compensated.');
  for (const c of [op, cam, mission]) if (c) { c.stop(); try { c.ws.close(); } catch (_) { } }
  setTimeout(() => process.exit(code), 400);
}
process.on('SIGINT', () => finish(results.some(r => !r.ok && !r.soft) ? 1 : 0));
process.on('SIGTERM', () => finish(results.some(r => !r.ok && !r.soft) ? 1 : 0));

(async () => {
  try {
    if (!/^[A-Za-z0-9_-]{1,15}$/.test(O.id)) throw new Error('--id must match [A-Za-z0-9_-]{1,15} (the station refuses other ids)');
    op = new Conn('operator', O.id);
    op.onMsg = onStationMsg;
    await op.connect();
    W.replayUntil = Date.now() + 300;
    op.ws.on('binary', onFrame);
    mission = new Conn('mission', O.id.slice(0, 11) + '-dir');
    mission.onMsg = () => { };
    await mission.connect();
    if (O.camera) { cam = new Conn('camera', O.id.slice(0, 11) + '-cam'); cam.onMsg = () => { }; await cam.connect(); }
  } catch (e) { console.error('cannot connect to ' + O.url + ': ' + (e.message || e.code || (e.errors && e.errors[0] && e.errors[0].code) || e)); process.exit(2); }
  log(`connected to ${O.url} as operator '${O.id}'${O.camera ? ' + synthetic camera' : ''} (clock rtt ${op.rtt.toFixed(1)} ms, offset ${op.offset.toFixed(0)} ms)`);
  setInterval(tick, 20);
  if (O.camera) setInterval(sendFrame, 50);
  setInterval(live, 500);
  const okMap = await until(() => W.map && P && W.tel, 15000, 'map + telemetry from the vehicle');
  if (!okMap) { console.error('no vehicle telemetry/map: is the vehicle (or tools/mock-vehicle.js) connected to this station?'); return finish(2); }
  try {
    if (O.scenario === 'drive') await scenDrive();
    else if (O.scenario === 'soak') await scenSoak();
    else await scenDemo();
  } catch (e) { log('scenario error: ' + (e && e.stack || e)); results.push({ ok: false, what: 'scenario crashed: ' + e.message }); }
  finish();
})();
