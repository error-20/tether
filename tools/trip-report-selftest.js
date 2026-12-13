#!/usr/bin/env node
'use strict';
/*
 * Self-test of the keyed recorder-chain verification in tools/trip-report.js (docs/PROTOCOL.md 4.6) and of the
 * link HMAC interop vector (docs/PROTOCOL.md 4.1; the same vector is asserted by qnx/tests/station_harness.py's docstring).
 *   node tools/trip-report-selftest.js      exit 0 = all checks passed
 */
const crypto = require('crypto');
const { verifyChain } = require('./trip-report');
let fails = 0;
const check = (ok, what) => { console.log((ok ? 'PASS ' : 'FAIL ') + what); if (!ok) fails++; };

const hmac = (k, s) => crypto.createHmac('sha256', k).update(s).digest('hex');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const key = crypto.randomBytes(32), ZERO = '0'.repeat(64);
function build(n, mac, edit) {
  let prev = ZERO; const lines = []; let last;
  for (let i = 1; i <= n; i++) {
    const body = `${i}|${1000 + i}|ARM_ACCEPTED|${edit && edit === i ? 'FORGED' : 'operator x' + i}|${prev}`;
    const h = mac ? hmac(key, body) : sha(body);
    lines.push(body + '|' + h); prev = h; last = [i, h];
  }
  return { text: lines.join('\n') + '\n', lines, head: `${last[0]} ${last[1]} ${hmac(key, 'head|' + last[0] + '|' + last[1])}\n` };
}
const good = build(8, true);
let r = verifyChain(good.text, { key, head: good.head });
check(r.ok && r.authenticated, 'keyed log with its authenticated head verifies');
r = verifyChain(good.lines.slice(0, 5).join('\n') + '\n', { key, head: good.head });
check(!r.ok, 'truncated log is detected (does not reach the authenticated head)');
r = verifyChain('', { key, head: good.head });
check(!r.ok, 'empty log is detected');
const forged = build(8, false, 3);                       // event 3 rewritten, chain recomputed with plain SHA-256
r = verifyChain(forged.text, { key, head: good.head });
check(!r.ok, 'rewritten + rehashed log (no key) is detected');
const rk = build(8, true, 3);                            // rewritten with a wrong key
r = verifyChain(rk.text.replace(/FORGED/, 'FORGED'), { key: crypto.randomBytes(32), head: good.head });
check(!r.ok, 'log verified with the wrong key fails');
r = verifyChain(good.text, { key, head: good.head.replace(/ [0-9a-f]+\n$/, ' ' + '0'.repeat(64) + '\n') });
check(!r.ok, 'forged head file is detected');
r = verifyChain(good.text, { key });
check(!r.ok && r.notes.some(n => /truncation/.test(n)), 'keyed log without a head is not reported as authenticated');
r = verifyChain(forged.text);
check(r.ok && !r.authenticated && r.notes.some(n => /NOT verified/.test(n)), 'no key: structural check only, "authenticity NOT verified" noted');

const k2 = Buffer.from([...Array(32).keys()]);
const mac = crypto.createHmac('sha256', k2).update('S>V:link\n1234567890123\n').update('CMD 7 0.500 0.000 0.100 20 test1 4242').digest('hex').slice(0, 32);
check(mac === '1829cd68e697d85ba4c3a423593dde5e', 'link HMAC interop vector (node side)');
process.exit(fails ? 1 : 0);
