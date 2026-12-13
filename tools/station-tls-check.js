#!/usr/bin/env node
'use strict';
/*
 * Negative and positive TLS checks against a running station (docs/PROTOCOL.md 5.1).
 *   node tools/station-tls-check.js --pki <dir> --rogue-pki <dir2> [--revoked-pki <dir3>] [--host 127.0.0.1] [--link 47000]
 * A connection is "served" only if the station answers PING with PONG. In TLS 1.3 the client may see the handshake
 * succeed before the server rejects its certificate, so the check is the PONG, not secureConnect.
 *   expected served:   vehicle certificate from the CA
 *   expected refused:  no client certificate; certificate from a rogue CA; a CA-signed certificate with the wrong CN
 *                      (station.crt used as client); TLS 1.2 with the valid certificate;
 *                      with --revoked-pki: <dir3>/vehicle.crt + key, a CA-signed vehicle certificate that is listed in the
 *                      CRL the station was started with (PROTOCOL section 8). The current vehicle cert must still be served.
 *                      (CI: copy the vehicle files aside, then `gen-pki.sh reissue <dir> vehicle`, which revokes the old one.)
 * Exit code 0 = all as expected.
 */
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };
const HOST = arg('host', '127.0.0.1'), PORT = +arg('link', 47000), PKI = arg('pki'), ROGUE = arg('rogue-pki'), REVOKED = arg('revoked-pki');
if (!PKI || !ROGUE) { console.error('usage: station-tls-check.js --pki <dir> --rogue-pki <dir2> [--revoked-pki dir3] [--host h] [--link port]'); process.exit(2); }
const rd = (d, f) => fs.readFileSync(path.join(d, f));

function attempt(opts) {
  return new Promise(res => {
    let served = false, done = false;
    const fin = why => { if (done) return; done = true; try { s.destroy(); } catch (_) { } res({ served, why }); };
    const s = tls.connect(Object.assign({ host: HOST, port: PORT, servername: 'tether-station', ca: rd(PKI, 'ca.crt'), minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' }, opts));
    let buf = '';
    s.setEncoding('utf8');
    s.on('secureConnect', () => s.write('PING 1 1\n'));
    s.on('data', d => { buf += d; if (/PONG 1 1\n/.test(buf)) { served = true; fin('PONG'); } });
    s.on('error', e => fin('error: ' + e.message));
    s.on('close', () => fin('closed'));
    setTimeout(() => fin('timeout'), 2500);
  });
}

(async () => {
  const cases = [
    ['vehicle cert from the CA', { cert: rd(PKI, 'vehicle.crt'), key: rd(PKI, 'vehicle.key') }, true],
    ['no client certificate', {}, false],
    ['client certificate from a rogue CA', { cert: rd(ROGUE, 'vehicle.crt'), key: rd(ROGUE, 'vehicle.key') }, false],
    ['CA-signed certificate with the wrong CN (station.crt as client)', { cert: rd(PKI, 'station.crt'), key: rd(PKI, 'station.key') }, false],
    ['TLS 1.2 with the valid certificate', { cert: rd(PKI, 'vehicle.crt'), key: rd(PKI, 'vehicle.key'), minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' }, false],
  ];
  if (REVOKED) cases.push(['vehicle certificate from the CA but REVOKED (in the CRL)', { cert: rd(REVOKED, 'vehicle.crt'), key: rd(REVOKED, 'vehicle.key') }, false]);
  let bad = 0;
  for (const [name, o, want] of cases) {
    const r = await attempt(o);
    const ok = r.served === want;
    if (!ok) bad++;
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${r.served ? 'served' : 'refused'} (${r.why}), expected ${want ? 'served' : 'refused'}`);
  }
  console.log(bad ? `\nTLS CHECK FAILED (${bad})` : '\nTLS CHECK PASSED');
  process.exit(bad ? 1 : 0);
})();
