#!/bin/bash
# Recording preflight: one command that says whether everything is ready for a take.
#   scripts/preflight.sh            (WSL; also: scripts/tether.sh preflight)
# Checks the host, the PKI, the QNX VM and Tether on it, the station, the TLS link,
# live telemetry, the connected devices and the Windows LAN proxy.
# Exit 0 = no FAIL (WARNs are listed); 1 = at least one FAIL.
# SPDX-License-Identifier: Apache-2.0
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VM="${VM:-$HOME/tether-vm}"
PORT="${SSH_PORT:-2240}"
HTTP_PORT="${HTTP_PORT:-8090}"
PKI="${PKI:-$ROOT/pki}"
Q="$ROOT/qnx/target/qnx-ssh.sh"
export SSH_PORT="$PORT"
fails=0; warns=0
ok()   { printf '  \033[32mPASS\033[0m  %s\n' "$*"; }
warn() { printf '  \033[33mWARN\033[0m  %s\n' "$*"; warns=$((warns + 1)); }
bad()  { printf '  \033[31mFAIL\033[0m  %s\n' "$*"; fails=$((fails + 1)); }
hdr()  { printf '\n\033[1m%s\033[0m\n' "$*"; }

hdr "Host"
ncpu=$(nproc); load=$(cut -d' ' -f1 /proc/loadavg)
if awk -v l="$load" -v n="$ncpu" 'BEGIN{exit !(l < 0.6*n)}'; then ok "load $load on $ncpu cores"
else warn "load $load on $ncpu cores: heavy host load causes fail-safe stops on camera; stop builds/VMs first"; fi
others=$(pgrep -af qemu-system | grep -v "hostfwd=tcp:127.0.0.1:${PORT}-:22" | grep -c qemu-system)
[ "$others" -eq 0 ] && ok "no other QEMU VMs running" || warn "$others other QEMU VM(s) running: consider stopping them for the take"
free_gb=$(df -BG --output=avail "$HOME" | tail -1 | tr -dc 0-9)
[ "${free_gb:-0}" -ge 5 ] && ok "disk: ${free_gb} GB free" || warn "disk: only ${free_gb} GB free (screen recording needs space)"
[ -f "$HOME/qnx800/qnxsdp-env.sh" ] && ok "QNX SDP 8.0 present" || bad "QNX SDP not found at ~/qnx800"
command -v node > /dev/null && ok "node $(node -v)" || bad "node missing"

hdr "PKI (TLS 1.3 mutual certificates, ESP32 key)"
if [ -f "$PKI/ca.crt" ]; then
  if openssl verify -CAfile "$PKI/ca.crt" "$PKI/station.crt" "$PKI/vehicle.crt" > /dev/null 2>&1; then ok "station and vehicle certificates chain to the Tether CA"
  else bad "certificate chain does not verify (scripts/gen-pki.sh)"; fi
  for c in station vehicle; do
    if openssl x509 -checkend $((7 * 86400)) -noout -in "$PKI/$c.crt" > /dev/null; then ok "$c.crt valid for more than 7 days"
    else bad "$c.crt expires within 7 days"; fi
  done
  [ "$(tr -dc 0-9a-f < "$PKI/esp32.key" 2>/dev/null | wc -c)" -eq 64 ] && ok "esp32.key present (64 hex)" || warn "esp32.key missing or malformed (only needed for the RC car)"
  grep -q 'REPLACE_WITH_64_HEX' "$ROOT/hardware/esp32-rc/config.h" && warn "hardware/esp32-rc/config.h still has the placeholder key (only matters if you flash the RC car)"
else
  bad "no PKI at $PKI (run scripts/gen-pki.sh, then rebuild the image)"
fi

hdr "QNX VM and Tether"
if pgrep -f "hostfwd=tcp:127.0.0.1:${PORT}-:22" > /dev/null; then ok "Tether VM running (ssh port $PORT)"
else bad "Tether VM not running (scripts/tether.sh up)"; fi
if "$Q" 'true' 2> /dev/null; then
  ok "ssh to QNX works"
  plist=$("$Q" 'pidin -f N' 2> /dev/null)
  n=0; missing=""
  for p in vehicle envelope mrm latency recorder link video; do
    if echo "$plist" | grep -q "tether-$p\$\|tether-$p "; then n=$((n + 1)); else missing="$missing tether-$p"; fi
  done
  [ "$n" -eq 7 ] && ok "all 7 Tether processes running" || bad "only $n of 7 Tether processes running (missing:$missing)"
  if "$Q" 'test -e /proc/boot/secpol.bin' 2> /dev/null; then ok "secure image: secpol policy in force"
  else warn "open image (no secpol enforcement); for the 'root refused' shot build with SECPOL=secure"; fi
  ut=$("$Q" '/data/tether/bin/test_core | tail -1' 2> /dev/null)
  echo "$ut" | grep -q ' 0 failed' && ok "unit tests on QNX: $ut" || bad "unit tests on QNX: ${ut:-did not run}"
  vr=$("$Q" '/data/tether/bin/tether-verify /data/tether/log/events.log' 2> /dev/null)
  echo "$vr" | grep -q '^OK' && ok "recorder: ${vr:0:80}" || bad "recorder log: ${vr:-not verifiable}"
  "$Q" 'grep -q "^10.0.2.2" /data/tether/station.conf' 2> /dev/null && ok "station.conf points at 10.0.2.2 (the WSL host)" || warn "station.conf does not point at 10.0.2.2"
else
  bad "cannot ssh to QNX on port $PORT"
fi

hdr "Station"
# role tokens (docs/PROTOCOL.md 7.1): station/.tokens = {operator,camera,mission,admin}; status needs mission or operator
tk() { sed -n "s/.*\"$1\": *\"\([0-9a-f]*\)\".*/\1/p" "$ROOT/station/.tokens" 2> /dev/null | head -1; }
T_OP=$(tk operator); T_CAM=$(tk camera); TOKEN=$(tk mission)
if curl -s -m 2 -o /dev/null "http://localhost:$HTTP_PORT/"; then ok "station up on :$HTTP_PORT"
else bad "station not running on :$HTTP_PORT (scripts/tether.sh up)"; fi
[ -n "$TOKEN" ] && ok "role tokens present (station/.tokens)" || bad "no station/.tokens (start the station)"
ST=$(curl -s -m 3 "http://localhost:$HTTP_PORT/api/status?k=$TOKEN" 2> /dev/null)
if echo "$ST" | grep -q '"type":"status"'; then
  py() { python3 -c "import json,sys; s=json.load(sys.stdin); print($1)" <<< "$ST" 2> /dev/null; }
  [ "$(py "s.get('link_up')")" = True ] && ok "vehicle link up" || bad "vehicle link DOWN (is QNX tether-link connected? station.conf, pki)"
  [ "$(py "s.get('video_up')")" = True ] && ok "vehicle video channel up" || bad "vehicle video channel DOWN"
  tlsv=$(py "(s.get('tls') or {}).get('link', s.get('tls'))")
  echo "$tlsv" | grep -q 'TLSv1.3' && ok "TLS: ${tlsv:0:90}" || warn "TLS info not reported: ${tlsv:0:90}"
  age=$(py "(s.get('tel') or {}).get('age_ms', 1e9)")
  awk -v a="${age:-1e9}" 'BEGIN{exit !(a < 1000)}' && ok "live telemetry (last TEL ${age%.*} ms ago, mode $(py "(s.get('tel') or {}).get('mode')"))" || bad "no live telemetry from the vehicle"
  lat=$(py "((s.get('tel') or {}).get('lat') or {}).get('total')")
  [ -n "$lat" ] && [ "$lat" != None ] && { awk -v l="$lat" 'BEGIN{exit !(l < 400)}' && ok "latency total $lat ms" || warn "latency total $lat ms (high before the take: check Wi-Fi)"; }
  ncam=$(py "len(s.get('cameras') or [])"); nop=$(py "len(s.get('operators') or [])"); nmis=$(py "s.get('mission_count', 0)")
  [ "${ncam:-0}" -ge 1 ] && ok "camera connected: $(py "', '.join(c['id']+' '+str(c.get('fps'))+' fps' for c in s['cameras'])")" || warn "no camera connected (phone: camera.html?k=<camera token>)"
  [ "${nop:-0}" -ge 1 ] && ok "operator connected: $(py "', '.join(o['id'] for o in s['operators'])")" || warn "no operator connected (iPad: operator.html?k=<operator token>)"
  [ "${nmis:-0}" -ge 1 ] && ok "mission view connected ($nmis)" || warn "no mission view connected (TV: mission.html?k=<mission token>)"
else
  bad "station /api/status not reachable with the token"
fi

hdr "Phones and iPad on Wi-Fi (Windows LAN proxy)"
if command -v powershell.exe > /dev/null; then
  lp=$(powershell.exe -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 9443 -State Listen -ErrorAction SilentlyContinue) { 'yes' } else { 'no' }" 2> /dev/null | tr -d '\r')
  [ "$lp" = yes ] && ok "LAN proxy listening on Windows :9443" || warn "LAN proxy not running: on Windows run 'node station/lan-proxy.js' (needed for phone/iPad)"
  ip=$(powershell.exe -NoProfile -Command "(Get-NetIPAddress -AddressFamily IPv4 | Where-Object { \$_.InterfaceAlias -notmatch 'vEthernet|Loopback|WSL' -and \$_.IPAddress -notlike '169.254*' } | Select-Object -First 1).IPAddress" 2> /dev/null | tr -d '\r')
  [ -n "$ip" ] && [ -n "$TOKEN" ] && printf '        phone:  https://%s:9443/camera.html?k=%s\n        iPad:   https://%s:9443/operator.html?k=%s\n        TV:     https://%s:9443/mission.html?k=%s\n' "$ip" "$T_CAM" "$ip" "$T_OP" "$ip" "$TOKEN"
else
  warn "not running under WSL: cannot check the Windows LAN proxy"
fi

echo
if [ $fails -eq 0 ]; then printf '\033[32mREADY\033[0m: no failures, %d warning(s)\n' $warns; exit 0
else printf '\033[31mNOT READY\033[0m: %d failure(s), %d warning(s)\n' $fails $warns; exit 1; fi
