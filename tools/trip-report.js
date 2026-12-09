#!/usr/bin/env node
'use strict';
/*
 * Teleoperation Safety Trip Report (StVFernLV profile).
 *   CLI:    node tools/trip-report.js <events.log> [-o report.html]
 *   Module: const { buildReport, verifyChain } = require('./trip-report'); buildReport({events, tel, cov, map, generatedAt, chain})
 * The CLI reads the recorder's raw hash-chained log (`seq|t_ms|type|detail|prev_hash|hash`) and verifies the
 * chain itself (sha256 of "seq|t_ms|type|detail|prev_hash"). Zero dependencies.
 */
const fs = require('fs');
const crypto = require('crypto');

const ZERO = '0'.repeat(64);
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

// detail may itself contain '|', so split from both ends
function parseLine(line) {
  const f = line.split('|');
  if (f.length < 6) return null;
  const hash = f[f.length - 1], prev = f[f.length - 2];
  return { seq: +f[0], t: +f[1], type: f[2], detail: f.slice(3, f.length - 2).join('|'), prev, hash, payload: line.slice(0, line.lastIndexOf('|')) };
}

function verifyChain(text) {
  const lines = text.split(/\r?\n/).filter(l => l.trim().length);
  const events = [];
  let prev = ZERO, bad = null;
  for (let i = 0; i < lines.length; i++) {
    const e = parseLine(lines[i]);
    if (!e) { bad = bad || { line: i + 1, why: 'malformed line' }; continue; }
    if (!bad) {
      if (e.prev !== prev) bad = { line: i + 1, why: 'prev_hash does not match previous line' };
      else if (sha256(e.payload) !== e.hash) bad = { line: i + 1, why: 'hash mismatch (line altered)' };
    }
    prev = e.hash;
    events.push({ seq: e.seq, t: e.t, type: e.type, detail: e.detail, hash: e.hash });
  }
  return { ok: !bad && events.length > 0, bad, count: events.length, finalHash: events.length ? events[events.length - 1].hash : ZERO, events };
}

const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function fmtT(ms) {
  if (!Number.isFinite(ms)) return '--';
  const s = ms / 1000, h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), sec = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + sec.toFixed(1).padStart(4, '0');
}
// Vehicle wall-clock (CLOCK_REALTIME ms) -> 'YYYY-MM-DD HH:MM:SS.s UTC'; small values are relative times.
function fmtClock(ms) {
  if (!Number.isFinite(ms)) return '--';
  if (ms < 1e12) return fmtT(ms);
  const d = new Date(ms).toISOString();
  return d.slice(0, 10) + ' ' + d.slice(11, 21) + ' UTC';
}
const fmtDur = ms => ms < 60000 ? (ms / 1000).toFixed(1) + ' s' : fmtT(ms);
const mean = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;

function analyse(events) {
  const K = { arms: 0, handovers: 0, interventions: 0, intervMs: 0, armedMs: 0, mrm: {}, mrmN: 0, stops: [], maxLat: null, envStart: 0, recStart: 0, rejected: 0 };
  const ARM = new Set(['OPERATOR_ARM', 'ARM_ACCEPTED']), ENDARM = new Set(['SAFE_STOP', 'OPERATOR_DISARM', 'MRM_COMPLETE', 'ENVELOPE_START', 'RECORDER_START']);
  const INT = new Set(['ENVELOPE_INTERVENTION', 'ENVELOPE_CLAMP']);
  let armT = null, intT = null;
  const last = events.length ? events[events.length - 1].t : 0;
  for (const e of events) {
    const ty = e.type, d = e.detail || '';
    if (ARM.has(ty)) { K.arms++; if (armT == null) armT = e.t; }
    else if (ENDARM.has(ty) && armT != null) { K.armedMs += Math.max(0, e.t - armT); armT = null; }
    if (ty === 'HANDOVER') K.handovers++;
    if (ty.endsWith('_REJECTED')) K.rejected++;
    if (INT.has(ty)) { K.interventions++; if (intT == null) intT = e.t; }
    else if (intT != null && (ty === 'ENVELOPE_RELEASE' || ty === 'MRM_START' || ty === 'OPERATOR_DISARM' || ty === 'SAFE_STOP')) { K.intervMs += Math.max(0, e.t - intT); intT = null; }
    if (ty === 'MRM_START') { K.mrmN++; const r = d.split(' | ')[0].trim() || 'unspecified'; K.mrm[r] = (K.mrm[r] || 0) + 1; }
    if (ty === 'MRM_COMPLETE') {
      const m = /stopped in\s+([\d.]+)\s*m\s+and\s+([\d.]+)\s*s(?:\s+from\s+([\d.]+)\s*km\/h)?/i.exec(d);
      if (m) K.stops.push({ m: +m[1], s: +m[2], v: m[3] != null ? +m[3] : null });
    }
    const re = /\blat(?:ency)?\s*[=: ]?\s*(\d+(?:\.\d+)?)\s*ms/gi; let lm;
    while ((lm = re.exec(d))) { const v = +lm[1]; if (K.maxLat == null || v > K.maxLat) K.maxLat = v; }
    if (ty === 'ENVELOPE_START') K.envStart++;
    if (ty === 'RECORDER_START') K.recStart++;
  }
  if (armT != null) K.armedMs += Math.max(0, last - armT);
  if (intT != null) K.intervMs += Math.max(0, last - intT);
  return K;
}

const COLORS = { MRM_REQUEST: '#b91c1c', MRM_START: '#b91c1c', MRM_ESCALATED: '#b91c1c', MRM_COMPLETE: '#b91c1c', SAFE_STOP: '#b91c1c', COLLISION: '#b91c1c', ENVELOPE_INTERVENTION: '#b45309', ENVELOPE_CLAMP: '#b45309', ARM_REJECTED: '#b45309', HANDOVER_REJECTED: '#b45309' };

function buildReport(o) {
  o = o || {};
  const events = (o.events || []).map(e => ({ seq: e.seq, t: +e.t, type: e.type && e.type !== 'evt' ? e.type : (e.etype || e.type), detail: e.detail || '', hash: e.hash || '' }));
  const gen = o.generatedAt ? new Date(o.generatedAt) : new Date();
  const K = analyse(events), c = o.chain;
  const vin = K.stops.map(s => s.v).filter(v => v != null);
  let chainHtml;
  if (c && c.ok) chainHtml = `<span class="ok">VERIFIED</span> ${c.count} records, hash chain intact`;
  else if (c) chainHtml = `<span class="bad">CHAIN BROKEN</span> first bad line ${c.bad ? c.bad.line + ' (' + esc(c.bad.why) + ')' : '?'} of ${c.count}`;
  else chainHtml = '<span class="warn">NOT VERIFIED HERE</span> events were relayed by the station; verify the original log on the vehicle with <code>tether-verify</code>';
  const finalHash = c ? c.finalHash : (events.length ? events[events.length - 1].hash : '');
  const kpi = (v, l) => `<div class="k"><b>${v}</b><span>${l}</span></div>`;
  const mrmRows = Object.keys(K.mrm).length ? Object.entries(K.mrm).map(([r, n]) => `<tr><td>${esc(r)}</td><td class="n">${n}</td></tr>`).join('') : '<tr><td colspan="2" class="dim">none</td></tr>';
  const tel = o.tel, cov = o.cov;
  const covCells = cov && Array.isArray(cov.v) ? cov.v.filter(x => x > 0) : [];
  const rows = events.map(e => `<tr><td class="n">${esc(e.seq)}</td><td class="n">${fmtClock(e.t)}</td><td style="color:${COLORS[e.type] || '#111'};font-weight:600">${esc(e.type)}</td><td>${esc(e.detail)}</td><td class="h">${esc(String(e.hash).slice(0, 12))}</td></tr>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Teleoperation Safety Trip Report</title>
<style>
@page{size:A4;margin:14mm}
body{font:13px/1.45 -apple-system,Segoe UI,Roboto,Arial,sans-serif;color:#111;background:#fff;max-width:1000px;margin:0 auto;padding:24px}
h1{font-size:22px;margin:0 0 2px} h2{font-size:15px;margin:22px 0 8px;border-bottom:2px solid #222;padding-bottom:3px}
.sub{color:#555;margin-bottom:10px} .meta{display:grid;grid-template-columns:11rem 1fr;gap:3px 10px;margin:10px 0}
.meta div:nth-child(odd){color:#555} code{font-family:Consolas,monospace;font-size:11px;word-break:break-all}
.ok{background:#15803d;color:#fff;padding:1px 8px;border-radius:3px;font-weight:700} .bad{background:#b91c1c;color:#fff;padding:1px 8px;border-radius:3px;font-weight:700} .warn{background:#b45309;color:#fff;padding:1px 8px;border-radius:3px;font-weight:700}
.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:8px} .k{border:1px solid #bbb;border-radius:4px;padding:8px 10px} .k b{display:block;font-size:20px} .k span{color:#555;font-size:11px}
table{border-collapse:collapse;width:100%} th,td{border-bottom:1px solid #ddd;padding:3px 6px;text-align:left;vertical-align:top;font-size:12px} th{background:#eee;border-bottom:2px solid #888}
td.n{text-align:right;font-family:Consolas,monospace;white-space:nowrap} td.h{font-family:Consolas,monospace;color:#666} .dim{color:#777}
tr{page-break-inside:avoid} thead{display:table-header-group} .foot{margin-top:22px;border-top:1px solid #888;padding-top:8px;color:#444;font-size:11px}
.two{display:grid;grid-template-columns:1fr 1fr;gap:16px}
@media print{body{padding:0}}
</style></head><body>
<h1>Teleoperation Safety Trip Report</h1><div class="sub">StVFernLV profile &middot; 80 km/h cap &middot; approved-area geofence &middot; operator arming and handover &middot; TETHER vehicle-side safety unit</div>
<div class="meta">
<div>Generated</div><div>${esc(gen.toISOString())}</div>
<div>Event source</div><div>${esc(o.source || (c ? 'recorder log (hash-chained)' : 'station event cache (live)'))}</div>
<div>Chain verification</div><div>${chainHtml}</div>
<div>Final hash</div><div><code>${esc(finalHash || '--')}</code></div>
<div>Records</div><div>${events.length}${events.length ? ', vehicle time ' + fmtClock(events[0].t) + ' to ' + fmtClock(events[events.length - 1].t) : ''}</div>
${tel ? `<div>Last telemetry</div><div>mode ${esc(tel.mode)}, v ${(+tel.v * 3.6).toFixed(1)} km/h, total latency ${tel.lat && tel.lat.total != null ? Math.round(tel.lat.total) + ' ms' : '--'}${cov || tel.cov_n != null ? ', ' + esc(cov ? covCells.length : tel.cov_n) + ' connectivity cells learned' : ''}</div>` : ''}
</div>
<h2>Summary</h2>
<div class="kpis">
${kpi(fmtDur(K.armedMs), 'operating time armed')}${kpi(K.arms, 'arms (control taken)')}${kpi(K.handovers, 'handovers')}${kpi(K.rejected, 'rejected arm / handover')}
${kpi(K.interventions, 'envelope interventions')}${kpi(fmtDur(K.intervMs), 'total intervention duration')}${kpi(K.mrmN, 'minimal risk maneuvers')}${kpi(K.maxLat == null ? '--' : Math.round(K.maxLat) + ' ms', 'max latency seen in records')}
${kpi(K.stops.length ? mean(K.stops.map(s => s.m)).toFixed(1) + ' / ' + Math.max(...K.stops.map(s => s.m)).toFixed(1) + ' m' : '--', 'stop distance mean / max')}${kpi(K.stops.length ? mean(K.stops.map(s => s.s)).toFixed(1) + ' / ' + Math.max(...K.stops.map(s => s.s)).toFixed(1) + ' s' : '--', 'stop time mean / max')}${kpi(vin.length ? Math.max(...vin).toFixed(1) + ' km/h' : '--', 'max speed at MRM start')}${kpi(K.envStart + ' / ' + K.recStart, 'starts: envelope / recorder')}
</div>
<div class="two"><div><h2>MRMs by reason</h2><table><thead><tr><th>Reason</th><th class="n">Count</th></tr></thead><tbody>${mrmRows}</tbody></table></div>
<div><h2>Notes</h2><div class="dim">More than one ENVELOPE_START / RECORDER_START indicates supervised restarts (the safety unit restarts in milliseconds and brakes if moving). Stop figures are parsed from MRM_COMPLETE records (${K.stops.length} found).${covCells.length ? ' Learned connectivity: ' + covCells.length + ' cells, ' + Math.round(Math.min(...covCells)) + ' to ' + Math.round(Math.max(...covCells)) + ' ms.' : ''}</div></div></div>
<h2>Event timeline</h2>
<table><thead><tr><th class="n">Seq</th><th class="n">Time</th><th>Event</th><th>Detail</th><th>Hash</th></tr></thead><tbody>${rows || '<tr><td colspan="5" class="dim">no events</td></tr>'}</tbody></table>
<div class="foot"><b>Disclaimer.</b> Latency figures are network and video-pipeline delays measured by Tether (glass-to-glass and command uplink), not the performance of QNX or of the vehicle's own control loops. Times are vehicle uptime. This report is a convenience view; the authoritative record is the hash-chained log on the vehicle.</div>
</body></html>`;
}

module.exports = { buildReport, verifyChain, analyse };

if (require.main === module) {
  const a = process.argv.slice(2);
  let out = null, file = null;
  for (let i = 0; i < a.length; i++) { if (a[i] === '-o' || a[i] === '--out') out = a[++i]; else if (!file) file = a[i]; }
  if (!file) { console.error('usage: node tools/trip-report.js <events.log> [-o report.html]'); process.exit(2); }
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { console.error('cannot read ' + file + ': ' + e.message); process.exit(2); }
  const v = verifyChain(text);
  const html = buildReport({ events: v.events, chain: v, generatedAt: Date.now(), source: file });
  out = out || file.replace(/\.[^.\\/]*$/, '') + '-report.html';
  fs.writeFileSync(out, html);
  if (v.ok) console.log(`chain OK: ${v.count} records, final hash ${v.finalHash}`);
  else console.log(`CHAIN BROKEN: first bad line ${v.bad ? v.bad.line + ' (' + v.bad.why + ')' : '?'} of ${v.count}`);
  console.log('report written to ' + out);
  process.exit(v.ok ? 0 : 1);
}
