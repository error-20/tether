#!/usr/bin/env node
'use strict';
/*
 * Station hardening probes (docs/PROTOCOL.md 6.1, 6.4). Run against a station started on throw-away ports:
 *   node tools/station-hardening-check.js --http-port 8092 --link-port 47300 [--pid <station pid>] [--token <hex>]
 * Checks: a 7 MB frame before hello closes the socket (and memory does not balloon, with --pid); more than 4 KiB before
 * hello closes; ids that are too long / contain a dot / a space are rejected (hello, handover, g2g camera id); the cmd
 * rate cap (100 Hz) bites a flood but not a 50 Hz stream; an unauthenticated socket is closed after 5 s; silent TLS
 * connections are limited to 4 per IP and die at the 5 s handshake timeout. Exit code 0 / 1.
 */
const net = require('net'), crypto = require('crypto'), fs = require('fs');
const path = require('path');
function arg(n, d) { const a = process.argv.slice(2); const i = a.indexOf('--' + n); return i >= 0 ? a[i + 1] : d; }
const HP = +arg('http-port', 8080), LP = +arg('link-port', 47000), PID = arg('pid', '');
const TOKEN = arg('token', '') || (() => { try { return fs.readFileSync(path.join(__dirname, '..', 'station', '.token'), 'utf8').trim(); } catch (_) { return ''; } })();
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
const hello = (role, id) => wsFrame(1, JSON.stringify({ type: 'hello', role, id, token: TOKEN }));
const status = async () => JSON.parse(await new Promise(r => { require('http').get(`http://127.0.0.1:${HP}/api/status?k=${TOKEN}`, x => { let b = ''; x.on('data', d => b += d); x.on('end', () => r(b)); }); }));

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
