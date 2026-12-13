#!/bin/bash
# TETHER one-command runner (WSL / Linux).
#
#   scripts/tether.sh up        build + image + boot the QNX VM + run the station in the FOREGROUND
#   scripts/tether.sh demo      station in the background + autodrive demo (hands-free recording)
#   scripts/tether.sh test      host unit + integration tests, then the QNX end-to-end run
#   scripts/tether.sh status    processes / priorities / services on the QNX target
#   scripts/tether.sh verify    tether-verify on the target's hash-chained event log
#   scripts/tether.sh report    fetch the event log and build report.html (tools/trip-report.js)
#   scripts/tether.sh down      stop the VM and the station started by this script
#   scripts/tether.sh preflight recording readiness check (host, PKI, QNX, station, TLS, devices)
#   scripts/tether.sh tunnel    free Cloudflare quick tunnel to the running station for a phone on mobile data (shadow mode)
#
# Environment: HTTP_PORT (8090), HTTPS_PORT (8443), SSH_PORT (2240), VM (~/tether-vm), QNX_SDP (~/qnx800).
# Only the VM from $VM/qemu.pid is ever stopped; other QEMU VMs are never touched.
# SPDX-License-Identifier: Apache-2.0
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
QNX="$ROOT/qnx"
VM="${VM:-$HOME/tether-vm}"
QNX_SDP="${QNX_SDP:-$HOME/qnx800}"
HTTP_PORT="${HTTP_PORT:-8090}"
HTTPS_PORT="${HTTPS_PORT:-8443}"
export SSH_PORT="${SSH_PORT:-2240}"
PIDFILE="${TMPDIR:-/tmp}/tether-station.pid"
STATION_LOG="${TMPDIR:-/tmp}/tether-station.log"
SSH="$QNX/target/qnx-ssh.sh"

say()  { printf '\033[1;36m[tether]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[tether] %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[1;31m[tether] %s\033[0m\n' "$*" >&2; exit 1; }

load_sdp() {
  [ -n "${QNX_TARGET:-}" ] && return 0
  [ -f "$QNX_SDP/qnxsdp-env.sh" ] || die "QNX SDP not found at $QNX_SDP (set QNX_SDP)"
  # shellcheck disable=SC1091
  source "$QNX_SDP/qnxsdp-env.sh" > /dev/null
}

vm_running() { [ -f "$VM/qemu.pid" ] && kill -0 "$(cat "$VM/qemu.pid")" 2>/dev/null; }
target_ready() { "$SSH" 'test -e /dev/name/local/tether/envelope' >/dev/null 2>&1; }
station_up() { curl -s -m 2 -o /dev/null "http://localhost:$HTTP_PORT/"; }

# Station and vehicle authenticate each other with TLS 1.3 certificates (docs/PROTOCOL.md 5.1): <repo>/pki, created once
# by scripts/gen-pki.sh (never overwritten) and copied into the image by build-image.sh.
ensure_pki() {
  if [ ! -d "$ROOT/pki" ] || [ ! -s "$ROOT/pki/ca.crt" ]; then
    say "creating the PKI (scripts/gen-pki.sh)"
    sh "$ROOT/scripts/gen-pki.sh" "$ROOT/pki" || die "could not create $ROOT/pki"
  fi
}

build() {
  ensure_pki
  load_sdp
  say "building for QNX (make qnx)"
  make -C "$QNX" qnx 2>&1 | grep -E 'error|warning' ; [ "${PIPESTATUS[0]}" -eq 0 ] || die "QNX build failed"
  local img="$VM/output/ifs.bin" disk="$VM/output/disk-qemu.vmdk" stale=0
  if [ ! -f "$img" ] || [ ! -f "$disk" ]; then stale=1
  elif [ -n "$(find "$QNX/build/qnx-x86_64" -type f -newer "$disk" -print -quit 2>/dev/null)" ] ||
       [ -n "$(find "$QNX/target" -type f \( -name '*.xml' -o -name '*.conf' -o -name '*.pol' -o -name 'tether-start.sh' \) -newer "$disk" -print -quit)" ] ||
       [ -n "$(find "$ROOT/pki" -type f -newer "$disk" -print -quit 2>/dev/null)" ] ||
       [ "$(cat "$VM/secpol.mode" 2>/dev/null)" != "${SECPOL:-no}" ]; then stale=1; fi
  if [ "$stale" = 1 ]; then
    if vm_running; then say "image is stale: stopping the VM to rebuild"; "$QNX/target/stop-qemu.sh" "$VM"; sleep 1; fi
    say "building the QNX image"
    say "secpol mode: ${SECPOL:-no} (SECPOL=secure for the 'root refused' shot)"
    "$QNX/target/build-image.sh" "$VM" 2>&1 | grep -E 'error|warning|image built|No such' ; [ "${PIPESTATUS[0]}" -eq 0 ] || die "image build failed"
    echo "${SECPOL:-no}" > "$VM/secpol.mode"
  else
    say "image is up to date"
  fi
}

boot() {
  if vm_running; then say "VM already running (pid $(cat "$VM/qemu.pid"))"
  else
    say "booting the QNX VM headless (ssh port $SSH_PORT)"
    ( cd "$QNX" && HEADLESS=1 ./target/run-qemu.sh "$VM" ) || die "could not start QEMU"
  fi
  say "waiting for the Tether services on the target ..."
  local i
  for i in $(seq 1 45); do target_ready && break; sleep 2; done
  target_ready || die "target not ready after 90 s (see $VM/console.log)"
  say "target ready: $("$SSH" 'uname -sr' 2>/dev/null)"
}

urls() {
  local ips ip
  ips="$(hostname -I 2>/dev/null)"
  echo
  say "station URLs (self-signed certificate: accept it once per device)"
  # role tokens (docs/PROTOCOL.md 7.1): every device gets the URL with ITS OWN token (station/.tokens)
  local tf="$ROOT/station/.tokens" to tc tm
  tk() { sed -n "s/.*\"$1\": *\"\([0-9a-f]*\)\".*/\1/p" "$tf" 2>/dev/null | head -1; }
  to=$(tk operator); tc=$(tk camera); tm=$(tk mission)
  if [ -z "$to" ]; then echo "    no station/.tokens yet: start the station first (scripts/tether.sh up)"; to='<operator-token>'; tc='<camera-token>'; tm='<mission-token>'; fi
  echo "    each device needs the token of its role (one role per token; station/.tokens)"
  echo "    laptop launcher          http://localhost:$HTTP_PORT/      (loopback only; lists every role's link)"
  echo "    mission (TV)             https://localhost:$HTTPS_PORT/mission.html?k=$tm"
  echo "    operator (iPad)          https://<windows-lan-ip>:9443/operator.html?k=$to   (through the proxy below)"
  echo "    camera (phone)           https://<windows-lan-ip>:9443/camera.html?k=$tc"
  echo "    phones/iPad on Wi-Fi need the Windows-side proxy:  node station/lan-proxy.js   (or scripts\\tether.ps1 up)"
  for ip in $ips; do echo "    WSL address              https://$ip:$HTTPS_PORT/ (reachable from Windows only)"; done
  echo "    hands-free demo          node tools/autodrive.js --url ws://localhost:$HTTP_PORT/ws --scenario demo"
  echo
}

start_station_bg() {
  if station_up; then say "a station already answers on :$HTTP_PORT, reusing it"; return 0; fi
  say "starting the station in the background (log $STATION_LOG)"
  : > "$STATION_LOG"
  ( cd "$ROOT" && nohup setsid node station/server.js --http-port "$HTTP_PORT" --https-port "$HTTPS_PORT" --pki "$ROOT/pki" > "$STATION_LOG" 2>&1 & echo $! > "$PIDFILE" )
  local i
  for i in $(seq 1 80); do station_up && return 0; sleep 0.5; done
  tail -5 "$STATION_LOG"; die "station did not start"
}

cmd_up() {
  build; boot
  if station_up; then
    warn "a station is already listening on :$HTTP_PORT (not started by this run); not starting a second one."
    urls; return 0
  fi
  urls
  say "running the station in the foreground (Ctrl-C stops it; the VM keeps running, 'tether.sh down' stops it)"
  cd "$ROOT" || exit 1
  echo $$ > "$PIDFILE"
  exec node station/server.js --http-port "$HTTP_PORT" --https-port "$HTTPS_PORT" --pki "$ROOT/pki"
}

cmd_demo() {
  build; boot
  start_station_bg
  urls
  local srt="$ROOT/demo.srt"
  say "running the hands-free demo (captions -> $srt)"
  node "$ROOT/tools/autodrive.js" --url "ws://localhost:$HTTP_PORT/ws" --scenario demo --ssh-kill --captions "$srt" "$@"
  local rc=$?
  say "demo finished with exit code $rc. The station stays up until 'tether.sh down' (on WSL it also ends when the wsl command that started it returns)."
  return $rc
}

cmd_test() {
  local rc=0 qnx_stage=1
  [ "${1:-}" = "--no-qnx" ] && qnx_stage=0
  say "host unit tests"
  make -C "$QNX" test || rc=1
  say "host integration test"
  sh "$QNX/tests/integration_host.sh" || rc=1
  if [ "$qnx_stage" = 1 ]; then
    if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
      say "stopping the station started by this script (the QNX test needs TCP 47000/47001)"
      kill "$(cat "$PIDFILE")" 2>/dev/null; rm -f "$PIDFILE"; sleep 1
    fi
    if ss -ltn 2>/dev/null | grep -qE ':(47000|47001)\b'; then
      warn "TCP 47000/47001 are in use (a station is running): skipping the QNX end-to-end run. Stop it and rerun, or use --no-qnx."
      rc=1
    else
      say "QNX end-to-end test (rebuilds the image, reboots the VM)"
      load_sdp
      bash "$QNX/tests/run_all_qnx.sh" || rc=1
    fi
  fi
  say "test result: $([ $rc = 0 ] && echo PASS || echo FAIL)"
  return $rc
}

cmd_status() {
  vm_running || warn "VM not running (no $VM/qemu.pid)"
  "$QNX/target/qnx-run.sh" "$QNX/target/qnx-status.sh"
}

# keyed verification on the target (docs/PROTOCOL.md 4.6): chain + authenticated head (detects truncation and rehashing).
# tether-verify defaults: key /data/tether/keys/recorder.key, head <log>.head
cmd_verify() { "$SSH" '/data/tether/bin/tether-verify /data/tether/log/events.log'; }

cmd_report() {
  local log="$ROOT/events.log"
  scp -q -O -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -P "$SSH_PORT" \
    root@127.0.0.1:/data/tether/log/events.log "$log" || die "could not fetch the event log from the target"
  say "event log: $log ($(wc -l < "$log") lines)"
  # the recorder key (provisioned by build-image.sh into $VM/recorder.key) and the authenticated head let trip-report.js
  # verify authenticity; without them it only checks structure
  local vopts=()
  if [ -s "$VM/recorder.key" ] && scp -q -O -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -P "$SSH_PORT"        root@127.0.0.1:/data/tether/log/events.log.head "$ROOT/events.head" 2>/dev/null; then
    vopts=(--key "$VM/recorder.key" --head "$ROOT/events.head")
  else
    warn "no recorder key/head available: the report is an UNKEYED structural check only, authenticity NOT verified"
  fi
  if [ -f "$ROOT/tools/trip-report.js" ]; then
    node "$ROOT/tools/trip-report.js" "$log" "${vopts[@]}" -o "$ROOT/report.html" && say "report: $ROOT/report.html"
  else
    warn "tools/trip-report.js not found; only the raw log was fetched"
  fi
}

cmd_down() {
  say "stopping the QNX VM (only the one from $VM/qemu.pid)"
  "$QNX/target/stop-qemu.sh" "$VM"
  if [ -f "$PIDFILE" ]; then
    local p; p="$(cat "$PIDFILE")"
    if kill -0 "$p" 2>/dev/null && tr '\0' ' ' < "/proc/$p/cmdline" | grep -q 'station/server.js'; then kill "$p" && say "station stopped (pid $p)"; fi
    rm -f "$PIDFILE"
  fi
}

usage() { sed -n 2,16p "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

c="${1:-}"; [ $# -gt 0 ] && shift
case "$c" in
  up) cmd_up "$@" ;;
  demo) cmd_demo "$@" ;;
  test) cmd_test "$@" ;;
  status) cmd_status "$@" ;;
  verify) cmd_verify "$@" ;;
  report) cmd_report "$@" ;;
  down) cmd_down "$@" ;;
  preflight) exec "$ROOT/scripts/preflight.sh" "$@" ;;
  tunnel) exec "$ROOT/scripts/tunnel.sh" --https-port "$HTTPS_PORT" "$@" ;;
  ""|-h|--help|help) usage ;;
  *) usage; exit 2 ;;
esac
