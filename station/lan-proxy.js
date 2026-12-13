#!/usr/bin/env node
/*
 * lan-proxy.js: run on Windows when the station server runs inside WSL2.
 *
 * QNX (QEMU in WSL2) reaches the station at 10.0.2.2, so the station runs in
 * WSL. Phones and the iPad on Wi-Fi can only reach the Windows LAN address.
 * This forwards TCP <windows-lan-ip>:9443 -> <wsl-ip>:8443 (HTTPS + WebSocket),
 * with no admin rights and no netsh. Windows asks once to allow Node on the
 * network: allow it on Private networks.
 *
 *   node station/lan-proxy.js [--listen 9443] [--target <wsl-ip>:8443]
 *
 * SPDX-License-Identifier: Apache-2.0
 */
'use strict';
const net = require('net');
const os = require('os');
const cp = require('child_process');

function arg(name, def) {
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--' + name && i + 1 < a.length) return a[i + 1];
    if (a[i].startsWith('--' + name + '=')) return a[i].slice(name.length + 3);
  }
  return def;
}

function wslIp() {
  try {
    const r = cp.spawnSync('wsl.exe', ['-e', 'hostname', '-I'], { encoding: 'utf8', timeout: 8000 });
    const ip = (r.stdout || '').replace(/\0/g, '').trim().split(/\s+/)[0];
    if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip;
  } catch (_) { /* fall through */ }
  return '127.0.0.1';
}

const listenPort = +arg('listen', 9443);
const target = arg('target', wslIp() + ':8443');
const [tHost, tPort] = [target.split(':')[0], +(target.split(':')[1] || 8443)];
let conns = 0;
// The station needs a role token (?k=) per page: operator.html, camera.html, mission.html each take their own (docs/PROTOCOL.md 7.1);
// they are in station/.tokens. The proxy only forwards bytes: it never sees or needs a token itself, it just prints the URLs.
let tokens = {};
try { tokens = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, '.tokens'), 'utf8')) || {}; } catch (_) { /* station runs in WSL: the file may be elsewhere */ }
const tk = r => tokens[r] || `<${r}-token>`;

const srv = net.createServer(c => {
  conns++;
  const u = net.connect(tPort, tHost);
  c.setNoDelay(true); u.setNoDelay(true);
  c.pipe(u); u.pipe(c);
  const done = () => { c.destroy(); u.destroy(); };
  c.on('error', done); u.on('error', done); c.on('close', done); u.on('close', done);
});
srv.on('error', e => { console.error('lan-proxy:', e.message); process.exit(1); });
srv.listen(listenPort, '0.0.0.0', () => {
  console.log(`lan-proxy: 0.0.0.0:${listenPort} -> ${tHost}:${tPort} (station in WSL)`);
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal || /vEthernet|WSL|Loopback/i.test(name)) continue;
      console.log(`  ${name}:`);
      console.log(`    operator (iPad)  https://${a.address}:${listenPort}/operator.html?k=${tk('operator')}`);
      console.log(`    camera (phone)   https://${a.address}:${listenPort}/camera.html?k=${tk('camera')}`);
      console.log(`    mission (TV)     https://${a.address}:${listenPort}/mission.html?k=${tk('mission')}`);
    }
  }
});
setInterval(() => { if (conns) { console.log(`lan-proxy: ${conns} new connection(s)`); conns = 0; } }, 30000);
