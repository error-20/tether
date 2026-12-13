'use strict';
/* TETHER shared client code: websocket + clock sync + protocol helpers + renderers. No dependencies. */
(function () {
  const T = {};
  window.T = T;

  T.MODE = {
    NORMAL: { color: '#22c55e', label: 'NORMAL' },
    LIMITED: { color: '#f59e0b', label: 'LIMITED' },
    MRM: { color: '#ef4444', label: 'MRM' },
    SAFE_STOP: { color: '#ef4444', label: 'SAFE STOP' },
    DISARMED: { color: '#8b93a7', label: 'DISARMED' },
  };
  T.modeInfo = m => T.MODE[m] || { color: '#8b93a7', label: m || '--' };
  T.A_BRAKE = 4.2;
  T.CAP_MS = 80 / 3.6;
  T.LAT_LIMIT = 600;
  T.kmh = v => (v || 0) * 3.6;
  T.clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  T.q = new URLSearchParams(location.search);

  // ------------------------------------------------------------ role tokens (docs/PROTOCOL.md 4.4, 7.1)
  // Each page needs the token of ITS role (operator.html -> operator, camera.html -> camera, mission/road -> mission,
  // the launcher index.html -> admin). The station prints URLs with ?k=<that token>. It is remembered per role, sent
  // in hello, and added to links only for a page whose role token this browser already holds.
  T.pageRole = function (path) {
    const f = String(path || location.pathname).split('/').pop().toLowerCase();
    return f === 'operator.html' ? 'operator' : f === 'camera.html' ? 'camera' : (f === 'mission.html' || f === 'road.html') ? 'mission' : (f === '' || f === 'index.html') ? 'admin' : null;
  };
  T.role = T.pageRole(location.pathname) || 'mission';
  const tokKey = r => 'tetherToken_' + r;
  T.tokenFor = function (r) {
    try { return localStorage.getItem(tokKey(r)) || ''; } catch (e) { return ''; }
  };
  T.token = (function () {
    const k = T.q.get('k');
    if (k) { try { localStorage.setItem(tokKey(T.role), k); } catch (e) { } return k; }
    return T.tokenFor(T.role);
  })();
  T.withToken = function (href) {
    if (!href || /^[a-z][a-z0-9+.-]*:/i.test(href) || href.charAt(0) === '#') return href;
    if (/[?&]k=/.test(href)) return href;
    const h = href.indexOf('#'), base = h < 0 ? href : href.slice(0, h), frag = h < 0 ? '' : href.slice(h);
    const dest = T.pageRole(base.split('?')[0]);                    // null for /api/... and assets: this page's own token
    const tok = (dest && dest !== T.role) ? T.tokenFor(dest) : T.token;
    if (!tok) return href;
    return base + (base.indexOf('?') < 0 ? '?' : '&') + 'k=' + encodeURIComponent(tok) + frag;
  };
  T.fixLinks = function () { for (const a of document.querySelectorAll('a[href]')) a.setAttribute('href', T.withToken(a.getAttribute('href'))); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', T.fixLinks); else T.fixLinks();

  // ------------------------------------------------------------ connection + clock sync
  /**
   * T.connect({role, id, on:{tel,map,evt,status,open,close,sync}, onBinary(ab)})
   * conn.now() = station clock (ms). conn.send(obj). conn.sendBin(blob|ArrayBuffer).
   */
  T.connect = function (opts) {
    // ids are unique per role (the station refuses a second connected id): viewers get a random suffix
    const myId = opts.role === 'mission' ? (opts.id.slice(0, 10) + '-' + Math.random().toString(16).slice(2, 6)) : opts.id;
    const conn = {
      role: opts.role, id: myId, authFail: false, idInUse: false, ws: null, open: false, tel: null, map: null, status: null, evts: [],
      offset: Date.now() - performance.now(), rtt: null, synced: false, samples: [], telAt: 0, mapListeners: [],
    };
    const on = opts.on || {};
    conn.now = () => performance.now() + conn.offset;
    conn.skew = () => conn.offset - (Date.now() - performance.now()); // station clock minus this device clock
    conn.skew = () => conn.offset - (Date.now() - performance.now()); // station clock minus this device clock
    conn.send = o => { if (conn.open) { try { conn.ws.send(JSON.stringify(o)); return true; } catch (e) { } } return false; };
    conn.sendBin = b => { if (conn.open) { try { conn.ws.send(b); return true; } catch (e) { } } return false; };
    conn.buffered = () => (conn.ws ? conn.ws.bufferedAmount : 0);
    const emit = (k, a) => { if (on[k]) { try { on[k](a, conn); } catch (e) { console.error(k, e); } } };
    let backoff = 400, syncTimer = null, syncCount = 0;

    function doSync() { conn.send({ type: 'sync', c: performance.now() }); }
    function connect() {
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      let ws;
      try { ws = new WebSocket(proto + '://' + location.host + '/ws'); } catch (e) { setTimeout(connect, 1000); return; }
      ws.binaryType = 'arraybuffer';
      conn.ws = ws;
      ws.onopen = () => {
        conn.open = true; backoff = 400; syncCount = 0;
        conn.send({ type: 'hello', role: opts.role, id: myId, token: opts.token || T.token });
        if (opts.subscribeVideo) conn.send({ type: 'subscribe', video: true });
        clearInterval(syncTimer);
        const tick = () => { doSync(); syncCount++; };
        tick(); syncTimer = setInterval(() => { tick(); if (syncCount === 12) { clearInterval(syncTimer); syncTimer = setInterval(tick, 2000); } }, 250);
        emit('open');
      };
      ws.onclose = ev => {
        conn.open = false; clearInterval(syncTimer);
        conn.authFail = !!(ev && ev.code === 4401);   // missing/wrong token: open the URL printed by the station (?k=...)
        emit('close');
        setTimeout(connect, conn.authFail ? 3000 : backoff); backoff = Math.min(2000, backoff * 1.5);
      };
      ws.onerror = () => { try { ws.close(); } catch (e) { } };
      ws.onmessage = ev => {
        if (typeof ev.data !== 'string') { if (opts.onBinary) { try { opts.onBinary(ev.data, conn); } catch (e) { console.error(e); } } return; }
        let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
        switch (m.type) {
          case 'sync': {
            const c1 = performance.now(), rtt = c1 - m.c;
            conn.samples.push({ rtt, off: m.s - (m.c + c1) / 2 });
            if (conn.samples.length > 20) conn.samples.shift();
            let best = conn.samples[0];
            for (const s of conn.samples) if (s.rtt < best.rtt) best = s;
            conn.offset = best.off; conn.rtt = best.rtt; conn.synced = true;
            emit('sync', conn);
            break;
          }
          case 'tel': conn.tel = m; conn.telAt = performance.now(); emit('tel', m); break;
          case 'map': conn.map = m; emit('map', m); break;
          case 'evt': conn.evts.push(m); if (conn.evts.length > 300) conn.evts.shift(); emit('evt', m); break;
          case 'status': conn.status = m; emit('status', m); break;
          case 'error': conn.idInUse = /id in use/.test(m.error || ''); emit('error', m); break;
          default: emit(m.type, m);
        }
      };
    }
    connect();
    return conn;
  };

  // ------------------------------------------------------------ binary frame helpers
  T.parseFrame = function (ab) {
    const dv = new DataView(ab);
    const hl = dv.getUint32(0, false);
    if (hl > 4096 || 4 + hl >= ab.byteLength) return null;
    const header = JSON.parse(new TextDecoder().decode(new Uint8Array(ab, 4, hl)));
    return { header, blob: new Blob([new Uint8Array(ab, 4 + hl)], { type: 'image/jpeg' }) };
  };
  T.buildFrame = function (header, jpegBlob) {
    const hb = new TextEncoder().encode(JSON.stringify(header));
    const len = new Uint8Array(4); new DataView(len.buffer).setUint32(0, hb.length, false);
    return new Blob([len, hb, jpegBlob]);
  };

  // ------------------------------------------------------------ formatting
  T.fmt = (v, d = 0) => (v == null || !isFinite(v)) ? '--' : (+v).toFixed(d);
  T.hash = h => h ? String(h).slice(0, 8) : '';
  // Wall-clock ms (vehicle CLOCK_REALTIME) -> local HH:MM:SS.mmm
  T.hhmmss = ms => {
    const d = new Date(ms), p = (n, w) => String(n).padStart(w || 2, '0');
    return p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds()) + '.' + p(d.getMilliseconds(), 3);
  };
  T.stopDist = function (tel) {
    if (!tel) return { blind: 0, brake: 0, total: 0 };
    const tl = ((tel.lat && tel.lat.total) || 0) / 1000, v = tel.v || 0;
    const blind = v * tl, brake = v * v / (2 * T.A_BRAKE);
    return { blind, brake, total: blind + brake };
  };
  // ------------------------------------------------------------ perception + shadow mode (docs/PROTOCOL.md section 9)
  // TEL.perc = {on, d, label, tight}: a cross-check that can only make the vehicle more cautious (monocular distance: approximate).
  T.percText = function (p) {
    if (!p) return { txt: 'perception: n/a', cls: 'off' };
    if (!p.on) return { txt: 'perception: off', cls: 'off' };
    if (!(p.d >= 0)) return { txt: 'perception: clear', cls: 'ok' };
    const w = (p.label || 'object').replace(/_/g, ' ') + ' ' + (+p.d).toFixed(1) + ' m';
    return p.tight ? { txt: 'perception: ' + w + ' — tightening', cls: 'tight' } : { txt: 'perception: ' + w, cls: 'ok' };
  };
  // TEL.shadow = {on, v, v_max, state, limit_n, stop_n, lat, lon, reason}: a real car, Tether only watches (never actuates).
  T.SHADOW_STATE = { OK: { label: 'OK', color: '#22c55e' }, LIMIT: { label: 'WOULD LIMIT', color: '#f59e0b' }, STOP: { label: 'WOULD STOP', color: '#ef4444' } };
  T.shadowState = s => T.SHADOW_STATE[s] || { label: s || '--', color: '#8b93a7' };
  T.wakeLock = async function () { try { if (navigator.wakeLock) await navigator.wakeLock.request('screen'); } catch (e) { } };
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') T.wakeLock(); });

  // ------------------------------------------------------------ map geometry cache
  function prepMap(map) {
    if (map._g) return map._g;
    const pts = map.road || [], closed = map.closed !== false;
    const dense = [];
    const n = pts.length, segs = closed ? n : n - 1;
    let s = 0;
    for (let i = 0; i < segs; i++) {
      const a = pts[i], b = pts[(i + 1) % n];
      const L = Math.hypot(b[0] - a[0], b[1] - a[1]), k = Math.max(1, Math.ceil(L / 2.5));
      for (let j = 0; j < k; j++) { const f = j / k; dense.push({ x: a[0] + (b[0] - a[0]) * f, y: a[1] + (b[1] - a[1]) * f, s: s + L * f }); }
      s += L;
    }
    if (!closed && n) dense.push({ x: pts[n - 1][0], y: pts[n - 1][1], s });
    const m = dense.length;
    for (let i = 0; i < m; i++) {
      const p = dense[(i - 1 + m) % m], q = dense[(i + 1) % m];
      let tx = q.x - p.x, ty = q.y - p.y; const l = Math.hypot(tx, ty) || 1; tx /= l; ty /= l;
      dense[i].tx = tx; dense[i].ty = ty;
    }
    let minx = 1e9, miny = 1e9, maxx = -1e9, maxy = -1e9;
    const ext = (x, y) => { minx = Math.min(minx, x); miny = Math.min(miny, y); maxx = Math.max(maxx, x); maxy = Math.max(maxy, y); };
    for (const p of pts) ext(p[0], p[1]);
    for (const p of map.fence || []) ext(p[0], p[1]);
    for (const o of map.obstacles || []) ext(o.x, o.y);
    // fence subdivision for walls
    const fd = [];
    const f = map.fence || [];
    for (let i = 0; i < f.length; i++) {
      const a = f[i], b = f[(i + 1) % f.length];
      const L = Math.hypot(b[0] - a[0], b[1] - a[1]), k = Math.max(1, Math.ceil(L / 6));
      for (let j = 0; j <= k; j++) fd.push([a[0] + (b[0] - a[0]) * j / k, a[1] + (b[1] - a[1]) * j / k, j === k]);
    }
    map._g = { dense, closed, bounds: { minx, miny, maxx, maxy }, fenceDense: fd, total: s };
    return map._g;
  }
  T.prepMap = prepMap;

  function pointInPoly(px, py, poly) {
    let ins = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
      if ((yi > py) !== (yj > py) && px < (xj - xi) * (py - yi) / (yj - yi) + xi) ins = !ins;
    }
    return ins;
  }
  T.pointInPoly = pointInPoly;

  // ------------------------------------------------------------ synthetic forward view
  /** Perspective view from the car, rendered from TEL + MAP. */
  T.drawSynthetic = function (ctx, W, H, tel, map, opts) {
    opts = opts || {};
    const horizon = H * 0.44, f = W * 0.82, camH = 1.35, NEAR = 0.7;
    // sky
    let g = ctx.createLinearGradient(0, 0, 0, horizon);
    g.addColorStop(0, '#0b1730'); g.addColorStop(1, '#3a5a86');
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, horizon + 1);
    g = ctx.createLinearGradient(0, horizon, 0, H);
    g.addColorStop(0, '#2b3a2e'); g.addColorStop(1, '#16201a');
    ctx.fillStyle = g; ctx.fillRect(0, horizon, W, H - horizon);
    if (!tel || !map || !map.road) {
      ctx.fillStyle = '#9fb0c8'; ctx.font = (H * 0.05) + 'px system-ui'; ctx.textAlign = 'center';
      ctx.fillText(tel ? 'waiting for map' : 'waiting for telemetry', W / 2, H / 2); return;
    }
    const G = prepMap(map);
    const ch = Math.cos(tel.hdg), sh = Math.sin(tel.hdg);
    const cx = tel.x + ch * 1.2, cy = tel.y + sh * 1.2;
    // world -> camera: [fwd, left]
    const cam = (x, y) => { const dx = x - cx, dy = y - cy; return [dx * ch + dy * sh, -dx * sh + dy * ch]; };
    const proj = (fw, lf, up) => [W / 2 - f * lf / fw, horizon + f * (camH - up) / fw];
    function poly3(P, fill, stroke, lw) { // P: [[fwd,left,up],...] in camera space, clipped to near plane
      const out = [];
      for (let i = 0; i < P.length; i++) {
        const a = P[i], b = P[(i + 1) % P.length];
        const ain = a[0] >= NEAR, bin = b[0] >= NEAR;
        if (ain) out.push(a);
        if (ain !== bin) { const t = (NEAR - a[0]) / (b[0] - a[0]); out.push([NEAR, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]); }
      }
      if (out.length < 3) return;
      ctx.beginPath();
      for (let i = 0; i < out.length; i++) { const p = proj(out[i][0], out[i][1], out[i][2]); if (i) ctx.lineTo(p[0], p[1]); else ctx.moveTo(p[0], p[1]); }
      ctx.closePath();
      if (fill) { ctx.fillStyle = fill; ctx.fill(); }
      if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = lw || 1; ctx.stroke(); }
    }
    const hw = (map.road_width || 7) / 2;
    const D = G.dense, m = D.length;
    const vis = [];
    for (let i = 0; i < m; i++) {
      const j = G.closed ? (i + 1) % m : i + 1; if (j >= m) continue;
      const a = cam(D[i].x, D[i].y); const d = Math.hypot(a[0], a[1]);
      if (d > 220 || (a[0] < -8 && d > 8)) continue;
      vis.push([i, j, d]);
    }
    vis.sort((p, q) => q[2] - p[2]);
    const lat = (p, off) => { const c = cam(p.x - p.ty * off, p.y + p.tx * off); return c; }; // left normal = (-ty, tx)
    function strip(i, j, o0, o1, col, dz) {
      const a = D[i], b = D[j];
      const A0 = lat(a, o0), A1 = lat(a, o1), B0 = lat(b, o0), B1 = lat(b, o1), z = dz || 0;
      poly3([[A0[0], A0[1], z], [B0[0], B0[1], z], [B1[0], B1[1], z], [A1[0], A1[1], z]], col);
    }
    for (const [i, j] of vis) {
      const stripe = Math.floor(D[i].s / 5) % 2;
      strip(i, j, -hw - 1.2, hw + 1.2, '#1a2230');            // shoulder
      strip(i, j, -hw, hw, stripe ? '#3a4150' : '#353c4a');   // asphalt
      strip(i, j, hw - 0.35, hw - 0.1, '#e8edf5');             // left edge line
      strip(i, j, -hw + 0.1, -hw + 0.35, '#e8edf5');
      if (Math.floor(D[i].s / 4) % 2 === 0) strip(i, j, -0.12, 0.12, '#f5c542');
    }
    // geofence walls
    const FD = G.fenceDense;
    ctx.save();
    for (let i = 0; i + 1 < FD.length; i++) {
      if (FD[i][2]) continue;
      const a = cam(FD[i][0], FD[i][1]), b = cam(FD[i + 1][0], FD[i + 1][1]);
      if (a[0] < -5 && b[0] < -5) continue;
      if (Math.hypot(a[0], a[1]) > 260 && Math.hypot(b[0], b[1]) > 260) continue;
      poly3([[a[0], a[1], 0], [b[0], b[1], 0], [b[0], b[1], 2.2], [a[0], a[1], 2.2]], 'rgba(255,120,40,0.16)', 'rgba(255,140,60,0.55)', 1);
    }
    ctx.restore();
    // obstacles
    const obs = (map.obstacles || []).map(o => { const c = cam(o.x, o.y); return { o, fw: c[0], lf: c[1] }; })
      .filter(e => e.fw > NEAR + 0.3 && e.fw < 160).sort((a, b) => b.fw - a.fw);
    for (const e of obs) {
      const o = e.o, hgt = /ped/i.test(o.label || '') ? 1.8 : /van|truck/i.test(o.label || '') ? 2.4 : 1.5;
      const w = Math.max(o.r * 2, 0.5);
      const bl = proj(e.fw, e.lf + w / 2, 0), tr = proj(e.fw, e.lf - w / 2, hgt);
      const x0 = Math.min(bl[0], tr[0]), x1 = Math.max(bl[0], tr[0]), y0 = tr[1], y1 = bl[1];
      ctx.fillStyle = 'rgba(0,0,0,0.35)'; ctx.beginPath(); ctx.ellipse((x0 + x1) / 2, y1, (x1 - x0) * 0.6, Math.max(2, (x1 - x0) * 0.08), 0, 0, 7); ctx.fill();
      ctx.fillStyle = '#d6453d'; ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
      ctx.fillStyle = 'rgba(255,255,255,0.22)'; ctx.fillRect(x0, y0, x1 - x0, (y1 - y0) * 0.35);
      ctx.strokeStyle = '#ffd1ce'; ctx.lineWidth = 2; ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
      const fs = Math.max(10, Math.min(H * 0.04, (x1 - x0) * 0.25 + 8));
      ctx.font = '600 ' + fs + 'px system-ui'; ctx.textAlign = 'center'; ctx.fillStyle = '#fff';
      ctx.fillText((o.label || 'obstacle') + ' ' + Math.round(e.fw) + ' m', (x0 + x1) / 2, y0 - 6);
    }
    // hood
    if (!opts.noHood) {
      ctx.fillStyle = '#0a0d13';
      ctx.beginPath(); ctx.moveTo(W * 0.18, H); ctx.lineTo(W * 0.3, H * 0.9); ctx.lineTo(W * 0.7, H * 0.9); ctx.lineTo(W * 0.82, H); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.08)'; ctx.lineWidth = 2; ctx.stroke();
    }
    if (opts.watermark) {
      ctx.font = '600 ' + Math.round(H * 0.035) + 'px system-ui'; ctx.textAlign = 'left'; ctx.fillStyle = 'rgba(255,255,255,0.55)';
      ctx.fillText(opts.watermark, 10, H - 10);
    }
  };

  // ------------------------------------------------------------ top-down map
  /**
   * opts: {trail:[[x,y],..], cone:true, pad, follow:false, flash:bool, labels:true}
   */
  T.drawMap = function (ctx, W, H, tel, map, opts) {
    opts = opts || {};
    ctx.clearRect(0, 0, W, H);
    if (!map || !map.road) {
      ctx.fillStyle = '#6b7690'; ctx.font = '600 ' + Math.round(H * 0.04) + 'px system-ui'; ctx.textAlign = 'center';
      ctx.fillText('waiting for MAP from vehicle...', W / 2, H / 2); return;
    }
    const G = prepMap(map), b = G.bounds, pad = opts.pad == null ? 30 : opts.pad;
    let sc, ox, oy, cxw, cyw;
    if (opts.follow && tel) {
      sc = opts.scale || Math.min(W, H) / 90; cxw = tel.x; cyw = tel.y;
    } else {
      const bw = Math.max(1, b.maxx - b.minx), bh = Math.max(1, b.maxy - b.miny);
      sc = Math.min((W - 2 * pad) / bw, (H - 2 * pad) / bh);
      cxw = (b.minx + b.maxx) / 2; cyw = (b.miny + b.maxy) / 2;
    }
    ox = W / 2; oy = H / 2;
    const S = (x, y) => [ox + (x - cxw) * sc, oy - (y - cyw) * sc];
    // grid
    ctx.strokeStyle = 'rgba(120,140,180,0.08)'; ctx.lineWidth = 1;
    const gs = 20, x0 = Math.floor((cxw - ox / sc) / gs) * gs, x1 = cxw + ox / sc, y0 = Math.floor((cyw - oy / sc) / gs) * gs, y1 = cyw + oy / sc;
    ctx.beginPath();
    for (let x = x0; x <= x1; x += gs) { const p = S(x, 0)[0]; ctx.moveTo(p, 0); ctx.lineTo(p, H); }
    for (let y = y0; y <= y1; y += gs) { const p = S(0, y)[1]; ctx.moveTo(0, p); ctx.lineTo(W, p); }
    ctx.stroke();
    // geofence
    const fence = map.fence || [];
    if (fence.length > 2) {
      ctx.beginPath();
      fence.forEach((p, i) => { const s = S(p[0], p[1]); i ? ctx.lineTo(s[0], s[1]) : ctx.moveTo(s[0], s[1]); });
      ctx.closePath();
      ctx.fillStyle = 'rgba(34,197,94,0.07)'; ctx.fill();
      ctx.setLineDash([10, 6]); ctx.strokeStyle = 'rgba(34,197,94,0.75)'; ctx.lineWidth = 2; ctx.stroke(); ctx.setLineDash([]);
      if (opts.labels !== false) {
        let fx0 = 1e9, fx1 = -1e9, fy1 = -1e9;
        for (const p of fence) { fx0 = Math.min(fx0, p[0]); fx1 = Math.max(fx1, p[0]); fy1 = Math.max(fy1, p[1]); }
        const s = S((fx0 + fx1) / 2, fy1);
        ctx.fillStyle = 'rgba(34,197,94,0.9)'; ctx.font = '600 ' + Math.max(10, H * 0.018) + 'px system-ui'; ctx.textAlign = 'center';
        ctx.fillText('APPROVED AREA (geofence)', s[0], s[1] + 18);
      }
    }
    // road
    const roadPath = () => {
      ctx.beginPath();
      G.dense.forEach((p, i) => { const s = S(p.x, p.y); i ? ctx.lineTo(s[0], s[1]) : ctx.moveTo(s[0], s[1]); });
      if (G.closed) ctx.closePath();
    };
    const rw = Math.max(4, (map.road_width || 7) * sc);
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    roadPath(); ctx.strokeStyle = '#46506a'; ctx.lineWidth = rw + 3; ctx.stroke();
    roadPath(); ctx.strokeStyle = '#262d3c'; ctx.lineWidth = rw; ctx.stroke();
    roadPath(); ctx.setLineDash([8, 10]); ctx.strokeStyle = 'rgba(245,197,66,0.55)'; ctx.lineWidth = 1.5; ctx.stroke(); ctx.setLineDash([]);
    if (opts.layer) opts.layer(ctx, S, sc);
    // obstacles
    for (const o of map.obstacles || []) {
      const s = S(o.x, o.y), r = Math.max(5, o.r * sc);
      ctx.fillStyle = 'rgba(239,68,68,0.85)'; ctx.strokeStyle = '#ffb4ae'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(s[0], s[1], r, 0, 7); ctx.fill(); ctx.stroke();
      if (opts.labels !== false) { ctx.fillStyle = '#ffd1ce'; ctx.font = '600 ' + Math.max(9, H * 0.016) + 'px system-ui'; ctx.textAlign = 'center'; ctx.fillText(o.label || 'obstacle', s[0], s[1] - r - 5); }
    }
    // trail
    if (opts.trail && opts.trail.length > 1) {
      const n = opts.trail.length;
      for (let i = 1; i < n; i += 2) {
        const a = S(opts.trail[i - 1][0], opts.trail[i - 1][1]), c = S(opts.trail[i][0], opts.trail[i][1]);
        ctx.strokeStyle = 'rgba(94,200,255,' + (0.05 + 0.6 * i / n).toFixed(2) + ')'; ctx.lineWidth = 3;
        ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(c[0], c[1]); ctx.stroke();
      }
    }
    if (!tel) return;
    const car = S(tel.x, tel.y), ang = -tel.hdg;
    // stopping-distance cone: blind distance (red) + braking distance (amber)
    if (opts.cone !== false) {
      const sd = T.stopDist(tel), half = 0.16;
      const wedge = (r0, r1, fill) => {
        if (r1 <= r0) return;
        ctx.beginPath(); ctx.arc(car[0], car[1], r1 * sc, ang - half, ang + half); ctx.arc(car[0], car[1], r0 * sc, ang + half, ang - half, true); ctx.closePath();
        ctx.fillStyle = fill; ctx.fill();
      };
      wedge(0, sd.blind, 'rgba(239,68,68,0.40)');
      wedge(sd.blind, sd.total, 'rgba(245,158,11,0.32)');
      ctx.strokeStyle = 'rgba(245,158,11,0.9)'; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(car[0], car[1], sd.total * sc, ang - half, ang + half); ctx.stroke();
      // visible free distance marker
      const df = tel.d_free;
      if (df != null && df < 300) {
        ctx.setLineDash([5, 5]); ctx.strokeStyle = 'rgba(255,255,255,0.8)'; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(car[0], car[1], df * sc, ang - half * 1.4, ang + half * 1.4); ctx.stroke(); ctx.setLineDash([]);
      }
      if (opts.labels !== false && sd.total > 0.5) {
        const lx = car[0] + Math.cos(ang) * sd.total * sc, ly = car[1] + Math.sin(ang) * sd.total * sc;
        ctx.fillStyle = '#ffd9a0'; ctx.font = '700 ' + Math.max(10, H * 0.02) + 'px system-ui'; ctx.textAlign = 'center';
        ctx.fillText('stop ' + sd.total.toFixed(1) + ' m', lx, ly - 10);
      }
    }
    // car
    const mc = T.modeInfo(tel.mode).color, L = Math.max(14, 4.6 * sc), Wd = Math.max(7, 1.95 * sc);
    ctx.save(); ctx.translate(car[0], car[1]); ctx.rotate(ang);
    if (tel.hazard && (opts.flash !== false) && Math.floor(performance.now() / 300) % 2 === 0) { ctx.shadowColor = '#ff5a4d'; ctx.shadowBlur = 24; }
    ctx.fillStyle = mc; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.roundRect ? ctx.roundRect(-L / 2, -Wd / 2, L, Wd, 3) : ctx.rect(-L / 2, -Wd / 2, L, Wd); ctx.fill(); ctx.stroke();
    ctx.shadowBlur = 0; ctx.fillStyle = 'rgba(0,0,0,0.55)'; ctx.fillRect(L * 0.1, -Wd * 0.36, L * 0.28, Wd * 0.72);
    ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.moveTo(L / 2 + 6, 0); ctx.lineTo(L / 2 - 1, -4); ctx.lineTo(L / 2 - 1, 4); ctx.fill();
    ctx.restore();
  };
})();
