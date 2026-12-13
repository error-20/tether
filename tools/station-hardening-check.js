#!/usr/bin/env node
'use strict';
/*
 * Station hardening probes (docs/PROTOCOL.md 6.1, 6.4). Run against a station started on throw-away ports:
 *   node tools/station-hardening-check.js --http-port 8092 --link-port 47300 [--pid <station pid>] [--tokens-file <path>]
 * Checks: a 7 MB frame before hello closes the socket (and memory does not balloon, with --pid); more than 4 KiB before
 * hello closes; ids that are too long / contain a dot / a space are rejected (hello, handover, g2g camera id); the cmd
 * rate cap (100 Hz) bites a flood but not a 50 Hz stream; an unauthenticated socket is closed after 5 s; silent TLS
 * connections are limited to 4 per IP and die at the 5 s handshake timeout. Role tokens (PROTOCOL 7.1): every wrong
 * token/role combination is refused (WS hello and HTTP pages/APIs), the right ones are accepted, a camera or mission
 * token cannot drive, the launcher is loopback/admin only, and the camera sensor delay (7.2) is clamped and only ever
 * added to g2g. Protocol 9: perc / gps messages only from the camera role, malformed values dropped, rate caps (10 / 5 Hz),
 * and (when a vehicle or emulator is connected) a camera perc makes TEL.perc.on and a gps fix makes TEL.shadow.on. Exit code 0 / 1.
 */
const net = require('net'), crypto = require('crypto'), fs = require('fs');
const path = require('path');
function arg(n, d) { const a = process.argv.slice(2); const i = a.indexOf('--' + n); return i >= 0 ? a[i + 1] : d; }
const HP = +arg('http-port', 8080), LP = +arg('link-port', 47000), PID = arg('pid', '');
const TOK = require('./role-tokens').readTokens(arg);   // {operator, camera, mission, admin}
const rss = () => { if (!PID) return -1; try { return Math.round(+/VmRSS:\s+(\d+)/.exec(fs.readFileSync(`/proc/${PID}/status`, 'utf8'))[1] / 1024); } catch (_) { return -1; } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = [];
const check = (n, ok, d) => { res.push(ok); console.log((ok ? 'PASS ' : 'FAIL ') + n + (d ? '  (' + d + ')' : '')); };

function wsFrame(op, payload, mask = true) {
  const n = payload.length; let h;
  if (n < 126) h = Buffer.from([0x80 | op, (mask ? 0x80 : 0) | n]);
  else if (n < 65536) { h = Buffer.alloc(4); h[0] = 0x80 | op; h[1] = (mask ? 0x80 : 0) | 126; h.writeUInt16BE(n, 2); }
  else { h = Buffer.alloc(10); h[0] = 0x80 | op; h[1] = (mask ? 0x80 : 0) | 127; h.writeUInt32BE(n, 6); }
  const m = crypto.randomBytes(4); const p = Buffer.from(payload);
  for (let i = 0; i < p.length; i++) p[i] ^= m[i & 3];
  return Buffer.concat([h, m, p]);
}
function open() {
  return new Promise((res_, rej) => {
    const s = net.connect(HP, '127.0.0.1');
    const o = { s, buf: Buffer.alloc(0), closed: false, msgs: [], closeCode: null, t0: Date.now(), closedAt: 0 };
    s.on('data', d => {
      o.buf = Buffer.concat([o.buf, d]);
      if (!o.up) { const i = o.buf.indexOf('\r\n\r\n'); if (i < 0) return; o.up = true; o.buf = o.buf.subarray(i + 4); res_(o); }
      for (;;) { // parse server frames (unmasked)
        if (o.buf.length < 2) break; let len = o.buf[1] & 0x7f, off = 2;
        if (len === 126) { if (o.buf.length < 4) break; len = o.buf.readUInt16BE(2); off = 4; }
        if (o.buf.length < off + len) break;
        const op = o.buf[0] & 15, pl = o.buf.subarray(off, off + len); o.buf = o.buf.subarray(off + len);
        if (op === 1) o.msgs.push(pl.toString()); if (op === 8) o.closeCode = pl.readUInt16BE(0);
      }
    });
    s.on('error', () => { }); s.on('close', () => { o.closed = true; o.closedAt = Date.now(); });
    s.write(`GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${HP}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${crypto.randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    setTimeout(() => rej(new Error('no upgrade')), 3000);
  });
}
const hello = (role, id, token) => wsFrame(1, JSON.stringify({ type: 'hello', role, id, token: token === undefined ? TOK[role] : token }));
const status = async () => JSON.parse(await new Promise(r => { require('http').get(`http://127.0.0.1:${HP}/api/status?k=${TOK.mission}`, x => { let b = ''; x.on('data', d => b += d); x.on('end', () => r(b)); }); }));

(async () => {
  // 1. 7 MB frame before hello
  {
    const before = rss(); const o = await open();
    const hdr = Buffer.alloc(10); hdr[0] = 0x82; hdr[1] = 0x80 | 127; hdr.writeUInt32BE(7 * 1024 * 1024, 6);
    o.s.write(Buffer.concat([hdr, crypto.randomBytes(4)]));
    const chunk = crypto.randomBytes(64 * 1024); let sent = 0;
    for (let i = 0; i < 112 && !o.closed; i++) { o.s.write(chunk); sent += chunk.length; await sleep(2); }
    await sleep(300);
    const after = rss();
    check('7 MB pre-hello frame closes the socket', o.closed, `closed=${o.closed}, code ${o.closeCode}, client sent ${(sent / 1e6).toFixed(1)} MB before close`);
    check('station memory does not balloon' + (PID ? '' : ' (skipped: no --pid)'), !PID || after - before < 25, `RSS ${before} -> ${after} MB`);
  }
  // 2. small pre-hello frame still fine; 5 KiB total pre-hello closes
  {
    const o = await open();
    for (let i = 0; i < 3; i++) o.s.write(wsFrame(1, JSON.stringify({ type: 'sync', c: 1, pad: 'x'.repeat(1500) })));
    await sleep(300);
    check('pre-hello bytes over 4 KiB close the socket', o.closed && o.closeCode === 1009, `code ${o.closeCode}`);
  }
  // 2b. protocol 7: role tokens. WebSocket hello: every role x token combination
  {
    const roles = ['operator', 'camera', 'mission'], toks = ['operator', 'camera', 'mission', 'admin'];
    let bad = [], n = 0;
    for (const r of roles) for (const t of toks) {
      const o = await open(); o.s.write(hello(r, 'rt' + (n++), TOK[t])); await sleep(150);
      const accepted = !o.closed && o.msgs.some(m => /"type":"status"/.test(m));
      if (accepted !== (r === t) || (r !== t && o.closeCode !== 4401)) bad.push(`${r}<-${t}:${accepted ? 'accepted' : 'refused/' + o.closeCode}`);
      o.s.destroy();
    }
    check('WS hello: only a role\'s own token is accepted (3 right, 9 wrong incl. admin; wrong ones close 4401)', bad.length === 0, bad.join(' ') || '12 combinations');
    const o = await open(); o.s.write(hello('operator', 'rtx', '')); await sleep(150);
    check('WS hello with an empty token is refused', o.closed && o.closeCode === 4401);
  }
  // 2c. a camera token cannot drive or do mission actions; a mission token cannot drive
  {
    const cnt = async () => (await status()).counters;
    const c0 = await cnt();
    const cam = await open(); cam.s.write(hello('camera', 'rtcam')); await sleep(150);
    const mis = await open(); mis.s.write(hello('mission', 'rtmis')); await sleep(150);
    const drive = [{ type: 'cmd', seq: 1, throttle: 1, brake: 0, steer: 0, t: Date.now(), echo: 0 }, { type: 'arm' }, { type: 'handover', to: 'victim' }, { type: 'g2g', frame: 1, g2g: 5, cam: 'x', tv: 1 }];
    for (const m of drive) { cam.s.write(wsFrame(1, JSON.stringify(m))); mis.s.write(wsFrame(1, JSON.stringify(m))); }
    cam.s.write(wsFrame(1, JSON.stringify({ type: 'impair', delay_ms: 3000 }))); cam.s.write(wsFrame(1, JSON.stringify({ type: 'inject', key: 'cam_range', value: '10' })));
    await sleep(300);
    const c1 = await cnt(), st = await status();
    check('camera-token and mission-token sockets cannot send cmd/arm/handover/g2g', c1.cmd_in === c0.cmd_in && c1.cmd_fwd === c0.cmd_fwd && c1.g2g_fwd === c0.g2g_fwd && c1.g2g_rej === c0.g2g_rej, `cmd_in ${c0.cmd_in}->${c1.cmd_in}, g2g_fwd ${c0.g2g_fwd}->${c1.g2g_fwd}`);
    check('a camera socket cannot change the impairment', st.impair.delay_ms === 0, `delay_ms ${st.impair.delay_ms}`);
    cam.s.destroy(); mis.s.destroy();
  }
  // 2d. HTTP pages and APIs per token (raw sockets: exact path and Host)
  {
    const get = (p, tok, host) => new Promise(r => {
      const sock = net.connect(HP, '127.0.0.1'); let b = '';
      sock.on('data', d => b += d); sock.on('close', () => r(+(/^HTTP\/1\.\d (\d+)/.exec(b) || [0, 0])[1])); sock.on('error', () => r(0));
      sock.write(`GET ${p}${tok ? (p.includes('?') ? '&' : '?') + 'k=' + tok : ''} HTTP/1.1\r\nHost: ${host || '127.0.0.1:' + HP}\r\nConnection: close\r\n\r\n`);
    });
    const allow = { '/operator.html': ['operator'], '/camera.html': ['camera'], '/mission.html': ['mission'], '/road.html': ['mission'],
      '/api/status': ['mission', 'operator', 'admin'], '/api/events': ['mission', 'operator', 'admin'], '/api/report': ['mission', 'operator', 'admin'] };
    const bad = []; let n = 0;
    for (const [p, ok] of Object.entries(allow)) for (const t of ['', 'bogus', 'operator', 'camera', 'mission', 'admin']) {
      const code = await get(p, t ? (TOK[t] || t) : ''); n++;
      const want = ok.includes(t) ? 200 : 401;
      if (code !== want) bad.push(`${p}[${t || 'none'}]=${code}`);
    }
    check('HTTP pages/APIs: each accepts only its roles\' tokens (200) and answers 401 otherwise', bad.length === 0, bad.join(' ') || `${n} combinations`);
    const alias = [];
    for (const p of ['/OPERATOR.HTML', '/./operator.html', '/operator.html.', '/operator.html::$DATA', '/%6fperator.html', '//operator.html', '/x/../operator.html', '/mission.html%00']) {
      const c = await get(p, ''), c2 = await get(p, TOK.camera);
      if (c === 200 || c2 === 200) alias.push(`${p}=${c}/${c2}`);
    }
    check('operator/mission page aliases (case, ./, dots, ADS, encoding) never open without the right token', alias.length === 0, alias.join(' ') || '8 variants');
    const pub = [await get('/common.js'), await get('/common.css'), await get('/api/info'), await get('/nonexistent.html'), await get('/station.js'), await get('/../server.js'), await get('/.tokens')];
    check('public assets 200, unknown/hidden files not served', pub[0] === 200 && pub[1] === 200 && pub[2] === 200 && pub[3] !== 200 && pub[4] !== 200 && pub[5] !== 200 && pub[6] !== 200, pub.join(','));
    // launcher: loopback only, or the admin token
    const evil = 'station.example.net';
    const L = [await get('/', '', null), await get('/api/launcher', '', null), await get('/', '', evil), await get('/api/launcher', '', evil), await get('/', TOK.operator, evil), await get('/api/launcher', TOK.mission, evil), await get('/', TOK.admin, evil), await get('/api/launcher', TOK.admin, evil)];
    check('launcher (/ and /api/launcher): loopback host OK; other host needs the admin token (not operator/mission)', L.join() === '200,200,401,401,401,401,200,200', L.join(','));
    const body = await new Promise(r => { const q = require('http').get({ host: '127.0.0.1', port: HP, path: '/api/launcher' }, x => { let b = ''; x.on('data', d => b += d); x.on('end', () => r(b)); }); q.on('error', () => r('')); });
    let lj = {}; try { lj = JSON.parse(body); } catch (_) { /* */ }
    check('launcher hands out operator/camera/mission tokens and never the admin token', lj.operator === TOK.operator && lj.camera === TOK.camera && lj.mission === TOK.mission && !('admin' in lj) && !body.includes(TOK.admin));
  }
  // 2e. protocol 7.2 sensor delay: header field clamped, only ever added to g2g, junk ignored
  {
    const sendFrame = (o, hdr) => { const h = Buffer.from(JSON.stringify(hdr)), l = Buffer.alloc(4); l.writeUInt32BE(h.length); o.s.write(wsFrame(2, Buffer.concat([l, h, Buffer.from([0xff, 0xd8, 0xff, 0xd9])]))); };
    const cam = await open(); cam.s.write(hello('camera', 'sens1')); await sleep(150);
    const ctl0 = ((await status()).tel || {}).op;   // g2g counts only from the operator in control (4.2): join as that id if there is one
    const op = await open(); op.s.write(hello('operator', ctl0 && ctl0 !== '-' ? ctl0 : 'sensop')); await sleep(150);
    const cnt = async () => (await status()).counters;
    let k = 0; const probe = async v => { // returns [g2g_fwd delta, g2g_sensor delta]
      const a = await cnt(); k++;
      const hdr = { frame: 900 + k, t_cap: 1, tv: 0, cam: 'sens1', w: 1, h: 1 }; if (v !== undefined) hdr.sensor_ms = v;
      sendFrame(cam, hdr); await sleep(120);
      op.s.write(wsFrame(1, JSON.stringify({ type: 'g2g', frame: 900 + k, g2g: 100, cam: 'sens1', tv: 0 }))); await sleep(150);
      const b = await cnt(); return [b.g2g_fwd - a.g2g_fwd, b.g2g_sensor - a.g2g_sensor];
    };
    const base = await probe(undefined);
    if (base[0] !== 1) check('sensor-delay probes (skipped: another operator is in control of the vehicle, g2g not accepted)', true, 'skipped');
    else {
      const r = { none: base, ok: await probe(120), nan: await probe('abc'), neg: await probe(-30), nul: await probe(null), huge: await probe(99999) };
      check('sensor_ms: absent/NaN-string/null/negative are ignored (g2g unchanged); valid and huge values are added', r.none[1] === 0 && r.nan[1] === 0 && r.nul[1] === 0 && r.neg[1] === 0 && r.ok[1] === 1 && r.huge[1] === 1, JSON.stringify(r));
      const st = await status();
      check('/api/status reports cam.sensor_ms (null without a value)', st.cam && (st.cam.sensor_ms === null || (st.cam.sensor_ms >= 0 && st.cam.sensor_ms <= 500)) && st.cameras.every(c => 'sensor_ms' in c), JSON.stringify(st.cam));
    }
    cam.s.destroy(); op.s.destroy();
  }
  // 2f. protocol 9: perception (PERC) and shadow-mode GPS messages
  {
    const cnt = async () => (await status()).counters;
    const sendJ = (o, m) => o.s.write(wsFrame(1, JSON.stringify(m)));
    const goodP = { type: 'perc', d: 7.4, label: 'person', conf: 82 }, goodG = { type: 'gps', speed: 8.5, lat: 48.137154, lon: 11.576124, acc: 6, hdg: 90 };
    const op = await open(); op.s.write(hello('operator', 'pgop')); const mis = await open(); mis.s.write(hello('mission', 'pgmis'));
    const cam = await open(); cam.s.write(hello('camera', 'pgcam')); await sleep(200);
    // role: operator and mission sockets cannot inject perception or GPS
    const a0 = await cnt();
    for (const o of [op, mis]) for (let i = 0; i < 3; i++) { sendJ(o, goodP); sendJ(o, goodG); await sleep(120); }
    await sleep(150); const a1 = await cnt();
    check('perc/gps from operator or mission sockets are refused (nothing forwarded, nothing counted)', a1.perc_fwd === a0.perc_fwd && a1.gps_fwd === a0.gps_fwd && a1.perc_rej === a0.perc_rej && a1.gps_rej === a0.gps_rej, `perc_fwd ${a0.perc_fwd}->${a1.perc_fwd}, gps_fwd ${a0.gps_fwd}->${a1.gps_fwd}`);
    // malformed values from the camera role are dropped (spaced out so the rate cap is not what drops them)
    const badP = [{ d: 'abc' }, { d: null }, { d: 0.2 }, { d: 500 }, { d: -2 }, { d: 7, label: 'Person' }, { d: 7, label: 'a b' }, { d: 7, label: 'x'.repeat(16) }, { d: 7, label: 'none' }, { d: 7, label: 'person', conf: 101 }, { d: 7, label: 'person', conf: -1 }, { d: 7, label: 'person', conf: 'x' }, { conf: undefined }, { d: 7, label: 5, conf: 5 }]
      .map(x => Object.assign({ type: 'perc', d: 7, label: 'person', conf: 50 }, x));
    badP.push({ type: 'perc', label: 'person', conf: 50 });   // no d at all
    const badG = [{ speed: -1 }, { speed: 'abc' }, { speed: null }, { speed: 200 }, { lat: 91 }, { lat: 'x' }, { lon: 181 }, { acc: -1 }, { acc: null }, { hdg: 400 }, { hdg: -5 }, { hdg: 'n' }]
      .map(x => Object.assign({}, goodG, x)); badG.push({ type: 'gps', speed: 5, lat: 1, lon: 1, acc: 3 });   // no hdg
    const b0 = await cnt();
    for (const m of badP) { sendJ(cam, m); await sleep(115); }
    for (const m of badG) { sendJ(cam, m); await sleep(215); }
    await sleep(200); const b1 = await cnt();
    check(`malformed perc (${badP.length}) and gps (${badG.length}) from a camera are dropped, none forwarded`, b1.perc_fwd === b0.perc_fwd && b1.gps_fwd === b0.gps_fwd && b1.perc_rej - b0.perc_rej === badP.length && b1.gps_rej - b0.gps_rej === badG.length, `perc rej +${b1.perc_rej - b0.perc_rej}/${badP.length}, gps rej +${b1.gps_rej - b0.gps_rej}/${badG.length}, fwd +${b1.perc_fwd - b0.perc_fwd}/+${b1.gps_fwd - b0.gps_fwd}`);
    // rate caps: 10 Hz perc, 5 Hz gps
    await sleep(700); const c0 = await cnt(); const tp = Date.now();
    const pb = [], gb = []; for (let i = 0; i < 300; i++) pb.push(wsFrame(1, JSON.stringify(goodP))); for (let i = 0; i < 300; i++) gb.push(wsFrame(1, JSON.stringify(goodG)));
    cam.s.write(Buffer.concat(pb)); cam.s.write(Buffer.concat(gb)); await sleep(300); const c1 = await cnt(), el = (Date.now() - tp) / 1000;
    check('perc flood (300 in one burst) is capped near 10 Hz and a gps flood near 5 Hz', c1.perc_fwd - c0.perc_fwd <= 10 * el + 4 && c1.gps_fwd - c0.gps_fwd <= 5 * el + 3 && c1.perc_fwd - c0.perc_fwd >= 1 && c1.perc_rate - c0.perc_rate > 250 && c1.gps_rate - c0.gps_rate > 250, `perc +${c1.perc_fwd - c0.perc_fwd} (rate-dropped ${c1.perc_rate - c0.perc_rate}), gps +${c1.gps_fwd - c0.gps_fwd} (rate-dropped ${c1.gps_rate - c0.gps_rate}) in ${el.toFixed(2)} s`);
    await sleep(1500);
    // end to end through the vehicle (emulator or QNX): needs a connected vehicle that implements protocol 9
    const tel0 = (await status()).tel;
    if (!tel0 || tel0.age_ms > 1500) check('perc/gps end to end (skipped: no vehicle connected)', true, 'skipped');
    else {
      const lastTel = () => { for (let i = mis.msgs.length - 1; i >= 0; i--) if (mis.msgs[i].startsWith('{"type":"tel"')) { try { return JSON.parse(mis.msgs[i]); } catch (_) { /* partial */ } } return null; };
      mis.msgs.length = 0; await sleep(400); const first = lastTel();
      if (!first || !('perc' in first)) check('perc/gps end to end (skipped: this vehicle does not report TEL.perc)', true, 'skipped');
      else {
        const t = Date.now(); let tp1 = null, tg1 = null;
        while (Date.now() - t < 1600) { sendJ(cam, { type: 'perc', d: 7.4, label: 'person', conf: 82 }); sendJ(cam, goodG); await sleep(210); }
        await sleep(150); const x = lastTel(); tp1 = x && x.perc; tg1 = x && x.shadow;
        check('camera perc -> TEL.perc.on with the label and distance', !!tp1 && tp1.on === true && tp1.label === 'person' && Math.abs(tp1.d - 7.4) < 0.11, JSON.stringify(tp1));
        check('camera gps -> TEL.shadow.on with the real speed and position', !!tg1 && tg1.on === true && Math.abs(tg1.v - 8.5) < 0.1 && Math.abs(tg1.lat - 48.137154) < 1e-5 && ['OK', 'LIMIT', 'STOP'].includes(tg1.state), JSON.stringify(tg1));
        const st = await status();
        check('/api/status carries perc and shadow summaries and the protocol 9 counters', !!st.perc && st.perc.on === true && !!st.shadow && st.shadow.on === true && 'perc_fwd' in st.counters && 'gps_fwd' in st.counters, JSON.stringify({ perc: st.perc && st.perc.on, shadow: st.shadow && st.shadow.on }));
        mis.msgs.length = 0; await sleep(3600);   // silence: perception ages out after 700 ms, shadow mode after 3 s
        const y = lastTel(); const pm = y && y.perc, sm = y && y.shadow;
        check('without further messages TEL.perc.on and TEL.shadow.on fall back to off', !!pm && pm.on === false && !!sm && sm.on === false, JSON.stringify({ perc: pm && pm.on, shadow: sm && sm.on }));
      }
    }
    // a Cloudflare tunnel (scripts/tunnel.sh) connects from loopback: the launcher must still be refused
    const raw = hdrs => new Promise(r => { const sock = net.connect(HP, '127.0.0.1'); let b = ''; sock.on('data', d => b += d); sock.on('close', () => r(+(/^HTTP\/1\.\d (\d+)/.exec(b) || [0, 0])[1])); sock.on('error', () => r(0)); sock.write('GET /api/launcher HTTP/1.1\r\nHost: ' + (hdrs.host || 'localhost:' + HP) + '\r\n' + (hdrs.extra || '') + 'Connection: close\r\n\r\n'); });
    const lc = [await raw({}), await raw({ extra: 'X-Forwarded-For: 203.0.113.9\r\n' }), await raw({ extra: 'Cf-Connecting-Ip: 203.0.113.9\r\n' }), await raw({ extra: 'Cf-Ray: 8a1b2c3d4e5f6071-FRA\r\n' }), await raw({ host: 'quiet-fox-1234.trycloudflare.com', extra: 'X-Forwarded-For: 203.0.113.9\r\nCf-Ray: 1-FRA\r\n' })];
    check('launcher through a Cloudflare-style tunnel (loopback peer + X-Forwarded-For / Cf-* / public Host) is refused; plain loopback still works', lc.join() === '200,401,401,401,401', lc.join(','));
    // WebSocket Origin check as seen through a tunnel: public Host + the same public Origin is accepted, any other Origin is refused
    const upg = (host, origin) => new Promise(r => { const sock = net.connect(HP, '127.0.0.1'); let b = ''; sock.on('data', d => { b += d; if (b.includes('\r\n')) { sock.destroy(); r(+(/^HTTP\/1\.\d (\d+)/.exec(b) || [0, 0])[1]); } }); sock.on('error', () => r(0)); sock.on('close', () => r(0));
      sock.write('GET /ws HTTP/1.1\r\nHost: ' + host + '\r\nOrigin: ' + origin + '\r\nX-Forwarded-For: 203.0.113.9\r\nCf-Ray: 1-FRA\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ' + crypto.randomBytes(16).toString('base64') + '\r\nSec-WebSocket-Version: 13\r\n\r\n'); });
    const pub = 'quiet-fox-1234.trycloudflare.com', up = [await upg(pub, 'https://' + pub), await upg(pub, 'https://evil.example.net'), await upg(pub, 'https://localhost:' + HP)];
    check('WebSocket Origin through a tunnel: Origin == public Host accepted (101), a different Origin refused (403)', up.join() === '101,403,403', up.join(','));
    op.s.destroy(); mis.s.destroy(); cam.s.destroy();
  }
  // 3. hello with a good token works, ids
  for (const [id, label] of [['a'.repeat(16), '16-char id'], ['ab.cd', 'id with a dot'], ['a b', 'id with a space'], ['x'.repeat(40), '40-char id']]) {
    const o = await open(); o.s.write(hello('operator', id)); await sleep(250);
    check(`hello ${label} is rejected (not clipped)`, o.closed && o.msgs.some(m => /bad id/.test(m)) && !o.msgs.some(m => /"type":"status"/.test(m)), `closed ${o.closed} code ${o.closeCode}`);
  }
  {
    const o = await open(); o.s.write(hello('operator', 'a'.repeat(15))); await sleep(250);
    check('hello 15-char id accepted', !o.closed && o.msgs.some(m => /"type":"status"/.test(m)));
    // handover to a bad id: error, nothing forwarded
    o.msgs.length = 0; o.s.write(wsFrame(1, JSON.stringify({ type: 'handover', to: 'zz.zz' }))); await sleep(200);
    check('handover to an invalid id is refused with an error', o.msgs.some(m => /bad id/.test(m)));
    // g2g with bad cam id
    o.msgs.length = 0; o.s.write(wsFrame(1, JSON.stringify({ type: 'g2g', frame: 1, g2g: 10, cam: 'c'.repeat(16), tv: 1 }))); await sleep(200);
    check('g2g with an invalid camera id is refused with an error', o.msgs.some(m => /bad id/.test(m)));
    // 4. cmd rate: 1000 cmds as fast as possible, then paced 50 Hz
    const s0 = await status();
    const burst = []; for (let i = 0; i < 1000; i++) burst.push(wsFrame(1, JSON.stringify({ type: 'cmd', seq: i + 1, throttle: 0, brake: 0, steer: 0, t: Date.now(), echo: 0 })));
    const t = Date.now(); o.s.write(Buffer.concat(burst)); await sleep(400);
    const s1 = await status(); const acc = s1.counters.cmd_in - s0.counters.cmd_in, el = (Date.now() - t) / 1000;
    check('cmd flood of 1000 in one burst is capped (<=~100 Hz + burst)', acc <= 100 * el + 25 && s1.counters.cmd_rate > 800, `accepted ${acc}, rate-dropped ${s1.counters.cmd_rate}`);
    await sleep(500);
    const s2 = await status(); let n = 0; const t1 = Date.now();
    for (let i = 0; i < 100; i++) { o.s.write(wsFrame(1, JSON.stringify({ type: 'cmd', seq: 2000 + i, throttle: 0, brake: 0, steer: 0, t: Date.now(), echo: 0 }))); n++; await sleep(20); }
    await sleep(100); const s3 = await status();
    check('normal 50 Hz cmd stream is not rate-limited', s3.counters.cmd_in - s2.counters.cmd_in === n, `accepted ${s3.counters.cmd_in - s2.counters.cmd_in}/${n}`);
    o.s.destroy();
  }
  // 5. unauthenticated socket closed after ~5 s
  {
    const o = await open(); await sleep(5600);
    check('unauthenticated socket closed after 5 s', o.closed && o.closedAt - o.t0 < 5800 && o.closedAt - o.t0 >= 4800, `closed after ${o.closedAt - o.t0} ms`);
  }
  // 6. TLS link server: pending cap per IP (4) and handshake timeout (5 s), maxConnections 16
  {
    const socks = []; for (let i = 0; i < 8; i++) { const s = net.connect(LP, '127.0.0.1'); const o = { s, closed: false, at: 0 }; s.on('close', () => { o.closed = true; o.at = Date.now(); }); s.on('error', () => { }); socks.push(o); }
    const t0 = Date.now(); await sleep(500);
    const closedEarly = socks.filter(x => x.closed).length;
    check('per-IP pending TLS connections capped at 4 (extra closed at once)', closedEarly === 4, `${closedEarly} of 8 closed within 0.5 s`);
    await sleep(5000);
    const closedLate = socks.filter(x => x.closed).length;
    check('silent TLS connections die at the 5 s handshake timeout', closedLate === 8, `${closedLate}/8 closed after ${Date.now() - t0} ms`);
    const st = await status();
    console.log('   counters', JSON.stringify({ tls_pending_rej: st.counters.tls_pending_rej, auth_rej: st.counters.auth_rej }));
  }
  console.log(res.every(Boolean) ? `\nALL ${res.length} PASSED` : `\n${res.filter(x => !x).length} FAILED of ${res.length}`);
  process.exit(res.every(Boolean) ? 0 : 1);
})().catch(e => { console.error(e); process.exit(2); });
