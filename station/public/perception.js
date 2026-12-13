'use strict';
/*
 * TETHER perception cross-check (docs/PROTOCOL.md section 9.1). Used by camera.html only, and only when the user turns
 * "Perception" on. It can only make Tether MORE cautious: the vehicle takes min(its own free distance, the distance
 * reported here). Monocular distance is an approximation (see the notes at distance()).
 *
 * This file is pure (no DOM) so tools/perception-selftest.js can run it under node. The lazy CDN loader needs a browser.
 */
(function (root) {
  const TP = {};

  // Real heights (m) by COCO class. Only classes that matter in front of a car; each height is typical, not exact:
  // the distance error scales with the real object's deviation from it (a 1.9 m person reads 12 % too far).
  TP.CLASS_H = {
    person: 1.7, bicycle: 1.6, motorcycle: 1.5, car: 1.5, bus: 3.0, truck: 3.2,
    dog: 0.6, horse: 2.0, cow: 1.5, sheep: 0.9,
  };
  TP.DEFAULTS = { corridor: 0.34, minScore: 0.5, hfovLong: 69, smooth: 3 };
  TP.D_MIN = 0.5; TP.D_MAX = 200;

  // Default field of view. A typical phone main camera (26 mm equivalent) has about 69 degrees across the LONG side of its
  // 4:3 sensor. A 16:9 video made from it keeps that width, so its vertical FOV is 2*atan(tan(34.5 deg) * 9/16) = 42.3 deg.
  // The page uses this automatically (from the real video size) unless ?vfov= / the field gives a number.
  TP.autoVfov = function (vw, vh) {
    const long = Math.max(vw, vh);
    return 2 * Math.atan(Math.tan(TP.DEFAULTS.hfovLong / 2 * Math.PI / 180) * vh / long) * 180 / Math.PI;
  };
  // focal length in pixels from the vertical FOV and the frame height the boxes are measured in
  TP.focalPx = (frameH, vfovDeg) => (frameH / 2) / Math.tan(vfovDeg * Math.PI / 360);

  // d = f_px * H_real / h_px, clamped to 0.5..200 m. A box cut off by the top or bottom edge of the frame is shorter than the
  // object, which would read as too far: it is divided by a safety factor (0.7) so the error goes the cautious way.
  TP.distance = function (label, boxH, frameH, vfovDeg, truncated) {
    const H = TP.CLASS_H[label];
    if (!H || !(boxH > 0) || !(frameH > 0) || !(vfovDeg > 1 && vfovDeg < 170)) return null;
    let d = TP.focalPx(frameH, vfovDeg) * H / boxH;
    if (truncated) d *= 0.7;
    return Math.min(TP.D_MAX, Math.max(TP.D_MIN, d));
  };

  // COCO class name -> the label grammar [a-z_]{1,15}
  TP.label = c => String(c || '').toLowerCase().replace(/[^a-z]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 15) || 'object';

  // predictions: [{bbox:[x,y,w,h], class, score}] in frame pixels. Returns the NEAREST in-path object or null.
  // In path = score >= minScore and the box overlaps the central corridor (fraction of the width) horizontally.
  TP.nearestInPath = function (preds, W, H, o) {
    o = Object.assign({}, TP.DEFAULTS, o || {});
    const lo = W * (0.5 - o.corridor / 2), hi = W * (0.5 + o.corridor / 2);
    let best = null;
    for (const p of preds || []) {
      if (!p || !p.bbox || !(p.score >= o.minScore) || !TP.CLASS_H[p.class]) continue;
      const x = p.bbox[0], y = p.bbox[1], w = p.bbox[2], h = p.bbox[3];
      if (!(x + w > lo && x < hi)) continue;
      const trunc = y <= H * 0.01 || y + h >= H * 0.99;
      const d = TP.distance(p.class, h, H, o.vfov, trunc);
      if (d == null) continue;
      if (!best || d < best.d) best = { d, label: TP.label(p.class), conf: Math.round(p.score * 100), box: p.bbox, trunc };
    }
    return best;
  };

  // Smoothing that errs on the near side: the reported value is the minimum over the last N inferences (a clear result counts
  // as "infinitely far"), so one detection stays in effect for N inferences and a single missed frame does not release the car.
  TP.Smoother = function (n) {
    const h = [];
    return {
      push(r) { h.push(r); while (h.length > (n || TP.DEFAULTS.smooth)) h.shift(); return this.value(); },
      value() { let b = null; for (const r of h) if (r && (!b || r.d < b.d)) b = r; return b; },
      reset() { h.length = 0; },
    };
  };

  // ---- lazy CDN loader (browser only). Pinned versions + Subresource Integrity. Model weights are fetched by coco-ssd
  // itself from storage.googleapis.com/tfjs-models (not from jsDelivr).
  const LIBS = [
    ['https://cdn.jsdelivr.net/npm/@tensorflow/tfjs@4.22.0/dist/tf.min.js', 'sha384-vE8hbVJ4lezako5rlvE7bY0BVzWlFhZncPlckrqNwcUQpVtgbENTgZ8TBbnPjZre'],
    ['https://cdn.jsdelivr.net/npm/@tensorflow-models/coco-ssd@2.2.3/dist/coco-ssd.min.js', 'sha384-7qLdgfEQyO9ZQi9ArRHigK+IBto4XPk468jAqc+fnsXaZIcMAhQeLwzggRK7aESl'],
  ];
  function addScript(src, integrity) {
    return new Promise((ok, no) => {
      const s = document.createElement('script');
      s.src = src; s.integrity = integrity; s.crossOrigin = 'anonymous'; s.async = true;
      s.onload = ok; s.onerror = () => no(new Error('cannot load ' + src));
      document.head.appendChild(s);
    });
  }
  let loading = null;
  // Resolves with the model, or rejects (offline, blocked, no WebGL ...): the caller shows "perception unavailable".
  TP.load = function (timeoutMs) {
    if (loading) return loading;
    loading = (async () => {
      if (typeof document === 'undefined') throw new Error('no document');
      for (const [src, sri] of LIBS) await addScript(src, sri);
      if (!root.cocoSsd || !root.tf) throw new Error('library missing');
      try { await root.tf.setBackend('webgl'); } catch (e) { /* tf falls back to cpu/wasm by itself */ }
      await root.tf.ready();
      return root.cocoSsd.load({ base: 'lite_mobilenet_v2' });
    })();
    const tmo = new Promise((_, no) => setTimeout(() => no(new Error('timeout')), timeoutMs || 45000));
    loading = Promise.race([loading, tmo]);
    loading.catch(() => { loading = null; });   // allow a retry after a failure
    return loading;
  };

  root.TP = TP;
  if (typeof module !== 'undefined' && module.exports) module.exports = TP;
})(typeof window !== 'undefined' ? window : globalThis);
