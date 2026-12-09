#!/usr/bin/env node
'use strict';
/*
 * esp32-sim: software twin of hardware/esp32-rc/esp32-rc.ino. Same UDP contract (docs/PROTOCOL.md 1b + 5.2 + 6.3: HMAC with an ESP32 nonce, 64-bit seq, freshness window, signed S), same constants,
 * same control logic (ported 1:1 from the C sketch). Use it to rehearse without hardware:
 *
 *   node tools/esp32-sim.js                      listen on UDP 4210, live status line
 *   node tools/esp32-sim.js --port 4211 --csv run.csv
 *   node tools/esp32-sim.js --selftest           synthetic stream + assertions (CI-able), exit code 0/1
 *   node tools/esp32-sim.js --steer-dc           emulate the STEER_DC (toy car) variant
 *
 * Constants are read from hardware/esp32-rc/config.h (so calibration there carries over); built-in defaults match it.
 * Override: --set MAX_DUTY=0.5 --set V_FULL_MPS=20
 */
const dgram = require('dgram');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------- config (mirrors config.h)
const DEFAULTS = {
  V_FULL_MPS: 22.2, MAX_DUTY: 0.35, DUTY_START: 0.0, SLEW_UP_PER_S: 1.5, SLEW_DOWN_PER_S: 6.0,
  V_BRAKE_ON: 0.15, V_BRAKE_OFF: 0.30, MRM_BRAKE_V: 1.0, FAILSAFE_MS: 250, V_MAX_CLAMP: 30.0, STEER_MAX_RAD: 0.70,
  MOTOR_INVERT: 0, SERVO_CENTER_DEG: 90.0, SERVO_GAIN_DEG_PER_RAD: 54.5, SERVO_MAX_DEG: 35.0, SERVO_INVERT: 0,
  SERVO_US_MIN: 500, SERVO_US_MAX: 2400, STEER_DC_THRESH: 0.12, STEER_DC_DUTY: 0.70, STEER_DC_INVERT: 0,
  STATUS_HZ: 10, UDP_PORT: 4210, BATT_DIV_RATIO: 4.03,
};
const TEST_KEY = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f'; // selftest only
const HEX64 = /^[0-9a-fA-F]{64}$/;
// V packet as the vehicle sends it (5.2): "<payload> |E <nonce> <mac>", mac = first 16 bytes hex of
// HMAC-SHA256(key, "V\n" + nonce + "\n" + payload)
function signV(keyHex, nonce, payload) {
  const mac = crypto.createHmac('sha256', Buffer.from(keyHex, 'hex')).update('V\n' + nonce + '\n').update(payload).digest('hex').slice(0, 32);
  return payload + ' |E ' + nonce + ' ' + mac;
}
// S packet as the car sends it (6.3): "<payload> |E <mac>", mac = first 16 bytes hex of HMAC-SHA256(key, "S\n" + payload)
function signS(keyHex, payload) {
  const mac = crypto.createHmac('sha256', Buffer.from(keyHex, 'hex')).update('S\n').update(payload).digest('hex').slice(0, 32);
  return payload + ' |E ' + mac;
}
const BOOT_NONCE = '00000000';
const FRESH_SLACK_UNITS = 15;     // 15 x 20 ms = 300 ms behind real time at most (6.3)
function loadConfig(argv) {
  const cfg = Object.assign({}, DEFAULTS, { STEER_DC: 0 });
  const f = path.join(__dirname, '..', 'hardware', 'esp32-rc', 'config.h');
  let from = 'built-in defaults';
  try {
    for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
      const m = /^\s*#define\s+([A-Z0-9_]+)\s+(-?[0-9.]+)f?\b/.exec(line);
      if (m && m[1] in cfg) cfg[m[1]] = parseFloat(m[2]);
      if (/^\s*#define\s+STEER_DC\b/.test(line)) cfg.STEER_DC = 1;
      const k = /^\s*#define\s+TETHER_ESP32_KEY\s+"([^"]*)"/.exec(line);
      if (k) cfg._key = k[1];
    }
    from = 'hardware/esp32-rc/config.h';
  } catch (e) { /* defaults */ }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--set' && argv[i + 1]) { const [k, v] = argv[i + 1].split('='); cfg[k] = parseFloat(v); i++; }
    if (argv[i] === '--steer-dc') cfg.STEER_DC = 1;
    if (argv[i] === '--key' && argv[i + 1]) {
      const v = argv[i + 1];
      try { cfg._key = HEX64.test(v) ? v : fs.readFileSync(v, 'utf8').trim().split(/\s+/)[0]; } catch (e) { cfg._key = ''; }
      i++;
    }
  }
  cfg._from = from;
  return cfg;
}

const clampf = (v, a, b) => (v < a ? a : v > b ? b : v);

// ---------------------------------------------------------------- the car (port of esp32-rc.ino)
class EspCar {
  constructor(cfg, keyHex) {
    this.c = cfg;
    // no valid key: every V is rejected and the car stays in failsafe (the firmware does the same)
    this.key = HEX64.test(keyHex || '') ? keyHex : null;
    this.boot();
  }
  // power-up: all state cleared. The nonce is drawn after Wi-Fi is up from the RNG mixed with the microsecond counter (6.3).
  boot() {
    const cfg = this.c;
    for (;;) {
      const r = crypto.randomBytes(4).readUInt32BE(0) ^ Math.imul(Number(process.hrtime.bigint() / 1000n & 0xffffffffn), 2654435761);
      this.nonce = (r >>> 0).toString(16).padStart(8, '0');
      if (this.nonce !== BOOT_NONCE) break;
    }
    this.authRej = 0; this.staleCount = 0; this.addrOk = false; this.lastBootSeq = 0;
    this.cmdV = 0; this.cmdSteer = 0; this.cmdHazard = false; this.cmdMrm = false;
    this.lastSeq = 0; this.haveSeq = false; this.lastRxMs = 0; this.everRx = false; this.failsafe = true;
    this.duty = 0; this.brakeOn = true; this.servoDeg = cfg.SERVO_CENTER_DEG; this.steerDc = 0; this.hazardLed = false;
    this.pktCount = 0; this.dropCount = 0; this.badCount = 0; this.maxGapMs = 0;
    this.failsafeSince = null; this.failsafeEvents = [];
  }
  // authenticate(): the datagram is "<payload> |E <nonce> <mac>". The nonce must be the CURRENT one or the bootstrap nonce
  // 00000000, and the MAC must verify. Returns { payload, boot } or null.
  authenticate(str) {
    const i = str.lastIndexOf(' |E ');
    if (i < 0 || !this.key) return null;
    const m = /^([0-9a-f]{8}) ([0-9a-f]{32})\s*$/.exec(str.slice(i + 4));
    if (!m || (m[1] !== this.nonce && m[1] !== BOOT_NONCE)) return null;
    const payload = str.slice(0, i);
    const want = Buffer.from(signV(this.key, m[1], payload).slice(-32), 'hex');
    if (!crypto.timingSafeEqual(want, Buffer.from(m[2], 'hex'))) return null;
    return { payload, boot: m[1] !== this.nonce };
  }
  // parseV(): accepted as a command only with the CURRENT nonce, a valid MAC, seq > last accepted seq (strict: no sequence
  // reset after a failsafe) AND fresh (6.3): seq >= last_seq + (now - last_ms)/20 - 15, so a packet held back by a jam is
  // dropped. Sets this.addrOk when the packet may update the reply address (MAC valid + new seq, current or bootstrap nonce).
  // Returns true if authentic and well-formed (applied or dropped as stale), false otherwise.
  parseV(str, now) {
    const c = this.c;
    this.addrOk = false;
    const a = this.authenticate(str);
    if (!a) { this.authRej++; return false; }
    const p = a.payload.trim().split(/\s+/);
    if (p[0] !== 'V' || p.length < 5) return false;
    if (!/^\d{1,19}$/.test(p[1])) return false;
    const seq = Number(p[1]);                      // 64-bit in C; Number is exact up to 2^53 (wall_ms/20 is ~1e11)
    if (!Number.isSafeInteger(seq)) return false;
    const v = parseFloat(p[2]), st = parseFloat(p[3]), hz = parseInt(p[4], 10) || 0;
    if (!isFinite(v) || !isFinite(st)) return false;
    const mrm = (p[5] || '').startsWith('MRM');
    if (a.boot) {                                  // bootstrap nonce: never executed, only teaches the vehicle our nonce
      this.authRej++;
      if (seq > this.lastBootSeq) { this.lastBootSeq = seq; this.addrOk = true; }
      return false;
    }
    if (this.haveSeq) {
      if (seq <= this.lastSeq) { this.dropCount++; return true; }
      const need = this.lastSeq + Math.floor((now - this.lastRxMs) / 20) - FRESH_SLACK_UNITS;
      if (seq < need) { this.dropCount++; this.staleCount++; return true; }
    }
    this.haveSeq = true; this.lastSeq = seq; this.addrOk = true;
    this.cmdV = clampf(v, 0, c.V_MAX_CLAMP);
    this.cmdSteer = clampf(st, -c.STEER_MAX_RAD, c.STEER_MAX_RAD);
    this.cmdHazard = hz !== 0; this.cmdMrm = mrm;
    if (this.everRx && now - this.lastRxMs > this.maxGapMs) this.maxGapMs = now - this.lastRxMs;
    this.lastRxMs = now; this.everRx = true; this.pktCount++;
    return true;
  }
  // control(): called every loop iteration (~1 ms on the ESP32), dt in seconds
  control(now, dt) {
    const c = this.c;
    const wasFs = this.failsafe;
    this.failsafe = !this.everRx || (now - this.lastRxMs) > c.FAILSAFE_MS;
    if (this.failsafe && !wasFs) { this.failsafeSince = now; this.failsafeEvents.push({ at: now, sinceRx: now - this.lastRxMs }); }
    if (!this.failsafe) this.failsafeSince = null;

    const v = this.failsafe ? 0 : this.cmdV;
    if (this.failsafe) this.brakeOn = true;
    else if (!this.brakeOn && (v < c.V_BRAKE_ON || (this.cmdMrm && v < c.MRM_BRAKE_V))) this.brakeOn = true;
    else if (this.brakeOn && v > c.V_BRAKE_OFF && !(this.cmdMrm && v < c.MRM_BRAKE_V)) this.brakeOn = false;

    let target = 0;
    if (!this.brakeOn) target = clampf(c.DUTY_START + (v / c.V_FULL_MPS) * (1 - c.DUTY_START), 0, c.MAX_DUTY);
    if (this.brakeOn) this.duty = 0;
    else if (target > this.duty) this.duty = Math.min(target, this.duty + c.SLEW_UP_PER_S * dt);
    else this.duty = Math.max(target, this.duty - c.SLEW_DOWN_PER_S * dt);

    const st = this.failsafe ? 0 : this.cmdSteer;
    if (c.STEER_DC) {
      this.steerDc = st > c.STEER_DC_THRESH ? 1 : st < -c.STEER_DC_THRESH ? -1 : 0;
      this.servoDeg = c.SERVO_CENTER_DEG;
    } else {
      const off = st * c.SERVO_GAIN_DEG_PER_RAD * (c.SERVO_INVERT ? -1 : 1);
      this.servoDeg = c.SERVO_CENTER_DEG + clampf(off, -c.SERVO_MAX_DEG, c.SERVO_MAX_DEG);
    }
    const hz = this.failsafe || this.cmdHazard;
    this.hazardLed = hz && (Math.floor(now / 250) % 2 === 0);
  }
  servoUs() { const c = this.c; return Math.round(c.SERVO_US_MIN + (c.SERVO_US_MAX - c.SERVO_US_MIN) * (this.servoDeg / 180)); }
  // signed status (6.3); rssi/battery are not simulated (fixed placeholders). null when there is no key (cannot sign).
  statusPacket() { return this.key ? signS(this.key, `S ${this.lastSeq} -55 0 ${this.nonce}`) : null; }
}

// ---------------------------------------------------------------- UDP server wrapper
function startSim(cfg, opts) {
  opts = opts || {};
  const car = new EspCar(cfg, opts.key != null ? opts.key : cfg._key);
  const sock = dgram.createSocket('udp4');
  const t0 = process.hrtime.bigint();
  const nowMs = () => Number((process.hrtime.bigint() - t0) / 1000n) / 1000;   // float ms
  let sender = null, lastLoop = nowMs(), lastStatus = 0, winStart = nowMs(), winCnt = 0, rate = 0;
  let csv = null;
  if (opts.csv) { csv = fs.createWriteStream(opts.csv); csv.write('t_ms,seq,cmd_v,cmd_steer,duty,brake,servo_deg,hazard_led,failsafe,pkts,drops\n'); }

  sock.on('message', (msg, rinfo) => {
    const n0 = car.pktCount;
    if (!car.parseV(msg.toString('latin1'), Math.floor(nowMs()))) car.badCount++;
    if (car.addrOk) sender = rinfo;       // 6.3: only authentic, new packets move the reply address
    winCnt += car.pktCount - n0;
  });
  sock.on('error', e => { console.error('socket error', e.message); process.exit(1); });

  let lastCsv = 0, lastLive = 0;
  const tick = setInterval(() => {
    const now = nowMs(), dt = Math.min(0.1, (now - lastLoop) / 1000); lastLoop = now;
    car.control(Math.floor(now), dt);
    const sp = sender && car.statusPacket();
    if (sp && now - lastStatus >= 1000 / cfg.STATUS_HZ) { lastStatus = now; sock.send(sp, sender.port, sender.address, () => { }); }
    if (now - winStart >= 1000) { rate = winCnt * 1000 / (now - winStart); winCnt = 0; winStart = now; }
    if (csv && now - lastCsv >= 50) {
      lastCsv = now;
      csv.write([now.toFixed(1), car.lastSeq, car.cmdV.toFixed(2), car.cmdSteer.toFixed(3), car.duty.toFixed(3), car.brakeOn ? 1 : 0, car.servoDeg.toFixed(1), car.hazardLed ? 1 : 0, car.failsafe ? 1 : 0, car.pktCount, car.dropCount].join(',') + '\n');
    }
    if (opts.live && now - lastLive >= 200) { lastLive = now; live(car, cfg, rate); }
  }, 2);

  return new Promise(res => sock.bind(opts.port == null ? cfg.UDP_PORT : opts.port, () => {
    res({ car, sock, getSender: () => sender, port: sock.address().port, now: nowMs, stop: () => { clearInterval(tick); sock.close(); if (csv) csv.end(); } });
  }));
}

function live(car, cfg, rate) {
  const bar = '#'.repeat(Math.round(car.duty / Math.max(cfg.MAX_DUTY, 0.01) * 10)).padEnd(10, '.');
  const steer = cfg.STEER_DC ? (car.steerDc > 0 ? 'L' : car.steerDc < 0 ? 'R' : 'C') : car.servoDeg.toFixed(0).padStart(3) + 'deg';
  const line = `rx ${String(car.pktCount).padStart(6)} ${rate.toFixed(0).padStart(3)}Hz drop ${car.dropCount} gap<=${car.maxGapMs}ms | v ${car.cmdV.toFixed(1).padStart(5)} st ${car.cmdSteer.toFixed(2).padStart(5)} | duty ${(car.duty * 100).toFixed(0).padStart(3)}% [${bar}] ${car.brakeOn ? 'BRAKE' : 'drive'} steer ${steer} hazard ${car.hazardLed ? '*' : '-'} | ${car.failsafe ? '\x1b[31mFAILSAFE\x1b[0m' : '\x1b[32mlinked  \x1b[0m'}`;
  process.stdout.write('\r' + line + '   ');
}

// ---------------------------------------------------------------- selftest
async function selftest(cfg) {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const sim = await startSim(cfg, { port: 0, live: false, key: TEST_KEY });
  const car = sim.car;
  const cli = dgram.createSocket('udp4');
  const replies = [];
  let nonce = '00000000';   // bootstrap (5.2): the vehicle learns the real nonce from the S packets
  const S_RE = /^(S \d+ -?\d+ \d+ ([0-9a-f]{8})) \|E ([0-9a-f]{32})$/;
  let sBad = 0;
  cli.on('message', m => {
    const t = m.toString(); replies.push(t);
    const q = S_RE.exec(t);
    if (!q || signS(TEST_KEY, q[1]) !== t) { sBad++; return; }   // the vehicle takes the nonce only from a correctly signed S (6.3)
    nonce = q[2];
  });
  const vpkt = (n, body) => signV(TEST_KEY, n, body);
  await new Promise(r => cli.bind(0, '127.0.0.1', r));
  // the vehicle's seq is its wall clock in 20 ms units (6.3); the base is above 2^32 to exercise 64-bit seq
  let seqOff = 111111111000 - Math.floor(sim.now() / 20), lastSent = 0;
  const nextSeq = () => { let q = seqOff + Math.floor(sim.now() / 20); if (q <= lastSent) q = lastSent + 1; return (lastSent = q); };
  const setSeq = x => { seqOff = x - Math.floor(sim.now() / 20); lastSent = x - 1; };
  let run = true, st = { v: 0, steer: 0, hz: 0, src: 'OPERATOR' }, lastSendAt = 0;
  const sender = setInterval(() => {
    if (!run) return;
    cli.send(vpkt(nonce, `V ${nextSeq()} ${st.v} ${st.steer} ${st.hz} ${st.src}`), sim.port, '127.0.0.1');
    lastSendAt = sim.now();
  }, 20);
  const results = [];
  const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
  const near = (a, b, tol) => Math.abs(a - b) <= tol;

  console.log(`esp32-sim selftest (constants from ${cfg._from}): V_FULL=${cfg.V_FULL_MPS} MAX_DUTY=${cfg.MAX_DUTY} FAILSAFE=${cfg.FAILSAFE_MS} ms${cfg.STEER_DC ? ' STEER_DC' : ''}`);
  check('starts in failsafe (no packet yet)', car.failsafe && car.brakeOn && car.duty === 0);
  await sleep(150);
  check('bootstrap packets with nonce 00000000 rejected, car answers S with its nonce, sender learns it', car.authRej > 0 && /^[0-9a-f]{8}$/.test(nonce) && nonce !== '00000000' && nonce === car.nonce, `nonce ${nonce}, authRej ${car.authRej}`);
  check('64-bit seq accepted (seq > 2^32)', !car.failsafe && car.lastSeq > 4294967296 && car.pktCount > 0, `lastSeq ${car.lastSeq}`);

  // 1. mapping
  st = { v: 6.0, steer: 0.30, hz: 0, src: 'OPERATOR' };
  await sleep(900);
  const expDuty = Math.min(cfg.MAX_DUTY, cfg.DUTY_START + 6.0 / cfg.V_FULL_MPS * (1 - cfg.DUTY_START));
  check('failsafe clears on valid stream', !car.failsafe);
  check('duty = v / V_FULL_MPS', near(car.duty, expDuty, 0.005), `duty ${car.duty.toFixed(3)} exp ${expDuty.toFixed(3)}`);
  if (cfg.STEER_DC) check('steer DC left for +0.30 rad', car.steerDc === 1);
  else {
    const expDeg = cfg.SERVO_CENTER_DEG + Math.min(cfg.SERVO_MAX_DEG, 0.30 * cfg.SERVO_GAIN_DEG_PER_RAD) * (cfg.SERVO_INVERT ? -1 : 1);
    check('servo angle = centre + steer * gain', near(car.servoDeg, expDeg, 0.05), `servo ${car.servoDeg.toFixed(2)} exp ${expDeg.toFixed(2)}`);
  }
  check('brake released while driving', !car.brakeOn);
  // 2. cap
  st = { v: 22.2, steer: -0.55, hz: 0, src: 'OPERATOR' };
  await sleep(1200);
  check('duty capped at MAX_DUTY', near(car.duty, cfg.MAX_DUTY, 0.001), `duty ${car.duty.toFixed(3)}`);
  // 3. slew
  st = { v: 22.2, steer: 0, hz: 0, src: 'OPERATOR' };
  // 4. stale seq dropped
  const drop0 = car.dropCount;
  cli.send(vpkt(nonce, 'V 5 0 0 0 OPERATOR'), sim.port, '127.0.0.1');   // seq 5 (far below last)
  await sleep(60);
  check('stale/reordered seq dropped (valid MAC, old seq)', car.dropCount > drop0 && car.cmdV > 20, `drops ${car.dropCount - drop0}, cmdV ${car.cmdV}`);
  // 5. garbage ignored
  const bad0 = car.badCount;
  cli.send('hello', sim.port, '127.0.0.1'); cli.send('V x y', sim.port, '127.0.0.1'); cli.send(vpkt(nonce, 'V 99999 nan 0 0 OPERATOR'), sim.port, '127.0.0.1');
  await sleep(40);
  check('malformed packets counted and ignored', car.badCount - bad0 === 3 && !car.failsafe, `bad +${car.badCount - bad0}`);
  // 6. S replies
  check('S replies at ~10 Hz', replies.length >= 15 && S_RE.test(replies[replies.length - 1]), `${replies.length} replies, last "${replies[replies.length - 1]}"`);
  check('every S carries a correct signature (HMAC over "S\\n" + payload, 16 bytes hex); none bad', sBad === 0 && replies.length > 0 && replies.every(t => signS(TEST_KEY, t.slice(0, t.lastIndexOf(' |E '))) === t), `${replies.length} replies, ${sBad} bad`);
  {
    const q = S_RE.exec(replies[replies.length - 1]);
    const tampered = q[1].replace(/^S (\d+)/, (m0, d) => 'S ' + (BigInt(d) + 1n)) + ' |E ' + q[3];
    check('a tampered S fails verification (signature covers seq_echo and nonce)', signS(TEST_KEY, tampered.slice(0, tampered.lastIndexOf(' |E '))) !== tampered);
  }
  // 6b. authentication (5.2): bad MAC, wrong nonce, replayed seq
  {
    const hi = lastSent + 5000;
    const good = vpkt(nonce, `V ${hi} 0.0 0 0 OPERATOR`);       // would command v=0: visible if accepted
    const rj0 = car.authRej, v0 = car.cmdV;
    cli.send(good.slice(0, -1) + (good.endsWith('0') ? '1' : '0'), sim.port, '127.0.0.1');   // one altered MAC nibble
    await sleep(40);
    check('bad MAC rejected', car.authRej === rj0 + 1 && car.cmdV === v0 && car.lastSeq < hi, `authRej +${car.authRej - rj0}`);
    const other = nonce === 'deadbeef' ? 'cafef00d' : 'deadbeef';
    cli.send(vpkt(other, `V ${hi + 1} 0.0 0 0 OPERATOR`), sim.port, '127.0.0.1');            // valid MAC for another nonce
    cli.send(vpkt(nonce, `V ${hi + 2} 0.0 0 0 OPERATOR`).replace(/ \|E [0-9a-f]{8} /, ' |E ' + other + ' '), sim.port, '127.0.0.1'); // nonce field swapped
    await sleep(40);
    check('wrong nonce rejected (other nonce / swapped nonce field)', car.authRej === rj0 + 3 && car.cmdV === v0 && car.lastSeq < hi, `authRej +${car.authRej - rj0 - 1}`);
    // seq replay: a valid packet is accepted once, replaying it is dropped
    const cap = vpkt(nonce, `V ${hi + 10} 22.2 0 0 OPERATOR`);
    setSeq(hi + 20);                                              // the sender stream continues above the captured seq
    cli.send(cap, sim.port, '127.0.0.1');
    await sleep(30);
    check('valid fresh packet accepted', car.lastSeq >= hi + 10, `lastSeq ${car.lastSeq}`);
    const d0 = car.dropCount;
    cli.send(cap, sim.port, '127.0.0.1'); cli.send(cap, sim.port, '127.0.0.1');
    await sleep(30);
    check('replayed seq rejected', car.dropCount === d0 + 2, `drops +${car.dropCount - d0}`);
  }
  // 7. hazard blink at 2 Hz
  st = { v: 5, steer: 0, hz: 1, src: 'OPERATOR' };
  await sleep(100);
  let flips = 0, prev = car.hazardLed; const hs = sim.now();
  while (sim.now() - hs < 1000) { await sleep(5); if (car.hazardLed !== prev) { flips++; prev = car.hazardLed; } }
  check('hazard LED blinks at 2 Hz', flips >= 3 && flips <= 5, `${flips} edges in 1 s (expect 4)`);
  // 8. MRM small v -> brake
  st = { v: 0.8, steer: 0, hz: 1, src: 'MRM' };
  await sleep(120);
  check('src=MRM and v small: active brake', car.brakeOn && car.duty === 0);
  st = { v: 0.0, steer: 0, hz: 0, src: 'OPERATOR' };
  await sleep(120);
  check('v ~ 0: active brake', car.brakeOn);
  st = { v: 8, steer: 0.1, hz: 0, src: 'OPERATOR' };
  await sleep(300);
  check('release brake when v rises (hysteresis)', !car.brakeOn && car.duty > 0);

  // 9. failsafe: 400 ms gap
  car.failsafeEvents.length = 0;
  run = false;
  await sleep(400);
  const ev = car.failsafeEvents[0];
  check('failsafe triggered during 400 ms gap', !!ev);
  if (ev) {
    check('failsafe latency 250 +/- 20 ms', Math.abs(ev.sinceRx - cfg.FAILSAFE_MS) <= 20, `${ev.sinceRx.toFixed(1)} ms after last packet`);
  }
  check('failsafe: duty 0, brake on, steering centred, hazards on',
    car.duty === 0 && car.brakeOn && (cfg.STEER_DC ? car.steerDc === 0 : car.servoDeg === cfg.SERVO_CENTER_DEG) && (car.hazardLed || Math.floor(sim.now() / 250) % 2 === 1));
  // 10. recovery after the gap: the sender keeps its monotonic seq (no reset window: that would reopen replay)
  st = { v: 8, steer: 0.1, hz: 0, src: 'OPERATOR' }; run = true;
  await sleep(70);
  const slewMax = cfg.SLEW_UP_PER_S * 0.07 + 0.03;
  check('slew limits acceleration after recovery', car.duty > 0 && car.duty <= slewMax && car.duty < cfg.MAX_DUTY, `duty ${car.duty.toFixed(3)} <= ${slewMax.toFixed(3)} 70 ms after the gap`);
  await sleep(250);
  check('recovers after the gap (same nonce, continuing seq)', !car.failsafe && !car.brakeOn && car.duty > 0, `duty ${car.duty.toFixed(3)}`);
  // 11. ESP32 reboot: new nonce, state cleared; packets for the old nonce (even a captured valid one) are rejected
  {
    const oldNonce = nonce, big = lastSent + 100000, oldPkt = vpkt(oldNonce, `V ${big} 10 0 0 OPERATOR`);
    st = { v: 8, steer: 0.1, hz: 0, src: 'OPERATOR' };
    run = false;                    // hold the live stream: this check is about the old-nonce packet alone
    car.boot();
    const rj0 = car.authRej;
    check('reboot: new nonce, back in failsafe', car.nonce !== oldNonce && car.failsafe && car.lastSeq === 0);
    cli.send(oldPkt, sim.port, '127.0.0.1');
    await sleep(15);
    check('old-nonce packets rejected after reboot', car.authRej > rj0 && car.failsafe && car.cmdV === 0, `authRej +${car.authRej - rj0}`);
    run = true;
    await sleep(300);               // the S packets teach the sender the new nonce
    check('sender learns the new nonce from S and recovers', nonce === car.nonce && !car.failsafe && car.cmdV > 7, `nonce ${nonce}`);
    const c0 = car.cmdV, r1 = car.authRej; cli.send(oldPkt, sim.port, '127.0.0.1'); await sleep(30);
    check('captured pre-reboot packet stays useless', car.cmdV === c0 && car.authRej === r1 + 1 && car.lastSeq < big);
  }
  clearInterval(sender);

  // 12. reply address (6.3): unauthenticated or invalid packets cannot steal it
  {
    const thief = dgram.createSocket('udp4'), got = [];
    await new Promise(r => thief.bind(0, '127.0.0.1', r));
    thief.on('message', m => got.push(m.toString()));
    const owner = sim.getSender(), thiefPort = thief.address().port;
    const attempts = [
      'V 999999999999 5 0 0 OPERATOR',                                              // no trailer
      (x => x.slice(0, -1) + (x.endsWith('0') ? '1' : '0'))(vpkt(nonce, `V ${lastSent + 9999} 5 0 0 OPERATOR`)),   // bad MAC (last nibble altered)
      vpkt(nonce, `V ${lastSent + 9999} 5 0 0 OPERATOR`).replace(/ \|E [0-9a-f]{8} /, ' |E deadbeef '),
      signV('ff'.repeat(32), nonce, `V ${lastSent + 9999} 5 0 0 OPERATOR`),          // MAC under another key
      'S 1 2 3 00000000 |E ' + '0'.repeat(32),
    ];
    const tweak = vpkt(nonce, `V ${lastSent + 9998} 5 0 0 OPERATOR`); attempts.push(tweak.slice(0, -1) + (tweak.endsWith('1') ? '2' : '1'));
    for (const a of attempts) thief.send(a, sim.port, '127.0.0.1');
    await sleep(350);   // > 3 status periods
    check('unauthenticated packets cannot steal the reply address', got.length === 0 && sim.getSender() && sim.getSender().port === owner.port && sim.getSender().port !== thiefPort, `thief got ${got.length} S, owner port ${owner.port}`);
    // an authentic packet from a new address (vehicle moved) does move it
    thief.send(vpkt(nonce, `V ${nextSeq() + 3} 5 0 0 OPERATOR`), sim.port, '127.0.0.1');
    await sleep(350);
    check('an authentic new packet from another address does move the reply address', got.length > 0 && sim.getSender().port === thiefPort, `${got.length} S at the new address`);
    thief.close();
  }
  // 13. freshness (6.3): deterministic clock, no sockets. A packet held back past a jam is dropped.
  {
    const mk = () => new EspCar(cfg, TEST_KEY);
    const pk = (c, q, v) => signV(TEST_KEY, c.nonce, `V ${q} ${v} 0 0 OPERATOR`);
    const base = 111111111000;
    // 13a. the audit's M2 repro: valid V 111..160 held back, link jammed for 2 s, then delivered
    {
      const c = mk(); let t = 1000;
      for (let q = 100; q <= 110; q++, t += 20) c.parseV(pk(c, base + q, 3), t);
      const lastQ = c.lastSeq;
      check('M2 setup: stream running, car linked', c.pktCount === 11 && (c.control(t, 0.02), !c.failsafe), `lastSeq ${lastQ - base}`);
      const held = []; for (let q = 111; q <= 160; q++) held.push(pk(c, base + q, 20));   // captured, not delivered
      t += 2000;                                                                           // jam
      c.control(t, 0.02);
      check('M2: jam 2 s -> failsafe', c.failsafe);
      let acc = 0; for (const h of held) { t += 1; c.parseV(h, t); }
      acc = c.pktCount - 11;
      c.control(t, 0.02);
      check('M2: delayed replay of V 111..160 after a 2 s jam is rejected, car stays in failsafe', acc === 0 && c.failsafe && c.cmdV === 3 && c.lastSeq === lastQ && c.staleCount === 50 && c.brakeOn && c.duty === 0, `accepted ${acc}, stale ${c.staleCount}, failsafe ${c.failsafe}`);
      // the real vehicle resumes with its wall clock seq (2000 ms = 100 units ahead): accepted
      c.parseV(pk(c, lastQ + 101 + 50, 5), t + 20); c.control(t + 20, 0.02);
      check('M2: the live stream (wall-clock seq) recovers the car', !c.failsafe && c.pktCount === 12);
    }
    // 13b. delayed by 500 ms (no jam, one packet held): dropped; 250 ms (< slack) delayed: accepted
    {
      const c = mk(); let t = 1000, q = base;
      for (let i = 0; i < 10; i++, t += 20) c.parseV(pk(c, ++q, 3), t);
      const l = c.lastSeq;
      c.parseV(pk(c, l + 1, 9), t + 500);        // sent right after l, delivered 500 ms late
      check('freshness: a packet 500 ms late is dropped', c.lastSeq === l && c.staleCount === 1);
      c.parseV(pk(c, l + 1, 9), t + 250);        // 250 ms late: within the 300 ms slack
      check('freshness: a packet 250 ms late is still accepted', c.lastSeq === l + 1 && c.cmdV === 9);
    }
    // 13c. normal traffic with up to 100 ms jitter (and the reordering it causes): never stale-rejected, never in failsafe
    {
      const c = mk(); let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
      const ev = []; for (let i = 0; i < 1500; i++) ev.push({ sent: 1000 + i * 20, q: base + i, at: 1000 + i * 20 + rnd() * 100 });
      ev.sort((a, b) => a.at - b.at);
      let fs0 = 0, tc = 0;
      for (const e of ev) {
        for (; tc < e.at; tc += 2) { c.control(tc, 0.002); if (tc > 1200 && c.failsafe) fs0++; }
        c.parseV(pk(c, e.q, 3), Math.floor(e.at));
      }
      check('freshness OK for normal traffic with 100 ms jitter (no stale drops, no failsafe)', c.staleCount === 0 && fs0 === 0 && c.pktCount > 600, `accepted ${c.pktCount}/1500 (rest reordered), stale ${c.staleCount}, failsafe ticks ${fs0}`);
    }
    // 13d. 64-bit seq with the same rule (still exact in a Number)
    {
      const c = mk(); const big = 1.7e11;
      c.parseV(pk(c, big, 3), 100); c.parseV(pk(c, big + 1, 4), 120);
      check('64-bit seq (1.7e11) accepted and ordered', c.lastSeq === big + 1 && c.cmdV === 4 && !/^\d{1,9}$/.test(String(c.lastSeq)));
    }
    // 13e. the failsafe stays unconditional: valid fresh packets stop => 250 ms
    {
      const c = mk(); c.parseV(pk(c, base, 3), 1000); c.control(1100, 0.1); const a = c.failsafe; c.control(1260, 0.1);
      check('failsafe 250 ms unconditional', !a && c.failsafe);
    }
  }
  cli.close(); sim.stop();
  const ok = results.every(Boolean);
  console.log(ok ? `\nSELFTEST PASSED (${results.length} checks)` : `\nSELFTEST FAILED (${results.filter(x => !x).length} of ${results.length})`);
  return ok;
}

// ---------------------------------------------------------------- main
(async () => {
  if (require.main !== module) { module.exports = { EspCar, loadConfig, startSim, signV, signS }; return; }
  const argv = process.argv.slice(2);
  const arg = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('usage: node tools/esp32-sim.js [--key <file|64hex>] [--port 4210] [--csv file] [--selftest] [--steer-dc] [--set NAME=value] [--quiet]'); return;
  }
  const cfg = loadConfig(argv);
  if (argv.includes('--selftest')) { process.exit((await selftest(cfg)) ? 0 : 1); }
  if (!HEX64.test(cfg._key || '')) console.log('WARNING: no valid 64-hex key (config.h TETHER_ESP32_KEY or --key): every V packet will be rejected, the car stays in failsafe');
  const sim = await startSim(cfg, { port: +arg('port', cfg.UDP_PORT), csv: arg('csv', null), live: !argv.includes('--quiet') });
  console.log(`esp32-sim listening on UDP ${sim.port}  (constants from ${cfg._from}; V_FULL=${cfg.V_FULL_MPS} MAX_DUTY=${cfg.MAX_DUTY} FAILSAFE=${cfg.FAILSAFE_MS} ms)`);
  console.log(`point the vehicle at it:  tether-vehicle -e <this-host-ip>:${sim.port}`);
  process.on('SIGINT', () => { console.log('\nbye'); sim.stop(); process.exit(0); });
})();
