'use strict';
/*
 * Role tokens for the tools (docs/PROTOCOL.md 7.1). The station authorises each browser role with its own token and
 * writes them to station/.tokens ({operator,camera,mission,admin}, mode 0600). The tools read that file locally.
 *   --tokens-file <path>                 default: <repo>/station/.tokens
 *   --token-operator|-camera|-mission|-admin <hex>   override one role (else TETHER_TOKEN_<ROLE> env, else the file)
 */
const fs = require('fs'), path = require('path');
const ROLES = ['operator', 'camera', 'mission', 'admin'];
function readTokens(arg) {
  const file = arg('tokens-file', path.join(__dirname, '..', 'station', '.tokens'));
  let have = {};
  try { have = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (_) { /* station not started yet: hello will be refused */ }
  const out = {};
  for (const r of ROLES) out[r] = String(arg('token-' + r, process.env['TETHER_TOKEN_' + r.toUpperCase()] || have[r] || ''));
  return out;
}
module.exports = { readTokens, ROLES };
