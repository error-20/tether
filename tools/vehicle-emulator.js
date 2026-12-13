#!/usr/bin/env node
'use strict';
/*
 * Emulator of the QNX vehicle side (tether-link + tether-video), protocol v5 (docs/PROTOCOL.md section 5).
 * Only for testing the station without QNX.
 *   node tools/vehicle-emulator.js [--host 127.0.0.1] [--link 47000] [--video 47001] [--pki <repo>/pki] [--quiet]
 * Two outbound TLS 1.3 connections (mutual certificates: ca.crt, vehicle.crt, vehicle.key; server name
 * tether-station), newline-framed messages, reconnect every 1 s. Non-finite command fields are rejected; INJECT can
 * only tighten; the car measures the loop with the echoed tv (CMD echo and video G2G tv_cap).
 * Protocol 9: PERC (perception cross-check, only ever tightens the free distance, ignored when older than 700 ms) and GPS
 * (shadow mode: a real car, Tether reports what it WOULD do) -> TEL.perc / TEL.shadow, events PERCEPTION_TIGHTEN, SHADOW_*.
 */
const tls = require('tls');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
function arg(n, d) { const a = process.argv.slice(2); const i = a.indexOf('--' + n); return i >= 0 ? a[i + 1] : d; }
const HOST = arg('host', '127.0.0.1'), LINK = +arg('link', 47000), VIDEO = +arg('video', 47001);
const quiet = process.argv.includes('--quiet');
const PKI = path.resolve(arg('pki', path.join(__dirname, '..', 'pki')));
let CREDS;
try { CREDS = { ca: fs.readFileSync(path.join(PKI, 'ca.crt')), cert: fs.readFileSync(path.join(PKI, 'vehicle.crt')), key: fs.readFileSync(path.join(PKI, 'vehicle.key')) }; try { CREDS.crl = fs.readFileSync(path.join(PKI, 'ca.crl')); } catch (_) { } }
catch (e) { console.error('vehicle-emulator: no usable PKI in ' + PKI + ' (ca.crt, vehicle.crt, vehicle.key; run scripts/gen-pki.sh or pass --pki)'); process.exit(2); }
let authRej = 0; // kept in TEL for dashboards: TLS refusals on the vehicle side

const A_BRAKE = 6 * 0.7, V_CAP = 80 / 3.6, WHEEL = 2.7, MARGIN = 2.0;
const T0 = Date.now(), vnow = () => Date.now() - T0;

// ---- world
function roundedRect(w, h, r, step) {
  const pts = [], hx = w / 2, hy = h / 2;
  const arc = (cx, cy, a0) => { for (let a = 0; a <= 90; a += 10) { const t = (a0 + a) * Math.PI / 180; pts.push([cx + r * Math.cos(t), cy + r * Math.sin(t)]); } };
  // start at bottom middle, heading +x (counter-clockwise)
  pts.push([0, -hy]);
  arc(hx - r, -hy + r, -90); arc(hx - r, hy - r, 0); arc(-hx + r, hy - r, 90); arc(-hx + r, -hy + r, 180);
  pts.push([0, -hy]);
  pts.pop();
  return pts.map(p => [+p[0].toFixed(2), +p[1].toFixed(2)]);
}
const MAP = {
  road: roundedRect(300, 160, 30), road_width: 7.0, closed: true,
  fence: [[-100, -95], [175, -95], [190, -60], [190, 60], [175, 95], [-100, 95], [-125, 0]],
  obstacles: [
    { x: 60, y: -78, r: 1.5, label: 'parked car' },
    { x: 153.5, y: 20, r: 0.6, label: 'pedestrian' },
    { x: -20, y: 82, r: 2.0, label: 'delivery van' },
  ],
  start: { x: 0, y: -80, hdg: 0 },
};

// ---- state
const S = {
  x: MAP.start.x, y: MAP.start.y, hdg: 0, v: 0, a: 0, steer: 0, mode: 'DISARMED', src: 'OPERATOR', hazard: false,
  armed: false, op: '', mrm_reason: '', clamp: false, seq: 0,
  cmd: { thr: 0, brk: 0, st: 0, seq: -1, t: 0, opd: 0 }, cmdSeen: false,
  g2g: 150, g2gList: [], lastG2g: 0, haveG2g: false, up: 40, rtt: 0, camRange: 40, CAM_DEFAULT: 40, loopList: [], vloopList: [], lat_mrm: 600,
  lastUpT: 0, lastLoopT: 0, lastVloopT: 0,
  lastPongT: 0,
  perc: null,   // {d, label, conf, t}  last PERC line (protocol 9.1)
  gps: null,    // {v, lat, lon, acc, hdg, t}  last GPS line (protocol 9.2)
  percTight: false, percTightAt: 0,
  sh: { on: false, state: 'OK', limit_n: 0, stop_n: 0, v: 0, vmax: 0, reason: '', lat: 0, lon: 0, evAt: {} },
};
const PERC_FRESH_MS = 700, GPS_FRESH_MS = 3000;
let lastLinkPkt = 0;

function pointInPoly(px, py, poly) {
  let ins = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > py) !== (yj > py) && px < (xj - xi) * (py - yi) / (yj - yi) + xi) ins = !ins;
  }
  return ins;
}
function rayPoly(px, py, dx, dy, poly, maxd) {
  let best = maxd;
  for (let i = 0; i < poly.length; i++) {
    const [x1, y1] = poly[i], [x2, y2] = poly[(i + 1) % poly.length];
    const ex = x2 - x1, ey = y2 - y1, den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-9) continue;
    const t = ((x1 - px) * ey - (y1 - py) * ex) / den, u = ((x1 - px) * dy - (y1 - py) * dx) / den;
    if (t > 0 && u >= 0 && u <= 1 && t < best) best = t;
  }
  return best;
}
function obsDist() {
  const dx = Math.cos(S.hdg), dy = Math.sin(S.hdg);
  let best = 80;
  for (const o of MAP.obstacles) {
    const rx = o.x - S.x, ry = o.y - S.y, t = rx * dx + ry * dy, lat = Math.abs(-rx * dy + ry * dx);
    if (t > 0 && lat < o.r + 1.4) best = Math.min(best, Math.max(0, t - o.r));
  }
  return best;
}

// ---- TLS 1.3 client connections (reconnect every 1 s)
function chan(name, port, onLine) {
  const c = { name, sock: null };
  const connect = () => {
    const sock = tls.connect({ host: HOST, port, servername: 'tether-station', ca: CREDS.ca, cert: CREDS.cert, key: CREDS.key, crl: CREDS.crl,   // crl: pki/ca.crl if present (a revoked or expired CRL makes the station refused)
      minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' });
    let buf = '';
    sock.setNoDelay(true); sock.setEncoding('utf8');
    sock.on('secureConnect', () => { c.sock = sock; if (!quiet) console.log(name, 'TLS up', sock.getProtocol(), sock.getCipher().name); if (name === 'link') setTimeout(() => txl('MAP ' + JSON.stringify(MAP)), 50); });
    sock.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); onLine(line); }
      if (buf.length > 65536) sock.destroy();
    });
    sock.on('error', e => { if (e.code === 'ERR_TLS_CERT_ALTNAME_INVALID' || /certificate|alert/i.test(e.message)) authRej++; });
    sock.on('close', () => { if (c.sock === sock) c.sock = null; setTimeout(connect, 1000); });
  };
  connect();
  c.send = str => { const s = c.sock; if (s && s.writable && !s.destroyed) { try { s.write(str + '\n'); } catch (_) { } } };
  return c;
}
const txl = str => linkCh.send(str);
const txv = str => videoCh.send(str);
let evSeq = 0, prevHash = '0';
function evt(type, detail) {
  const o = { seq: ++evSeq, t: vnow(), type, detail: detail || '' };
  o.hash = crypto.createHash('sha256').update(prevHash + JSON.stringify(o)).digest('hex').slice(0, 12);
  prevHash = o.hash;
  txl('EVT ' + JSON.stringify(o));
  if (!quiet) console.log('EVT', type, detail || '');
}

const ID_RE = /^[A-Za-z0-9_-]{1,15}$/;   // 6.1: rejected, never truncated
const finite = x => typeof x === 'number' && Number.isFinite(x);
const fnum = s => (s !== undefined && /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) ? +s : NaN;
function onLinkLine(payload) {
  lastLinkPkt = Date.now();
  const p = payload.trim().split(' ');
  switch (p[0]) {
    case 'PONG': { const rtt = vnow() - (+p[2]); if (rtt >= 0 && rtt < 5000) S.lastPongT = Date.now(); if (rtt >= 0 && rtt < 5000) S.rtt = S.rtt ? S.rtt * 0.8 + rtt * 0.2 : rtt; break; }
    case 'CMD': {
      const seq = fnum(p[1]), thr = fnum(p[2]), brk = fnum(p[3]), st = fnum(p[4]), opd = fnum(p[5]);
      if (![seq, thr, brk, st, opd].every(finite) || opd < 0 || !ID_RE.test(p[6] || '')) break;   // ids are validated, never reflected raw; non-finite or negative uplink delay: dropped (4.2)
      // 6.2: only the controlling station's commands act and feed the uplink / loop windows (any station while nobody controls)
      if (S.armed && S.op && p[6] !== S.op) break;
      if (seq <= S.cmd.seq && S.cmd.seq - seq < 1000) break; // old / reordered
      S.cmd = { seq, thr: Math.min(1, Math.max(0, thr)), brk: Math.min(1, Math.max(0, brk)), st: Math.min(1, Math.max(-1, st)), t: Date.now(), opd };
      S.cmdSeen = true; S.cmdT = Date.now();
      if (!S.armed) S.op = p[6];
      S.up = S.up * 0.9 + (S.cmd.opd + S.rtt / 2) * 0.1; S.lastUpT = Date.now();
      // car-measured command loop (4.2): the 7th field is mandatory (6.2); without it the loop sample goes stale
      const echo = fnum(p[7]);
      if (finite(echo) && echo > 0) { const loop = vnow() - echo; if (loop >= 0 && loop <= 10000) { S.loopList.push(loop); if (S.loopList.length > 40) S.loopList.shift(); S.lastLoopT = Date.now(); } }
      break;
    }
    case 'PERC': {   // PERC <d_m> <label> <conf>: d 0.5..200 or -1 (detector running, path clear)
      const d = fnum(p[1]), conf = fnum(p[3]);
      if (!finite(d) || !(d === -1 || (d >= 0.5 && d <= 200)) || !/^[a-z_]{1,15}$/.test(p[2] || '') || !finite(conf) || conf < 0 || conf > 100 || p.length !== 4) break;
      S.perc = { d, label: p[2], conf: Math.round(conf), t: Date.now() };
      break;
    }
    case 'GPS': {    // GPS <speed_mps> <lat> <lon> <acc_m> <hdg_deg>
      const v = fnum(p[1]), lat = fnum(p[2]), lon = fnum(p[3]), acc = fnum(p[4]), hdg = fnum(p[5]);
      if (![v, lat, lon, acc, hdg].every(finite) || v < 0 || v > 150 || Math.abs(lat) > 90 || Math.abs(lon) > 180 || acc < 0 || !(hdg === -1 || (hdg >= 0 && hdg <= 360)) || p.length !== 6) break;
      S.gps = { v, lat, lon, acc, hdg, t: Date.now() };
      break;
    }
    case 'ARM': if (ID_RE.test(p[1] || '')) tryArm(p[1]); else evt('ARM_REJECTED', 'invalid station id'); break;
    case 'HANDOVER': if (ID_RE.test(p[1] || '') && ID_RE.test(p[2] || '')) { S.op = p[2]; evt('HANDOVER', `${p[1]} -> ${p[2]}`); } break;
    case 'INJECT':
      if (p[1] === 'cam_range') {
        const v = fnum(p[2]);
        if (finite(v) && v >= 0 && v <= S.CAM_DEFAULT) { S.camRange = v; evt('INJECT', 'cam_range ' + S.camRange); }
        else evt('INJECT_REJECTED', 'cam_range ' + p[2] + ' (may only tighten, <= ' + S.CAM_DEFAULT + ' m)');
      } else if (p[1] === 'lat_mrm') {
        const v = fnum(p[2]);
        if (finite(v) && v > 0 && v <= 600) { S.lat_mrm = v; evt('INJECT', 'lat_mrm ' + v); }
        else evt('INJECT_REJECTED', 'lat_mrm ' + p[2] + ' (may only tighten, <= 600 ms)');
      }
      else if (p[1] === 'reset' && S.v < 0.1 && S.mode !== 'MRM') {   // same rule as the QNX envelope
        Object.assign(S, { x: MAP.start.x, y: MAP.start.y, hdg: MAP.start.hdg || 0, v: 0, a: 0, steer: 0,
          armed: false, op: '', mode: 'DISARMED', mrm_reason: '', hazard: false });
        evt('VEHICLE_RESET', 'vehicle at standstill, disarmed');
      }
      break;
  }
}

function tryArm(id) {
  const healthy = (Date.now() - (S.cmdT || 0)) < 300 && S.total < 600;
  if (S.v < 0.5 && healthy) {
    S.armed = true; S.op = id; S.mode = 'NORMAL'; S.hazard = false; S.mrm_reason = '';
    evt('ARM_ACCEPTED', 'operator ' + id);
  } else evt('ARM_REJECTED', `v=${S.v.toFixed(1)} healthy=${healthy}`);
}

// G2G arrives on the video channel: G2G <frame> <g2g> <cam> <tv_cap>
function onVideoLine(payload) {
  const p = payload.trim().split(' ');
  if (p[0] !== 'G2G') return;
  const g = fnum(p[2]);
  if (!finite(g) || g < 0 || g > 60000) return;
  S.g2g = g; S.lastG2g = Date.now(); S.haveG2g = true;
  S.g2gList.push(g); if (S.g2gList.length > 40) S.g2gList.shift();
  // 5.3 / 6.2: car-measured video loop (path 'vloop') from the echoed frame-header tv_cap (accepted only for 0 <= loop <= 10 s)
  const tvc = fnum(p[4]);
  if (finite(tvc) && tvc > 0) { const loop = vnow() - tvc; if (loop >= 0 && loop <= 10000) { S.vloopList.push(loop); if (S.vloopList.length > 40) S.vloopList.shift(); S.lastVloopT = Date.now(); S.vloopN = (S.vloopN || 0) + 1; if (process.argv.includes('--debug') && S.vloopN % 40 === 1) console.log('video loop', loop, 'ms (tv_cap', tvc + ')'); } }
}
const linkCh = chan('link', LINK, onLinkLine), videoCh = chan('video', VIDEO, onVideoLine);

setInterval(() => txl('HELLO link 1'), 1000);
setInterval(() => txv('HELLO video 1'), 500);
let pingSeq = 0;
setInterval(() => txl(`PING ${++pingSeq} ${vnow()}`), 100);
setInterval(() => txl('MAP ' + JSON.stringify(MAP)), 5000);
setTimeout(() => evt('BOOT', 'vehicle emulator online'), 400);

// ---- v2 anticipation: learned connectivity grid + trend
const COV = { cell: 10, x0: -200, y0: -120, w: 40, h: 24 };
COV.v = new Array(COV.w * COV.h).fill(0);
const ZONE = { x: 140, y: 0, r: 28, extra: 320 }; // modelled dead zone on the right-hand straight
const cellIdx = (x, y) => { const ix = Math.floor((x - COV.x0) / COV.cell), iy = Math.floor((y - COV.y0) / COV.cell); return (ix < 0 || iy < 0 || ix >= COV.w || iy >= COV.h) ? -1 : iy * COV.w + ix; };
const totHist = [];
function anticipate(now) {
  totHist.push([now, S.total]); while (totHist.length && now - totHist[0][0] > 1000) totHist.shift();
  const a = totHist[0], dtS = (now - a[0]) / 1000;
  S.trend = dtS > 0.3 ? (S.total - a[1]) / dtS : 0;
  S.pred = Math.max(S.total, S.total + S.trend * 0.5);
  const ci = cellIdx(S.x + Math.cos(S.hdg) * S.v * 2, S.y + Math.sin(S.hdg) * S.v * 2);
  S.ahead = ci >= 0 ? COV.v[ci] : 0;
  S.used = Math.min(Math.max(S.total, S.pred, S.ahead), S.total + 400);
  S.ant = (S.ahead > S.total + 30 && S.used >= S.ahead - 0.5) ? 'coverage' : (S.pred > S.total + 30 ? 'trend' : '');
  const here = cellIdx(S.x, S.y);
  if (here >= 0) COV.v[here] = COV.v[here] ? Math.round(COV.v[here] * 0.7 + S.total * 0.3) : Math.round(S.total);
}
setInterval(() => txl('COV ' + JSON.stringify(COV)), 2000);

// ---- latency + envelope
function p95(a) { if (!a.length) return 0; const s = a.slice().sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(0.95 * s.length))]; }
S.total = 190;
let fenceBreached = false, colliding = false;

// The v_max function: physics (stop within d_free - margin given the latency the envelope uses), capped at 80 km/h, bounded by the
// StVFernLV 2.6.3 adapted speed, with the creep speed. Used for the simulated car AND for shadow mode.
function envelopeVmax(dFree, usedMs, totalMs) {
  const tl = usedMs / 1000, d = Math.max(0, dFree - MARGIN);
  let v = Math.min(V_CAP, Math.max(0, A_BRAKE * (-tl + Math.sqrt(tl * tl + 2 * d / A_BRAKE))));
  const alert = totalMs > 200, vAdapt = alert ? V_CAP * 0.2 / (totalMs / 1000) : V_CAP;
  v = Math.min(v, vAdapt);
  if (dFree > 1.2 && totalMs < 600) v = Math.max(v, 1.0);   // creep speed so the operator can steer around a blocker
  return { v, vAdapt, alert };
}
const percFresh = now => !!S.perc && now - S.perc.t < PERC_FRESH_MS;

function step(dt) {
  const now = Date.now();
  const p = p95(S.g2gList), gAge = S.lastG2g ? now - S.lastG2g : 0;
  // 6.2: latency is valid only if g2g, uplink, command loop, video loop and rtt are ALL fresh (< lat_stale_ms = 500 ms)
  const FRESH = 500, age = t => t ? now - t : Infinity;
  const valid = S.haveG2g && gAge < FRESH && age(S.lastUpT) < FRESH && age(S.lastLoopT) < FRESH && age(S.lastVloopT) < FRESH && age(S.lastPongT) < FRESH;
  const stale = !valid;
  const g2g = S.haveG2g ? (S.g2gList.length ? p : S.g2g) : 150;
  const loop95 = p95(S.loopList), vloop95 = p95(S.vloopList);
  const clientTot = stale ? Math.max(700, g2g + S.up) : g2g + S.up;
  // floor (4.2, 6.2): the client-reported values can never go below what the car measures itself
  const meas = Math.max(loop95, vloop95, S.rtt);
  S.floor = meas > clientTot ? (S.rtt >= loop95 && S.rtt >= vloop95 ? 'rtt' : (vloop95 > loop95 ? 'vloop' : 'loop')) : '';
  S.loop95 = loop95; S.vloop95 = vloop95;
  S.total = Math.max(clientTot, loop95, vloop95, S.rtt);
  if (Math.hypot(S.x - ZONE.x, S.y - ZONE.y) < ZONE.r) S.total += ZONE.extra;
  anticipate(now);
  const cmdAge = S.cmdT ? now - S.cmdT : 99999;

  const dx = Math.cos(S.hdg), dy = Math.sin(S.hdg);
  const inFence = pointInPoly(S.x, S.y, MAP.fence);
  const dFence = inFence ? rayPoly(S.x, S.y, dx, dy, MAP.fence, 200) : 0;
  const dObs = obsDist(), dCam = S.camRange;
  // 9.1: a fresh perception distance may only TIGHTEN the free distance (never loosen it)
  const dOwn = Math.min(dCam, dObs, dFence), dPerc = percFresh(now) && S.perc.d > 0 ? S.perc.d : Infinity;
  const dFree = Math.min(dOwn, dPerc);
  const tight = dPerc < dOwn - 0.05;
  if (tight && !S.percTight && now - S.percTightAt > 2000) { S.percTightAt = now; evt('PERCEPTION_TIGHTEN', `${S.perc.label} ${S.perc.d.toFixed(1)} m: free distance ${dOwn.toFixed(1)} -> ${dFree.toFixed(1)} m`); }
  S.percTight = tight;
  // 4.3: StVFernLV Annex 1 2.6.3 adapted speed, enforced as v_max = min(physics, v_adapt)
  S.latSum = S.total; S.latAlert = S.latSum > 200;
  const env = envelopeVmax(dFree, S.used, S.total);
  S.vAdapt = env.vAdapt;
  let vmax = env.v;

  // MRM triggers
  if (S.armed && S.mode !== 'MRM') {
    if (cmdAge > 300) startMrm(`cmd stale ${cmdAge} ms > 300 ms`);
    else if (stale) startMrm('latency stale (a car-measured sample is missing)');
    else if (S.total > S.lat_mrm) startMrm(`latency ${Math.round(S.total)} ms > ${S.lat_mrm} ms`);
    else if (!inFence && !fenceBreached) { fenceBreached = true; startMrm('geofence breach'); }
  }
  if (inFence) fenceBreached = false;

  let thr = 0, brk = 0, st = 0, src = 'OPERATOR', clamp = false;
  if (S.mode === 'MRM') {
    brk = 0.45; src = 'MRM'; st = 0;
    if (S.v < 0.05) { S.v = 0; S.mode = 'SAFE_STOP'; S.src = 'MRM'; S.armed = false; evt('SAFE_STOP', 'vehicle stopped, awaiting ARM'); }
  } else if (S.armed) {
    thr = S.cmd.thr; brk = S.cmd.brk; st = S.cmd.st;
    if (S.v > vmax - 0.15 && thr > 0) { thr = 0; clamp = true; src = 'ENVELOPE'; }
    if (S.v > vmax + 0.05) { brk = Math.max(brk, Math.min(1, (S.v - vmax) / 1.5 + 0.1)); clamp = true; src = 'ENVELOPE'; }
  } else { brk = S.mode === 'SAFE_STOP' ? 0.6 : 0.3; }
  if (S.mode === 'SAFE_STOP') { src = 'MRM'; }

  // kinematics
  let a = thr * 3.0 - brk * 8.0;
  if (S.v > 0) a -= 0.25 + 0.015 * S.v * S.v / 4;
  S.a = a;
  S.v = Math.max(0, S.v + a * dt);
  const delta = -st * 0.5 / (1 + S.v / 8); // steer: -1 = left (counter-clockwise, +hdg)
  S.hdg += S.v / WHEEL * Math.tan(delta) * dt;
  S.x += Math.cos(S.hdg) * S.v * dt; S.y += Math.sin(S.hdg) * S.v * dt;
  S.steer = st;

  // collision check
  let hit = null;
  for (const o of MAP.obstacles) if (Math.hypot(o.x - S.x, o.y - S.y) < o.r + 1.0) hit = o;
  if (hit && !colliding) { colliding = true; evt('COLLISION', hit.label); S.v = 0; if (S.armed && S.mode !== 'MRM') startMrm('collision'); }
  if (!hit) colliding = false;

  if (S.mode === 'NORMAL' || S.mode === 'LIMITED') S.mode = vmax < V_CAP - 1.0 ? 'LIMITED' : 'NORMAL';
  if (S.mode === 'NORMAL' || S.mode === 'LIMITED') S.src = src;
  S.vmax = vmax; S.clamp = clamp; S.cmdAge = cmdAge;
  S.dFree = dFree; S.dCam = dCam; S.dObs = dObs; S.dFence = dFence; S.inFence = inFence; S.gAge = gAge; S.stale = stale; S.p95 = p;
  shadowStep(now, stale);
  if (clamp && !S.clampLogged) { S.clampLogged = true; evt('ENVELOPE_INTERVENTION', `operator demand limited: v=${(S.v * 3.6).toFixed(1)} km/h v_max=${(vmax * 3.6).toFixed(1)} km/h | lat ${Math.round(S.used)} ms | free ${dFree.toFixed(0)} m`); }
  if (!clamp && S.clampLogged) { S.clampLogged = false; evt('ENVELOPE_RELEASE', 'operator demand within envelope'); }
}
// ---- shadow mode (9.2): the phone's GPS speed is the REAL car's speed; Tether never actuates, it reports what it WOULD do.
// shadow v_max = the same envelope function, with free distance = min(cam_range, fresh perception d) and the measured latency.
function shadowStep(now, stale) {
  const g = S.gps, sh = S.sh, on = !!g && now - g.t < GPS_FRESH_MS;
  if (on && !sh.on) { sh.on = true; sh.state = 'OK'; sh.limit_n = 0; sh.stop_n = 0; sh.evAt = {}; evt('SHADOW_START', `GPS fix acc ${g.acc.toFixed(0)} m, ${(g.v * 3.6).toFixed(0)} km/h`); }
  if (!on && sh.on) { sh.on = false; evt('SHADOW_END', `would limit ${sh.limit_n}x, would stop ${sh.stop_n}x`); sh.v = 0; sh.vmax = 0; sh.state = 'OK'; sh.reason = ''; }
  if (!sh.on) return;
  const dPerc = percFresh(now) && S.perc.d > 0 ? S.perc.d : Infinity;
  const dFree = Math.min(S.camRange, dPerc);
  const env = envelopeVmax(dFree, S.used, S.total);
  sh.v = g.v; sh.vmax = Math.min(80 / 3.6, env.v); sh.lat = g.lat; sh.lon = g.lon;
  let st = 'OK', why = '';
  if (g.v > 0.5 && (stale || S.total > S.lat_mrm)) { st = 'STOP'; why = stale ? 'latency stale (a car-measured sample is missing: is an operator page open?)' : `latency ${Math.round(S.total)} ms > ${S.lat_mrm} ms`; }
  else if (g.v > sh.vmax + 0.5) { st = 'LIMIT'; why = `${(g.v * 3.6).toFixed(0)} km/h > v_max ${(sh.vmax * 3.6).toFixed(0)} km/h (free ${dFree.toFixed(0)} m, latency ${Math.round(S.used)} ms${dPerc < S.camRange ? ', perception ' + S.perc.label : ''})`; }
  if (st !== sh.state && st !== 'OK' && now - (sh.evAt[st] || 0) > 2000) {   // counts transitions into LIMIT / STOP
    sh.evAt[st] = now;
    if (st === 'LIMIT') { sh.limit_n++; evt('SHADOW_WOULD_LIMIT', why); } else { sh.stop_n++; evt('SHADOW_WOULD_STOP', why); }
  }
  sh.state = st; sh.reason = st === 'OK' ? '' : why;
}
function startMrm(reason) {
  S.mode = 'MRM'; S.src = 'MRM'; S.hazard = true; S.mrm_reason = reason;
  evt('MRM_START', reason);
}
function tel() {
  const r = x => +x.toFixed(2);
  const o = {
    t: vnow(), x: r(S.x), y: r(S.y), hdg: +S.hdg.toFixed(4), v: r(S.v), a: r(S.a), steer: r(S.steer),
    v_max: r(S.vmax || 0), v_cap: +V_CAP.toFixed(2), mode: S.mode, src: S.mode === 'MRM' || S.mode === 'SAFE_STOP' ? 'MRM' : S.src, hazard: S.mode === 'MRM' || S.mode === 'SAFE_STOP',
    tv: vnow(), lat_sum: Math.round(S.latSum || S.total), lat_alert: !!S.latAlert, v_adapt: r(S.vAdapt || V_CAP), auth_rej: authRej,
    lat: { loop: Math.round(S.loop95 || 0), vloop: Math.round(S.vloop95 || 0), floor: S.floor || '', g2g: Math.round(S.g2g), up: Math.round(S.up), total: Math.round(S.total), p95: Math.round(S.p95 || S.g2g), age: Math.round(S.gAge || 0), stale: !!S.stale, rtt: Math.round(S.rtt), trend: Math.round(S.trend || 0), pred: Math.round(S.pred || S.total), ahead: Math.round(S.ahead || 0), used: Math.round(S.used || S.total), ant: S.ant || '' },
    cov_n: COV.v.filter(x => x > 0).length,
    d_free: r(S.dFree), d_cam: r(S.dCam), d_obs: r(S.dObs), d_fence: r(S.dFence),
    clamp: !!S.clamp, in_fence: !!S.inFence, op: S.op, cmd_age: Math.min(99999, Math.round(S.cmdAge || 0)), armed: S.armed,
    mrm_reason: S.mode === 'MRM' ? S.mrm_reason : '', seq: ++S.seq,
    perc: (() => { const f = percFresh(Date.now()); return { on: f, d: f ? S.perc.d : -1, label: f ? S.perc.label : 'none', tight: f && !!S.percTight }; })(),
    shadow: { on: S.sh.on, v: r(S.sh.v), v_max: r(S.sh.vmax), state: S.sh.state, limit_n: S.sh.limit_n, stop_n: S.sh.stop_n, lat: S.sh.on && S.gps ? S.gps.lat : 0, lon: S.sh.on && S.gps ? S.gps.lon : 0, reason: S.sh.reason },
  };
  txl('TEL ' + JSON.stringify(o));
}
let last = Date.now();
setInterval(() => { const n = Date.now(), dt = Math.min(0.1, (n - last) / 1000); last = n; step(dt); }, 20);
setInterval(tel, 50);
console.log(`vehicle emulator -> ${HOST} link:${LINK} video:${VIDEO} (TLS 1.3, pki ${PKI})`);
