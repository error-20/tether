#!/usr/bin/env node
'use strict';
/*
 * esp32-sim: software twin of hardware/esp32-rc/esp32-rc.ino. Same UDP contract (docs/PROTOCOL.md 1b), same constants,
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
function loadConfig(argv) {
  const cfg = Object.assign({}, DEFAULTS, { STEER_DC: 0 });
  const f = path.join(__dirname, '..', 'hardware', 'esp32-rc', 'config.h');
  let from = 'built-in defaults';
  try {
    for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
      const m = /^\s*#define\s+([A-Z0-9_]+)\s+(-?[0-9.]+)f?\b/.exec(line);
      if (m && m[1] in cfg) cfg[m[1]] = parseFloat(m[2]);
      if (/^\s*#define\s+STEER_DC\b/.test(line)) cfg.STEER_DC = 1;
    }
    from = 'hardware/esp32-rc/config.h';
  } catch (e) { /* defaults */ }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--set' && argv[i + 1]) { const [k, v] = argv[i + 1].split('='); cfg[k] = parseFloat(v); i++; }
    if (argv[i] === '--steer-dc') cfg.STEER_DC = 1;
  }
  cfg._from = from;
  return cfg;
}

const clampf = (v, a, b) => (v < a ? a : v > b ? b : v);

// ---------------------------------------------------------------- the car (port of esp32-rc.ino)
class EspCar {
  constructor(cfg) {
    this.c = cfg;
    this.cmdV = 0; this.cmdSteer = 0; this.cmdHazard = false; this.cmdMrm = false;
    this.lastSeq = 0; this.haveSeq = false; this.lastRxMs = 0; this.everRx = false; this.failsafe = true;
    this.duty = 0; this.brakeOn = true; this.servoDeg = cfg.SERVO_CENTER_DEG; this.steerDc = 0; this.hazardLed = false;
    this.pktCount = 0; this.dropCount = 0; this.badCount = 0; this.maxGapMs = 0;
    this.failsafeSince = null; this.failsafeEvents = [];
  }
  // parseV(): returns true if well-formed V packet (applied or dropped as stale)
  parseV(str, now) {
    const c = this.c;
    const p = str.trim().split(/\s+/);
    if (p[0] !== 'V' || p.length < 5) return false;
    if (!/^\d+$/.test(p[1])) return false;
    const seq = parseInt(p[1], 10) >>> 0;
    const v = parseFloat(p[2]), st = parseFloat(p[3]), hz = parseInt(p[4], 10) || 0;
    if (!isFinite(v) || !isFinite(st)) return false;
    const mrm = (p[5] || '').startsWith('MRM');
    if (this.failsafe || (this.everRx && now - this.lastRxMs > c.FAILSAFE_MS)) this.haveSeq = false;
    if (this.haveSeq && seq <= this.lastSeq && (this.lastSeq - seq) < 1000) { this.dropCount++; return true; }
    this.haveSeq = true; this.lastSeq = seq;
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
  statusPacket() { return `S ${this.lastSeq} -55 0`; }  // rssi/battery are not simulated (fixed placeholders)
}

// ---------------------------------------------------------------- UDP server wrapper
function startSim(cfg, opts) {
  opts = opts || {};
  const car = new EspCar(cfg);
  const sock = dgram.createSocket('udp4');
  const t0 = process.hrtime.bigint();
  const nowMs = () => Number((process.hrtime.bigint() - t0) / 1000n) / 1000;   // float ms
  let sender = null, lastLoop = nowMs(), lastStatus = 0, winStart = nowMs(), winCnt = 0, rate = 0;
  let csv = null;
  if (opts.csv) { csv = fs.createWriteStream(opts.csv); csv.write('t_ms,seq,cmd_v,cmd_steer,duty,brake,servo_deg,hazard_led,failsafe,pkts,drops\n'); }

  sock.on('message', (msg, rinfo) => {
    sender = rinfo;
    const n0 = car.pktCount;
    if (!car.parseV(msg.toString('latin1'), Math.floor(nowMs()))) car.badCount++;
    winCnt += car.pktCount - n0;
  });
  sock.on('error', e => { console.error('socket error', e.message); process.exit(1); });

  let lastCsv = 0, lastLive = 0;
  const tick = setInterval(() => {
    const now = nowMs(), dt = Math.min(0.1, (now - lastLoop) / 1000); lastLoop = now;
    car.control(Math.floor(now), dt);
    if (sender && now - lastStatus >= 1000 / cfg.STATUS_HZ) { lastStatus = now; sock.send(car.statusPacket(), sender.port, sender.address, () => { }); }
    if (now - winStart >= 1000) { rate = winCnt * 1000 / (now - winStart); winCnt = 0; winStart = now; }
    if (csv && now - lastCsv >= 50) {
      lastCsv = now;
      csv.write([now.toFixed(1), car.lastSeq, car.cmdV.toFixed(2), car.cmdSteer.toFixed(3), car.duty.toFixed(3), car.brakeOn ? 1 : 0, car.servoDeg.toFixed(1), car.hazardLed ? 1 : 0, car.failsafe ? 1 : 0, car.pktCount, car.dropCount].join(',') + '\n');
    }
    if (opts.live && now - lastLive >= 200) { lastLive = now; live(car, cfg, rate); }
  }, 2);

  return new Promise(res => sock.bind(opts.port == null ? cfg.UDP_PORT : opts.port, () => {
    res({ car, sock, port: sock.address().port, now: nowMs, stop: () => { clearInterval(tick); sock.close(); if (csv) csv.end(); } });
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
  const sim = await startSim(cfg, { port: 0, live: false });
  const car = sim.car;
  const cli = dgram.createSocket('udp4');
  const replies = [];
  cli.on('message', m => replies.push(m.toString()));
  await new Promise(r => cli.bind(0, '127.0.0.1', r));
  let seq = 100, run = true, st = { v: 0, steer: 0, hz: 0, src: 'OPERATOR' }, lastSendAt = 0;
  const sender = setInterval(() => {
    if (!run) return;
    cli.send(`V ${seq++} ${st.v} ${st.steer} ${st.hz} ${st.src}`, sim.port, '127.0.0.1');
    lastSendAt = sim.now();
  }, 20);
  const results = [];
  const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  (' + detail + ')' : ''}`); };
  const near = (a, b, tol) => Math.abs(a - b) <= tol;

  console.log(`esp32-sim selftest (constants from ${cfg._from}): V_FULL=${cfg.V_FULL_MPS} MAX_DUTY=${cfg.MAX_DUTY} FAILSAFE=${cfg.FAILSAFE_MS} ms${cfg.STEER_DC ? ' STEER_DC' : ''}`);
  check('starts in failsafe (no packet yet)', car.failsafe && car.brakeOn && car.duty === 0);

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
  cli.send('V 5 0 0 0 OPERATOR', sim.port, '127.0.0.1');
  await sleep(60);
  check('stale/reordered seq dropped', car.dropCount > drop0 && car.cmdV > 20, `drops ${car.dropCount - drop0}, cmdV ${car.cmdV}`);
  // 5. garbage ignored
  const bad0 = car.badCount;
  cli.send('hello', sim.port, '127.0.0.1'); cli.send('V x y', sim.port, '127.0.0.1'); cli.send('V 1 nan 0 0 OPERATOR', sim.port, '127.0.0.1');
  await sleep(40);
  check('malformed packets counted and ignored', car.badCount - bad0 === 3 && !car.failsafe, `bad +${car.badCount - bad0}`);
  // 6. S replies
  check('S replies at ~10 Hz', replies.length >= 15 && /^S \d+ -?\d+ \d+$/.test(replies[replies.length - 1]), `${replies.length} replies, last "${replies[replies.length - 1]}"`);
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
  // 10. recovery with restarted sequence numbers (sender restart)
  seq = 3; st = { v: 8, steer: 0.1, hz: 0, src: 'OPERATOR' }; run = true;
  await sleep(70);
  const slewMax = cfg.SLEW_UP_PER_S * 0.07 + 0.03;
  check('slew limits acceleration after recovery', car.duty > 0 && car.duty <= slewMax && car.duty < cfg.MAX_DUTY, `duty ${car.duty.toFixed(3)} <= ${slewMax.toFixed(3)} 70 ms after restart`);
  await sleep(250);
  check('recovers after the gap (even with restarted seq)', !car.failsafe && !car.brakeOn && car.duty > 0, `duty ${car.duty.toFixed(3)}`);
  clearInterval(sender); cli.close(); sim.stop();
  const ok = results.every(Boolean);
  console.log(ok ? `\nSELFTEST PASSED (${results.length} checks)` : `\nSELFTEST FAILED (${results.filter(x => !x).length} of ${results.length})`);
  return ok;
}

// ---------------------------------------------------------------- main
(async () => {
  if (require.main !== module) { module.exports = { EspCar, loadConfig, startSim }; return; }
  const argv = process.argv.slice(2);
  const arg = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log('usage: node tools/esp32-sim.js [--port 4210] [--csv file] [--selftest] [--steer-dc] [--set NAME=value] [--quiet]'); return;
  }
  const cfg = loadConfig(argv);
  if (argv.includes('--selftest')) { process.exit((await selftest(cfg)) ? 0 : 1); }
  const sim = await startSim(cfg, { port: +arg('port', cfg.UDP_PORT), csv: arg('csv', null), live: !argv.includes('--quiet') });
  console.log(`esp32-sim listening on UDP ${sim.port}  (constants from ${cfg._from}; V_FULL=${cfg.V_FULL_MPS} MAX_DUTY=${cfg.MAX_DUTY} FAILSAFE=${cfg.FAILSAFE_MS} ms)`);
  console.log(`point the vehicle at it:  tether-vehicle -e <this-host-ip>:${sim.port}`);
  process.on('SIGINT', () => { console.log('\nbye'); sim.stop(); process.exit(0); });
})();
