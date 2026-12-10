#!/usr/bin/env node
'use strict';
/*
 * TETHER station server — zero dependencies.
 *   HTTPS :8443 (+ HTTP :8080)  static files + WebSocket /ws  (browsers)
 *   TLS 1.3 (mutual certs) TCP :47000 link, :47001 video          (vehicle, docs/PROTOCOL.md section 5)
 * Contract: docs/PROTOCOL.md
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const tls = require('tls');
const cp = require('child_process');

// ---------------------------------------------------------------- CLI
function arg(name, def) {
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--' + name && i + 1 < a.length) return a[i + 1];
    if (a[i].startsWith('--' + name + '=')) return a[i].slice(name.length + 3);
  }
  return def;
}
if (process.argv.includes('--help') || process.argv.includes('-h')) {
  console.log('usage: node server.js [--http-port 8080] [--https-port 8443] [--link-port 47000] [--video-port 47001] [--pki <dir>] [--bind 0.0.0.0] [--http-bind 127.0.0.1] [--san ip1,ip2] [--token <hex>]  (--udp-link/--udp-video are accepted as aliases of --link-port/--video-port)');
  process.exit(0);
}
const CFG = {
  httpPort: +arg('http-port', 8080),
  httpsPort: +arg('https-port', 8443),
  linkPort: +arg('link-port', arg('udp-link', 47000)),
  videoPort: +arg('video-port', arg('udp-video', 47001)),
  bind: arg('bind', '0.0.0.0'),
  // 6.4: plain HTTP is loopback-only unless --http-bind says otherwise; LAN clients use HTTPS 8443 / lan-proxy 9443
  httpBind: arg('http-bind', '127.0.0.1'),
};
const PUBLIC = path.join(__dirname, 'public');
const REPO = path.join(__dirname, '..');
const TOKEN_FILE = path.join(__dirname, '.token');
const CERTS = path.join(__dirname, 'certs');
const UP_TIMEOUT = 2000;

const t0 = Date.now();
const log = (...a) => console.log(((Date.now() - t0) / 1000).toFixed(1).padStart(7) + 's', ...a);
// ---------------------------------------------------------------- PKI (docs/PROTOCOL.md 5.1) + browser token (4.4)
const PKI_DIR = path.resolve(arg('pki', path.join(REPO, 'pki')));
function loadPki() {
  try {
    return { ca: fs.readFileSync(path.join(PKI_DIR, 'ca.crt')), cert: fs.readFileSync(path.join(PKI_DIR, 'station.crt')), key: fs.readFileSync(path.join(PKI_DIR, 'station.key')) };
  } catch (_) { return null; }
}
const PKI = loadPki();
const TOKEN = (() => {
  const t = arg('token', '');
  if (t) return String(t);
  return crypto.randomBytes(16).toString('hex');
})();
try { fs.writeFileSync(TOKEN_FILE, TOKEN + '\n', { mode: 0o600 }); fs.chmodSync(TOKEN_FILE, 0o600); } catch (e) { console.error('!! cannot write', TOKEN_FILE, e.message); }
function tokenOk(t) {
  if (typeof t !== 'string' || t.length !== TOKEN.length) return false;
  return crypto.timingSafeEqual(Buffer.from(t), Buffer.from(TOKEN));
}

process.on('uncaughtException', e => log('!! uncaught', e && e.stack || e));
process.on('unhandledRejection', e => log('!! unhandled', e && e.stack || e));

// ---------------------------------------------------------------- LAN + cert
function lanIPs() {
  const out = [];
  const ifs = os.networkInterfaces();
  for (const name of Object.keys(ifs)) for (const i of ifs[name] || []) {
    if (i.family === 'IPv4' && !i.internal) out.push({ name, ip: i.address });
  }
  const score = ip => /^192\.168\./.test(ip) ? 0 : /^10\./.test(ip) ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ? 2 : 3;
  out.sort((a, b) => score(a.ip) - score(b.ip));
  return out;
}

function findOpenssl() {
  const cands = ['openssl', 'C:/Program Files/Git/usr/bin/openssl.exe', 'C:/Program Files/Git/mingw64/bin/openssl.exe',
    'C:/Program Files (x86)/Git/usr/bin/openssl.exe'];
  for (const c of cands) {
    try {
      const r = cp.spawnSync(c, ['version'], { encoding: 'utf8' });
      if (r.status === 0) return c;
    } catch (_) { /* next */ }
  }
  return null;
}

function ensureCert(ips) {
  const keyP = path.join(CERTS, 'key.pem'), certP = path.join(CERTS, 'cert.pem'), ipsP = path.join(CERTS, 'ips.txt');
  const want = ips.slice().sort().join(',');
  let have = null;
  try { have = fs.readFileSync(ipsP, 'utf8').trim(); } catch (_) { /* none */ }
  const exists = fs.existsSync(keyP) && fs.existsSync(certP);
  // user-provided certs (no ips.txt) are never overwritten
  if (exists && (have === null || have === want)) return { key: fs.readFileSync(keyP), cert: fs.readFileSync(certP) };
  const ossl = findOpenssl();
  if (!ossl) { log('!! openssl not found; HTTPS disabled (put key.pem/cert.pem in station/certs/)'); return null; }
  fs.mkdirSync(CERTS, { recursive: true });
  const san = ['DNS:localhost', 'IP:127.0.0.1', ...ips.map(i => 'IP:' + i)];
  const conf = path.join(CERTS, 'openssl.cnf');
  fs.writeFileSync(conf, [
    '[req]', 'distinguished_name=dn', 'x509_extensions=v3', 'prompt=no',
    '[dn]', 'CN=tether-station', 'O=TETHER',
    '[v3]', 'subjectAltName=' + san.join(','), 'basicConstraints=CA:FALSE', 'keyUsage=digitalSignature,keyEncipherment', 'extendedKeyUsage=serverAuth',
  ].join('\n'));
  const r = cp.spawnSync(ossl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '825', '-keyout', keyP, '-out', certP, '-config', conf],
    { encoding: 'utf8' });
  if (r.status !== 0 || !fs.existsSync(certP)) { log('!! openssl failed:', (r.stderr || '').slice(0, 300)); return null; }
  fs.writeFileSync(ipsP, want);
  log('generated self-signed cert for', san.join(' '));
  return { key: fs.readFileSync(keyP), cert: fs.readFileSync(certP) };
}

// ---------------------------------------------------------------- state
const clients = new Set();
let impair = { delay_ms: 0, jitter_ms: 0, loss_pct: 0 };
let lastMap = null;        // JSON string (with type)
let lastCov = null;        // JSON string (with type)
const evtSeen = new Set(); // "seq:hash" of relayed recorder events
const evts = [];           // JSON strings
let lastTel = null;
let lastTelAt = 0;     // ms (station clock) of the last TEL, for /api/status
let rttMs = null;
let linkConn = null, videoConn = null; // the one authenticated TLS connection per channel
let linkUp = false, videoUp = false;
const stats = { cmd_in: 0, cmd_fwd: 0, cmd_drop: 0, frames_in: 0, frames_drop: 0, g2g_fwd: 0, g2g_rej: 0, tel: 0, auth_rej: 0, ws_rej: 0, tls_conn: 0, line_over: 0, cmd_rate: 0, tls_pending_rej: 0 };

// ---------------------------------------------------------------- WebSocket (RFC6455)
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MSG = 8 * 1024 * 1024;

function frame(op, payload) {
  const n = payload.length;
  let h;
  if (n < 126) { h = Buffer.allocUnsafe(2); h[1] = n; }
  else if (n < 65536) { h = Buffer.allocUnsafe(4); h[1] = 126; h.writeUInt16BE(n, 2); }
  else { h = Buffer.allocUnsafe(10); h[1] = 127; h.writeUInt32BE(0, 2); h.writeUInt32BE(n, 6); }
  h[0] = 0x80 | op;
  return Buffer.concat([h, payload]);
}

function wsSendRaw(c, buf, droppable) {
  const s = c.sock;
  if (!s || s.destroyed || !s.writable) return false;
  if (droppable && s.writableLength > 1.5 * 1024 * 1024) return false;
  try { s.write(buf); return true; } catch (_) { return false; }
}
const sendText = (c, str, droppable) => wsSendRaw(c, frame(1, Buffer.from(str)), droppable);
const sendJSON = (c, o) => sendText(c, JSON.stringify(o));

function handshake(req, socket) {
  const u = (req.url || '').split('?')[0];
  const key = req.headers['sec-websocket-key'];
  // 4.4: a browser sends Origin; it must be the host that served the page (blocks cross-site WebSocket hijacking).
  const origin = req.headers.origin;
  if (origin) {
    let oh = null;
    try { oh = new URL(origin).host; } catch (_) { /* invalid */ }
    if (!oh || oh.toLowerCase() !== String(req.headers.host || '').toLowerCase()) {
      stats.ws_rej++; log('ws refused: Origin', origin, 'Host', req.headers.host);
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return;
    }
  }
  if (u !== '/ws' || !key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return;
  }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  socket.setNoDelay(true);
  const c = {
    sock: socket, role: null, id: null, buf: Buffer.alloc(0), frag: null, fragLen: 0, lastPong: Date.now(),
    addr: (req.socket.remoteAddress || '').replace('::ffff:', ''), frames: 0, bytes: 0, fps: 0, kbps: 0, lastFrame: 0,
    w: 0, h: 0, lastCmd: 0, cmds: 0, cmdHz: 0, subVideo: false, closed: false, authed: false,
    preBytes: 0, tokens: CMD_BURST, tokT: Date.now(),
  };
  clients.add(c);
  // no hello with a valid token within 5 s: closed (4401)
  c.authTimer = setTimeout(() => { if (!c.authed) { stats.ws_rej++; closeClient(c, 4401); } }, AUTH_TIMEOUT_MS);
  socket.on('data', d => {
    try { onData(c, d); } catch (e) { log('ws parse error', e.message); closeClient(c, 1002); }
  });
  socket.on('error', () => { });
  socket.on('close', () => dropClient(c));
}

function closeClient(c, code) {
  if (c.closed) return;
  try { const b = Buffer.alloc(2); b.writeUInt16BE(code || 1000); c.sock.write(frame(8, b)); c.sock.end(); } catch (_) { /* gone */ }
  setTimeout(() => { try { c.sock.destroy(); } catch (_) { } }, 500);
  dropClient(c);
}
function dropClient(c) {
  if (c.closed) return;
  c.closed = true;
  clearTimeout(c.authTimer);
  clients.delete(c);
  if (c.role) log('ws -', c.role, c.id, c.addr);
}

function onData(c, d) {
  c.lastPong = Date.now(); // any inbound data proves liveness
  // 6.4: before an authenticated hello a socket may send at most 4 KiB in total (no large buffering for strangers)
  if (!c.authed) {
    c.preBytes += d.length;
    if (c.preBytes > PRE_HELLO_MAX) { stats.ws_rej++; log('ws refused: >4 KiB before hello from', c.addr); closeClient(c, 1009); return; }
  }
  c.buf = c.buf.length ? Buffer.concat([c.buf, d]) : d;
  for (;;) {
    const b = c.buf;
    if (b.length < 2) return;
    const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f, off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) {
      if (b.length < 10) return;
      const hi = b.readUInt32BE(2), lo = b.readUInt32BE(6);
      if (hi !== 0 || lo > MAX_MSG) { closeClient(c, 1009); return; }
      len = lo; off = 10;
    }
    if (len > MAX_MSG) { closeClient(c, 1009); return; }
    let mask = null;
    if (masked) { if (b.length < off + 4) return; mask = b.subarray(off, off + 4); off += 4; }
    if (b.length < off + len) return;
    let payload = Buffer.from(b.subarray(off, off + len)); // copy so unmasking does not touch the shared buffer
    if (mask) for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
    c.buf = b.subarray(off + len);

    if (op >= 8) { // control frames are never fragmented
      if (op === 8) { closeClient(c, 1000); return; }
      if (op === 9) wsSendRaw(c, frame(10, payload));
      if (op === 10) c.lastPong = Date.now();
      continue;
    }
    if (op === 0) { // continuation
      if (!c.frag) { closeClient(c, 1002); return; }
      c.frag.chunks.push(payload); c.fragLen += payload.length;
      if (c.fragLen > MAX_MSG) { closeClient(c, 1009); return; }
      if (fin) { const m = Buffer.concat(c.frag.chunks), o = c.frag.op; c.frag = null; c.fragLen = 0; onMessage(c, o, m); }
    } else if (op === 1 || op === 2) {
      if (!fin) { c.frag = { op, chunks: [payload] }; c.fragLen = payload.length; }
      else onMessage(c, op, payload);
    } else { closeClient(c, 1002); return; }
  }
}

// ---------------------------------------------------------------- impairment
// Applied to camera frames (toward operators) and operator->vehicle messages.
// Delay is REAL (frames/commands are really held back), so measured g2g / op_delay
// already include it; it is also reported separately as "injected".
function impaired(kind, fn) {
  const im = impair;
  if (im.loss_pct > 0 && Math.random() * 100 < im.loss_pct) { if (kind === 'video') stats.frames_drop++; else stats.cmd_drop++; return; }
  const d = im.delay_ms + (im.jitter_ms > 0 ? Math.random() * im.jitter_ms : 0);
  if (d < 1) fn(); else setTimeout(fn, d);
}

const num = (v, lo, hi, def) => { v = +v; return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def; };
// 6.1: one id grammar. Invalid ids are REJECTED by the callers (never clipped or rewritten).
const ID_RE = /^[A-Za-z0-9_-]{1,15}$/;
const safeId = (s, def) => (typeof s === 'string' && ID_RE.test(s)) ? s : def;
const CMD_HZ_MAX = 100, CMD_BURST = 20;   // 6.4: per-client cmd rate cap (token bucket)
const PRE_HELLO_MAX = 4096, AUTH_TIMEOUT_MS = 5000;

// ---------------------------------------------------------------- browser messages
function onMessage(c, op, payload) {
  if (op === 2) return c.authed ? onBinary(c, payload) : undefined;
  let m;
  try { m = JSON.parse(payload.toString('utf8')); } catch (_) { return; }
  if (!m || typeof m !== 'object') return;
  if (!c.authed && m.type !== 'hello') return;
  switch (m.type) {
    case 'hello': {
      if (c.authed) return;
      if (!tokenOk(m.token)) { stats.ws_rej++; log('ws refused: bad token from', c.addr); closeClient(c, 4401); return; }
      const role = ['operator', 'camera', 'mission'].includes(m.role) ? m.role : null;
      if (!role) return;
      // 6.1: an id that is present but not [A-Za-z0-9_-]{1,15} is refused, never clipped
      if (m.id !== undefined && m.id !== null && !(typeof m.id === 'string' && ID_RE.test(m.id))) {
        stats.ws_rej++; log('ws refused: bad id from', c.addr);
        sendJSON(c, { type: 'error', error: 'bad id' }); closeClient(c, 4400); return;
      }
      const id = safeId(m.id, role === 'operator' ? 'ipad1' : role === 'camera' ? 'phone1' : 'tv');
      // 4.4: ids are unique per role. A live socket owns its id; a reconnect from the same address may replace
      // a socket that has gone silent (half-open after a network drop: clients sync every 2 s).
      for (const o of clients) {
        if (o === c || o.closed || o.role !== role || o.id !== id) continue;
        if (o.addr === c.addr && Date.now() - o.lastPong > 4000) closeClient(o, 1000);
        else { sendJSON(c, { type: 'error', error: 'id in use' }); closeClient(c, 4409); return; }
      }
      c.authed = true; clearTimeout(c.authTimer);
      c.role = role; c.id = id;
      log('ws +', role, c.id, c.addr);
      if (lastMap) sendText(c, lastMap);
      if (lastCov) sendText(c, lastCov);
      for (const e of evts) sendText(c, e);
      sendJSON(c, statusObj());
      break;
    }
    case 'sync':
      sendJSON(c, { type: 'sync', c: m.c, s: Date.now() });
      break;
    case 'subscribe':
      c.subVideo = !!m.video;
      break;
    case 'cmd': {
      if (c.role !== 'operator') return;
      { // 6.4: at most 100 cmd/s per client; the excess is dropped
        const nowT = Date.now();
        c.tokens = Math.min(CMD_BURST, c.tokens + (nowT - c.tokT) * CMD_HZ_MAX / 1000); c.tokT = nowT;
        if (c.tokens < 1) { stats.cmd_drop++; stats.cmd_rate++; return; }
        c.tokens -= 1;
      }
      stats.cmd_in++; c.cmds++; c.lastCmd = Date.now();
      const thr = num(m.throttle, 0, 1, 0), brk = num(m.brake, 0, 1, 0), st = num(m.steer, -1, 1, 0);
      const seq = (num(m.seq, 0, 4294967295, 0)) >>> 0;
      const t = +m.t, id = c.id;
      const echo = Math.round(num(m.echo, 0, 9007199254740991, 0)); // newest displayed TEL.tv (4.2)
      impaired('cmd', () => {
        let d = Number.isFinite(t) ? Date.now() - t : 0;
        if (!(d >= 0)) d = 0; if (d > 10000) d = 10000;
        stats.cmd_fwd++;
        sendLink(`CMD ${seq} ${thr.toFixed(3)} ${brk.toFixed(3)} ${st.toFixed(3)} ${Math.round(d)} ${id} ${echo}`);
      });
      break;
    }
    case 'arm':
      if (c.role !== 'operator') return;
      log('ARM from', c.id);
      impaired('cmd', () => sendLink('ARM ' + c.id));
      break;
    case 'handover': {
      if (c.role !== 'operator') return;
      const to = safeId(m.to, null); if (!to) { sendJSON(c, { type: 'error', error: 'bad id' }); return; }
      log('HANDOVER', c.id, '->', to);
      impaired('cmd', () => sendLink(`HANDOVER ${c.id} ${to}`));
      break;
    }
    case 'g2g': {
      if (c.role !== 'operator') return;
      // 6.1: a malformed id is refused whoever controls
      if (m.cam !== undefined && m.cam !== null && !(typeof m.cam === 'string' && ID_RE.test(m.cam))) { stats.g2g_rej++; sendJSON(c, { type: 'error', error: 'bad id' }); return; }
      // 4.2: only the controlling operator's glass-to-glass counts (or any operator while nobody controls)
      const ctl = lastTel && typeof lastTel.op === 'string' ? lastTel.op : '';
      if (ctl && ctl !== '-' && ctl !== c.id) { stats.g2g_rej++; return; }
      const g = Math.round(num(m.g2g, 0, 60000, NaN));
      if (!Number.isFinite(g)) return;
      const fr = Math.round(num(m.frame, 0, 4294967295, 0));
      const cam = safeId(m.cam, 'cam');
      const tvc = Math.round(num(m.tv, 0, 9007199254740991, 0)); // frame header tv (5.3)
      stats.g2g_fwd++;
      sendVideo(`G2G ${fr} ${g} ${cam} ${tvc}`);
      break;
    }
    case 'impair': {
      if (c.role !== 'mission') return;
      impair = { delay_ms: num(m.delay_ms, 0, 5000, 0), jitter_ms: num(m.jitter_ms, 0, 2000, 0), loss_pct: num(m.loss_pct, 0, 100, 0) };
      log('IMPAIR', JSON.stringify(impair));
      broadcastStatus();
      break;
    }
    case 'inject': {
      if (c.role !== 'mission') return;
      const k = String(m.key || ''), v = String(m.value == null ? '' : m.value);
      if (/^[A-Za-z0-9_]{1,24}$/.test(k) && /^[A-Za-z0-9_.-]{1,24}$/.test(v)) sendLink(`INJECT ${k} ${v}`);
      break;
    }
    default: break;
  }
}

function onBinary(c, buf) {
  if (c.role !== 'camera') return;
  if (buf.length < 6) return;
  const hl = buf.readUInt32BE(0);
  if (hl < 2 || hl > 4096 || 4 + hl >= buf.length) return;
  let h;
  try { h = JSON.parse(buf.toString('utf8', 4, 4 + hl)); } catch (_) { return; }
  c.frames++; c.bytes += buf.length; c.lastFrame = Date.now(); c.w = h.w | 0; c.h = h.h | 0;
  stats.frames_in++;
  const out = frame(2, buf);
  impaired('video', () => {
    for (const o of clients) {
      if (o.closed || !(o.role === 'operator' || (o.role === 'mission' && o.subVideo))) continue;
      if (!wsSendRaw(o, out, true)) stats.frames_drop++;
    }
  });
}

// ---------------------------------------------------------------- TLS 1.3 link / video (docs/PROTOCOL.md 5.1)
const MAX_LINE = 64 * 1024;
const chanState = { link: { conn: null, last: 0 }, video: { conn: null, last: 0 } };
let tlsInfo = { protocol: null, cipher: null, peer_cn: null };

function connSend(conn, str) {
  if (!conn || conn.destroyed || !conn.writable) return;
  try { conn.write(str + '\n'); } catch (_) { /* gone */ }
}
const sendLink = s => connSend(chanState.link.conn, s);
const sendVideo = s => connSend(chanState.video.conn, s);

function broadcast(str, droppable) {
  const f = frame(1, Buffer.from(str));
  for (const c of clients) if (c.role) wsSendRaw(c, f, droppable);
}

function onLinkLine(line) {
  const s = line.trim();
  if (!s) return;
  try {
    const sp = s.indexOf(' ');
    const verb = sp < 0 ? s : s.slice(0, sp), rest = sp < 0 ? '' : s.slice(sp + 1);
    switch (verb) {
      case 'PING': {
        const p = rest.split(' ');
        sendLink(`PONG ${p[0]} ${p[1] || 0}`);
        break;
      }
      case 'TEL': {
        const o = JSON.parse(rest);
        if (!o || typeof o !== 'object') return;
        stats.tel++;
        lastTel = o; lastTelAt = Date.now();
        if (o.lat && Number.isFinite(+o.lat.rtt)) rttMs = +o.lat.rtt;
        broadcast(JSON.stringify(Object.assign({ type: 'tel' }, o)), true); // includes camera clients (they echo tel.tv, 5.3)
        break;
      }
      case 'MAP': {
        const o = JSON.parse(rest);
        if (!o || typeof o !== 'object') return;
        lastMap = JSON.stringify(Object.assign({ type: 'map' }, o));
        broadcast(lastMap);
        break;
      }
      case 'COV': {
        const o = JSON.parse(rest);
        if (!o || typeof o !== 'object' || !Array.isArray(o.v)) return;
        lastCov = JSON.stringify(Object.assign({}, o, { type: 'cov' }));
        broadcast(lastCov, true);
        break;
      }
      case 'EVT': {
        const o = JSON.parse(rest);
        if (!o || typeof o !== 'object') return;
        // tether-link re-sends its last few events after an SLM restart: de-duplicate.
        const key = `${o.seq}:${o.hash}`;
        if (evtSeen.has(key)) return;
        evtSeen.add(key);
        if (evtSeen.size > 1000) evtSeen.delete(evtSeen.values().next().value);
        const str = JSON.stringify(Object.assign({}, o, { type: 'evt', etype: o.type }));
        evts.push(str); if (evts.length > 1000) evts.shift();
        broadcast(str);
        log('EVT', o.type, o.detail || '');
        break;
      }
      default: break; // HELLO etc: registration only
    }
  } catch (e) { /* malformed line: ignore */ }
}
const onVideoLine = () => { /* HELLO video: registration only */ };

const pendingByIp = new Map();
function releasePending(sock) {
  const t = (sock._parent && sock._parent._pendIp) ? sock._parent : sock;
  if (!t._pendIp) return;
  const ip = t._pendIp; t._pendIp = null;
  const n = (pendingByIp.get(ip) || 1) - 1;
  if (n <= 0) pendingByIp.delete(ip); else pendingByIp.set(ip, n);
}

function makeTlsServer(name, port, onLine) {
  const st = chanState[name];
  const srv = tls.createServer({
    ca: PKI.ca, cert: PKI.cert, key: PKI.key,
    minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3',
    requestCert: true, rejectUnauthorized: true,
    handshakeTimeout: 5000,   // 6.4
  }, sock => {
    // chain already verified against our CA (rejectUnauthorized); additionally require the vehicle identity (5.1)
    const peer = sock.getPeerCertificate();
    const cn = peer && peer.subject && peer.subject.CN;
    if (!sock.authorized || cn !== 'tether-vehicle') {
      stats.auth_rej++; log(name, 'refused: peer CN', cn, sock.authorizationError || '');
      sock.destroy(); return;
    }
    releasePending(sock);
    stats.tls_conn++;
    sock.setNoDelay(true);
    tlsInfo = { protocol: sock.getProtocol(), cipher: (sock.getCipher() || {}).name || null, peer_cn: cn };
    const old = st.conn;
    st.conn = sock; st.last = Date.now();
    if (old && old !== sock) { try { old.destroy(); } catch (_) { } }
    log(name, 'vehicle connected from', (sock.remoteAddress || '').replace('::ffff:', ''), tlsInfo.protocol, tlsInfo.cipher);
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', d => {
      st.last = Date.now();
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line.length > MAX_LINE) { stats.line_over++; sock.destroy(); return; }
        onLine(line);
      }
      if (buf.length > MAX_LINE) { stats.line_over++; log(name, 'oversize line: dropping connection'); sock.destroy(); }
    });
    sock.on('error', () => { });
    sock.on('close', () => { if (st.conn === sock) { st.conn = null; log(name, 'vehicle disconnected'); } });
  });
  srv.maxConnections = 16;   // 6.4
  // 6.4: at most 4 connections per source IP that have not completed an authenticated handshake
  srv.on('connection', raw => {
    const ip = (raw.remoteAddress || '').replace('::ffff:', '');
    const n = (pendingByIp.get(ip) || 0) + 1;
    if (n > 4) { stats.tls_pending_rej++; raw.destroy(); return; }
    pendingByIp.set(ip, n);
    raw._pendIp = ip;
    raw.once('close', () => releasePending(raw));
  });
  srv.on('tlsClientError', (e, sock) => { stats.auth_rej++; log(name, 'TLS handshake refused:', (e && e.message || '').slice(0, 80)); try { sock.destroy(); } catch (_) { } }); // a listener takes over destroying the socket
  srv.on('error', e => log('!! tls', name, e.message));
  srv.listen(port, CFG.bind, () => log(`TLS 1.3 ${name} listening on ${CFG.bind}:${port} (client certificate required)`));
  return srv;
}
if (!PKI) log('!! no usable PKI in ' + PKI_DIR + ' (ca.crt, station.crt, station.key): the vehicle link is DISABLED. Run scripts/gen-pki.sh');
else {
  makeTlsServer('link', CFG.linkPort, onLinkLine);
  makeTlsServer('video', CFG.videoPort, onVideoLine);
}

// ---------------------------------------------------------------- status
let lastStatusT = Date.now();
function statusObj() {
  const now = Date.now();
  const cams = [], ops = [];
  for (const c of clients) {
    if (c.role === 'camera') cams.push({ id: c.id, fps: +c.fps.toFixed(1), kbps: Math.round(c.kbps), w: c.w, h: c.h, age_ms: c.lastFrame ? now - c.lastFrame : null });
    else if (c.role === 'operator') ops.push({ id: c.id, cmd_hz: Math.round(c.cmdHz), age_ms: c.lastCmd ? now - c.lastCmd : null });
  }
  return {
    type: 'status', link_up: linkUp, video_up: videoUp, rtt_ms: rttMs, cameras: cams, operators: ops,
    impair: Object.assign({}, impair), t: now,
    mission_count: [...clients].filter(c => c.role === 'mission').length,
    counters: Object.assign({}, stats), auth_rej: stats.auth_rej, key_ok: !!PKI, tls: tlsInfo,
  };
}
function broadcastStatus() { broadcast(JSON.stringify(statusObj())); }

setInterval(() => {
  const now = Date.now(), dt = (now - lastStatusT) / 1000; lastStatusT = now;
  for (const c of clients) {
    if (c.role === 'camera') { c.fps = c.frames / dt; c.kbps = c.bytes * 8 / 1000 / dt; c.frames = 0; c.bytes = 0; }
    if (c.role === 'operator') { c.cmdHz = c.cmds / dt; c.cmds = 0; }
  }
  // up = authenticated connection AND something heard within UP_TIMEOUT (a half-open TCP peer goes DOWN)
  const lc = chanState.link, vc = chanState.video;
  const lu = !!lc.conn && now - lc.last < UP_TIMEOUT, vu = !!vc.conn && now - vc.last < UP_TIMEOUT;
  if (lu !== linkUp) log('link', lu ? 'UP' : 'DOWN');
  if (vu !== videoUp) log('video', vu ? 'UP' : 'DOWN');
  linkUp = lu; videoUp = vu;
  if (!lu) rttMs = null;
  broadcastStatus();
}, 500);

// WS keepalive
setInterval(() => {
  const now = Date.now();
  for (const c of clients) {
    if (now - c.lastPong > 45000) { closeClient(c, 1001); continue; }
    wsSendRaw(c, frame(9, Buffer.from('k')));
  }
}, 15000);

// ---------------------------------------------------------------- HTTP(S)
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};
function handler(req, res) {
  try {
    let u = decodeURIComponent((req.url || '/').split('?')[0]);
    if (u === '/api/info') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ips: lanIPs().map(i => i.ip), httpsPort: CFG.httpsPort, httpPort: CFG.httpPort, t: Date.now() }));
      return;
    }
    if (u === '/api/status') {   // token-protected: used by scripts/preflight.sh
      const k = new URL(req.url, 'http://x').searchParams.get('k') || req.headers['x-tether-token'] || '';
      if (!tokenOk(String(k))) { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('token required (?k=)'); return; }
      const t = lastTel || {};
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(Object.assign(statusObj(), {
        tel: lastTel ? { age_ms: Date.now() - (lastTelAt || 0), mode: t.mode, v_max: t.v_max, lat: t.lat, armed: t.armed, collisions: t.collisions } : null,
        map: !!lastMap, events: evts.length,
      })));
      return;
    }
    if (u === '/api/events' || u === '/api/report') {
      const k = new URL(req.url, 'http://x').searchParams.get('k') || req.headers['x-tether-token'] || '';
      if (!tokenOk(String(k))) { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('token required (?k=)'); return; }
    }
    if (u === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end('[' + evts.join(',') + ']');
      return;
    }
    if (u === '/api/report') {
      const html = require('../tools/trip-report.js').buildReport({
        events: evts.map(e => JSON.parse(e)), tel: lastTel, cov: lastCov ? JSON.parse(lastCov) : null,
        map: lastMap ? JSON.parse(lastMap) : null, generatedAt: Date.now(),
      });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    if (u === '/') u = '/index.html';
    const fp = path.normalize(path.join(PUBLIC, u));
    if (!fp.startsWith(PUBLIC + path.sep) && fp !== PUBLIC) { res.writeHead(403); res.end('forbidden'); return; }
    fs.readFile(fp, (err, data) => {
      if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('not found'); return; }
      res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(data);
    });
  } catch (e) { res.writeHead(400); res.end('bad request'); }
}

function listen(srv, port, label, bind) {
  bind = bind || CFG.bind;
  srv.on('upgrade', (req, sock) => { try { handshake(req, sock); } catch (e) { sock.destroy(); } });
  srv.on('clientError', (e, sock) => { try { sock.destroy(); } catch (_) { } });
  srv.on('error', e => log('!! ' + label, e.code || e.message));
  srv.listen(port, bind, () => log(`${label} listening on ${bind}:${port}`));
}

const ips = lanIPs();
// Extra certificate names: --san 192.168.1.20,10.0.0.5, and when running in WSL2
// the Windows LAN addresses (phones reach the station through station/lan-proxy.js).
function extraSans() {
  const out = String(arg('san', '')).split(',').map(x => x.trim()).filter(x => /^\d+\.\d+\.\d+\.\d+$/.test(x));
  try {
    if (/microsoft/i.test(fs.readFileSync('/proc/version', 'utf8'))) {
      const r = cp.spawnSync('powershell.exe', ['-NoProfile', '-Command',
        "Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.InterfaceAlias -notmatch 'vEthernet|Loopback|WSL' -and $_.IPAddress -notlike '169.254*' } | ForEach-Object { $_.IPAddress }"],
        { encoding: 'utf8', timeout: 8000 });
      for (const ip of (r.stdout || '').split(/\s+/)) if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) out.push(ip);
      if (out.length) log('WSL2: Windows LAN addresses ' + out.join(', ') + ' (run `node station/lan-proxy.js` on Windows, then use https://<windows-ip>:9443/)');
    }
  } catch (_) { /* not WSL */ }
  return out;
}
listen(http.createServer(handler), CFG.httpPort, 'HTTP', CFG.httpBind);
const cert = ensureCert([...new Set(ips.map(i => i.ip).concat(extraSans()))]);
if (cert) {
  const hs = https.createServer(Object.assign({ handshakeTimeout: 5000 }, cert), handler);
  hs.maxConnections = 128; // browsers hold several keep-alive sockets; the 16-connection cap is for the vehicle TLS servers
  listen(hs, CFG.httpsPort, 'HTTPS');
}

setTimeout(() => {
  const L = '='.repeat(66);
  console.log('\n' + L);
  console.log('  TETHER STATION');
  console.log(L);
  const hosts = ips.length ? ips.map(i => i.ip) : ['localhost'];
  for (const h of hosts) {
    console.log(`  [${(ips.find(i => i.ip === h) || { name: 'lo' }).name}]`);
    if (cert) {
      console.log(`    operator (iPad)  https://${h}:${CFG.httpsPort}/operator.html?k=${TOKEN}`);
      console.log(`    camera  (phone)  https://${h}:${CFG.httpsPort}/camera.html?k=${TOKEN}`);
      console.log(`    mission (TV)     https://${h}:${CFG.httpsPort}/mission.html?k=${TOKEN}`);
    } else console.log(`    http://${h}:${CFG.httpPort}/?k=${TOKEN}   (no HTTPS: phone camera and tilt need it)`);
  }
  console.log(`  laptop (no cert prompt)  http://localhost:${CFG.httpPort}/?k=${TOKEN}   (plain HTTP bound to ${CFG.httpBind} only; LAN devices use https)`);
  console.log(`  session token: ${TOKEN}  (also in ${TOKEN_FILE}); every page needs ?k=<token>. Behind lan-proxy use https://<windows-ip>:9443/...?k=${TOKEN}`);
  console.log(L);
  console.log('  !! FIRST TIME ON EACH DEVICE: the certificate is self-signed.');
  console.log('  !! Open the https:// URL, tap "Advanced" -> "Proceed / Visit this website".');
  console.log('  !! Camera (getUserMedia) and tilt sensors only work over https or localhost.');
  console.log(`  Vehicle TLS 1.3 (mutual certs, ${PKI_DIR}): link ${CFG.linkPort}, video ${CFG.videoPort}   (impairment is REAL delay/loss, labeled "injected")`);
  console.log(L + '\n');
}, 300);
