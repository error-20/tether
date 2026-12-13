#!/usr/bin/env node
'use strict';
/*
 * Self-test of the perception maths of station/public/perception.js (docs/PROTOCOL.md 9.1): focal length, monocular distance,
 * clamping, in-path corridor, truncated boxes, label grammar, conservative smoothing. No browser, no model: numbers only.
 *   node tools/perception-selftest.js        exit 0 / 1
 */
const TP = require('../station/public/perception.js');
let bad = 0;
const check = (n, ok, d) => { if (!ok) bad++; console.log((ok ? 'PASS ' : 'FAIL ') + n + (d ? '  (' + d + ')' : '')); };
const near = (a, b, e) => Math.abs(a - b) <= e;

// 16:9 video, auto FOV: 2*atan(tan(34.5 deg)*9/16) = 42.3 deg
const v169 = TP.autoVfov(1280, 720), v43 = TP.autoVfov(1280, 960), vp = TP.autoVfov(720, 1280);
check('auto vertical FOV: 16:9 landscape ~42.3 deg, 4:3 ~54.5 deg, portrait 69 deg', near(v169, 42.3, 0.2) && near(v43, 54.5, 0.3) && near(vp, 69, 0.01), `${v169.toFixed(1)} / ${v43.toFixed(1)} / ${vp.toFixed(1)}`);
const f = TP.focalPx(720, 42.3);
check('focal length in pixels: f = (H/2)/tan(vfov/2)', near(f, 360 / Math.tan(21.15 * Math.PI / 180), 0.01) && near(f, 929, 3), f.toFixed(1));
// a 1.7 m person whose box is 100 px high on a 720 px frame: d = f*1.7/100
check('person 100 px high at 720 px, vfov 42.3: d = f*1.7/100 = 15.8 m', near(TP.distance('person', 100, 720, 42.3, false), f * 1.7 / 100, 0.01), TP.distance('person', 100, 720, 42.3, false).toFixed(2));
check('distance is inversely proportional to box height (halving the box doubles d)', near(TP.distance('car', 50, 720, 42.3) / TP.distance('car', 100, 720, 42.3), 2, 1e-9));
check('per-class heights: truck 3.2 m reads 2.13x farther than a car 1.5 m for the same box', near(TP.distance('truck', 80, 720, 42.3) / TP.distance('car', 80, 720, 42.3), 3.2 / 1.5, 1e-9));
check('clamped to 0.5..200 m', TP.distance('person', 5000, 720, 42.3) === 0.5 && TP.distance('person', 1, 720, 42.3) === 200);
check('truncated box is made nearer (x0.7), never farther', near(TP.distance('person', 300, 720, 42.3, true), 0.7 * TP.distance('person', 300, 720, 42.3, false), 1e-9));
check('unknown class, zero box, silly FOV give no distance', TP.distance('chair', 100, 720, 42.3) === null && TP.distance('person', 0, 720, 42.3) === null && TP.distance('person', 100, 720, 0) === null && TP.distance('person', 100, 720, 200) === null);

// corridor: central 34 % of 1280 = x 422.4 .. 857.6
const W = 1280, H = 720, o = { vfov: 42.3, corridor: 0.34 };
const P = (cls, x, w, h, score, y) => ({ class: cls, score: score == null ? 0.9 : score, bbox: [x, y == null ? 200 : y, w, h] });
check('box inside the corridor is in the path', !!TP.nearestInPath([P('person', 600, 80, 200)], W, H, o));
check('box fully left or right of the corridor is not', !TP.nearestInPath([P('person', 100, 100, 200), P('person', 1000, 100, 200)], W, H, o));
check('box that only overlaps the corridor edge counts', !!TP.nearestInPath([P('car', 380, 100, 150)], W, H, o) && !TP.nearestInPath([P('car', 300, 100, 150)], W, H, o));
check('score below 0.5 is ignored, classes outside the list are ignored', !TP.nearestInPath([P('person', 600, 80, 200, 0.49)], W, H, o) && !TP.nearestInPath([P('chair', 600, 80, 200)], W, H, o) && !TP.nearestInPath([P('stop sign', 600, 80, 200)], W, H, o));
const two = TP.nearestInPath([P('person', 600, 40, 100), P('car', 650, 300, 250)], W, H, o);
check('the NEAREST in-path object wins', two && two.label === 'car', two && `${two.label} ${two.d.toFixed(1)} m`);
check('label grammar [a-z_]{1,15}; conf integer 0..100', TP.label('traffic light') === 'traffic_light' && TP.label('Person') === 'person' && /^[a-z_]{1,15}$/.test(TP.label('very long class name here')) && two.conf === 90 && Number.isInteger(two.conf));
const cut = TP.nearestInPath([P('person', 600, 80, 400, 0.9, 330)], W, H, o);
check('a box touching the bottom edge is flagged truncated and nearer', cut && cut.trunc === true && cut.d < TP.distance('person', 400, 720, 42.3, false));
check('corridor is configurable (100 % sees the whole frame)', !!TP.nearestInPath([P('person', 100, 100, 200)], W, H, { vfov: 42.3, corridor: 1 }));

// smoothing: min of the last 3, a clear result counts as infinitely far
const sm = TP.Smoother(3), A = { d: 12, label: 'person', conf: 80 }, B = { d: 7, label: 'person', conf: 80 };
const seq = [sm.push(A), sm.push(null), sm.push(B), sm.push(null), sm.push(null), sm.push(null)];
check('smoothing keeps the nearest of the last 3 results (a detection survives 2 clear frames)', seq[1] === A && seq[2] === B && seq[3] === B && seq[4] === B && seq[5] === null);
check('smoothing is conservative: never reports a larger distance than the minimum of the window', (() => { const s2 = TP.Smoother(3); let ok = true; const ds = [20, 15, 30, 9, 25, 40, 40, 40]; const win = []; for (const d of ds) { win.push(d); if (win.length > 3) win.shift(); const r = s2.push({ d }); if (r.d !== Math.min(...win)) ok = false; } return ok; })());
console.log(bad ? `\n${bad} FAILED` : '\nALL PASSED');
process.exit(bad ? 1 : 0);
