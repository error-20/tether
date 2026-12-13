#!/bin/bash
# TETHER public tunnel for a phone on mobile data (e.g. shadow mode in a real car).
#
#   scripts/tunnel.sh [--https-port 8443] [--tokens-file <path>] [--yes] [--no-check]
#
# Starts a free Cloudflare quick tunnel (no account): the station's HTTPS port is reachable from the Internet at a random
# https://<words>.trycloudflare.com address, and the three device URLs are printed with the per-role tokens (station/.tokens).
# Needs the station to be running already (scripts/tether.sh up, or node station/server.js).
#
# What you should know before using it:
#  * Cloudflare terminates TLS for the tunnel and therefore sees the traffic, including the ?k=<token> URLs and the camera video.
#    Quick tunnels have no SLA. Treat the printed URLs as secrets; rotate the tokens (delete station/.tokens, restart) afterwards.
#  * The tunnel address stays private only as long as nobody has it, the role tokens are the access control. A leaked camera
#    token lets someone feed the station fake camera frames, perception and GPS; a leaked mission/operator token is worse.
#  * The launcher (/ and /api/launcher, which lists every token) stays loopback-only: through the tunnel the request carries
#    X-Forwarded-For / Cf-* headers and a public Host, and the station refuses it (admin token only).
#  * The WebSocket Origin check is left as it is: cloudflared passes the public name through as Host (its default) and the browser
#    sends the same name as Origin, so they match. After starting, this script proves it through the public URL (--no-check skips).
#  * cloudflared is downloaded once (official release, github.com/cloudflare/cloudflared) into ~/.local/bin after asking.
# SPDX-License-Identifier: Apache-2.0
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HTTPS_PORT="${HTTPS_PORT:-8443}"
TOKENS_FILE=""
YES=0; CHECK=1
while [ $# -gt 0 ]; do
  case "$1" in
    --https-port) HTTPS_PORT="$2"; shift 2 ;;
    --tokens-file) TOKENS_FILE="$2"; shift 2 ;;
    --yes|-y) YES=1; shift ;;
    --no-check) CHECK=0; shift ;;
    -h|--help) sed -n 2,19p "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option $1 (see --help)" >&2; exit 2 ;;
  esac
done
say()  { printf '\033[1;36m[tunnel]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[tunnel] %s\033[0m\n' "$*" >&2; exit 1; }

BIN_DIR="$HOME/.local/bin"
CF="$(command -v cloudflared 2>/dev/null || true)"
[ -z "$CF" ] && [ -x "$BIN_DIR/cloudflared" ] && CF="$BIN_DIR/cloudflared"
if [ -z "$CF" ]; then
  URL="https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64"
  [ "$(uname -m)" = "x86_64" ] || die "cloudflared is not installed and this script downloads only the linux-amd64 build (this is $(uname -m)); install cloudflared yourself"
  say "cloudflared is not installed."
  say "It will be downloaded: cloudflared-linux-amd64 (about 40 MB) from $URL into $BIN_DIR"
  if [ "$YES" != 1 ]; then
    [ -t 0 ] || die "not interactive: rerun with --yes to allow the download"
    read -r -p "[tunnel] download and install it? [y/N] " a; case "$a" in y|Y|yes) ;; *) die "cancelled" ;; esac
  fi
  mkdir -p "$BIN_DIR" || die "cannot create $BIN_DIR"
  tmp="$(mktemp "$BIN_DIR/.cloudflared.XXXXXX")" || die "cannot write to $BIN_DIR"
  curl -fL --proto '=https' --tlsv1.2 -o "$tmp" "$URL" || { rm -f "$tmp"; die "download failed"; }
  chmod 755 "$tmp"; mv -f "$tmp" "$BIN_DIR/cloudflared"
  CF="$BIN_DIR/cloudflared"
  say "installed $CF  sha256 $(sha256sum "$CF" | cut -d' ' -f1)  (compare with the checksum on the GitHub release page)"
fi

curl -ksS -m 3 -o /dev/null "https://localhost:$HTTPS_PORT/api/info" || die "no station answers on https://localhost:$HTTPS_PORT (start it first: scripts/tether.sh up; --https-port if it uses another port)"

LOG="$(mktemp "${TMPDIR:-/tmp}/tether-tunnel.XXXXXX")"
CFPID=""
cleanup() { [ -n "$CFPID" ] && kill "$CFPID" 2>/dev/null; rm -f "$LOG"; }
trap cleanup EXIT INT TERM
say "starting the tunnel to https://localhost:$HTTPS_PORT (self-signed station certificate: --no-tls-verify applies to that last hop only)"
"$CF" tunnel --no-autoupdate --url "https://localhost:$HTTPS_PORT" --no-tls-verify > "$LOG" 2>&1 &
CFPID=$!
HOST=""
for _ in $(seq 1 60); do
  HOST="$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$LOG" | head -1 | sed 's#https://##')"
  [ -n "$HOST" ] && break
  kill -0 "$CFPID" 2>/dev/null || { tail -20 "$LOG" >&2; die "cloudflared exited"; }
  sleep 1
done
[ -n "$HOST" ] || { tail -20 "$LOG" >&2; die "no trycloudflare.com address after 60 s"; }

# role tokens: the same reader as the tools (tools/role-tokens.js; station/.tokens or --tokens-file)
TOK="$(TF="$TOKENS_FILE" node -e "
const t=require('$ROOT/tools/role-tokens').readTokens((n,d)=>(n==='tokens-file'&&process.env.TF)?process.env.TF:d);
console.log([t.operator,t.camera,t.mission].join(' '))")" || die "cannot read the role tokens"
read -r TO TC TM <<< "$TOK"
[ -n "$TO" ] && [ -n "$TC" ] && [ -n "$TM" ] || die "no role tokens (is station/.tokens there? pass --tokens-file)"

echo
say "public address: https://$HOST   (trusted certificate: no browser warning on the phone)"
echo "    operator (second device, needed: it measures the latency)  https://$HOST/operator.html?k=$TO"
echo "    camera   (the phone in the car)                            https://$HOST/camera.html?k=$TC"
echo "      shadow mode + perception from the start                  https://$HOST/camera.html?k=$TC&shadow=1&perc=1"
echo "    mission  (TV / laptop)                                     https://$HOST/mission.html?k=$TM"
echo "    !! these URLs carry the tokens: keep them private; Cloudflare can read this traffic. Ctrl-C closes the tunnel."
echo

if [ "$CHECK" = 1 ]; then
  say "checking through the public address ..."
  PUB_HOST="$HOST" PUB_TOK="$TC" node -e '
const host = process.env.PUB_HOST, tok = process.env.PUB_TOK;
const out = (ok, msg) => console.log((ok ? "  PASS " : "  FAIL ") + msg);
(async () => {
  let ok = true;
  const r1 = await fetch("https://" + host + "/api/launcher").catch(e => ({ status: "error " + e.message }));
  out(r1.status === 401, "launcher through the tunnel is refused (HTTP " + r1.status + ")"); ok = ok && r1.status === 401;
  const r2 = await fetch("https://" + host + "/camera.html?k=" + tok).catch(e => ({ status: "error " + e.message }));
  out(r2.status === 200, "camera page opens with the camera token (HTTP " + r2.status + ")"); ok = ok && r2.status === 200;
  const r3 = await fetch("https://" + host + "/camera.html").catch(e => ({ status: "error " + e.message }));
  out(r3.status === 401, "camera page without a token is refused (HTTP " + r3.status + ")"); ok = ok && r3.status === 401;
  if (typeof WebSocket === "undefined") { out(true, "WebSocket check skipped (needs Node 22+)"); process.exit(ok ? 0 : 1); }
  const hello = await new Promise(res => {
    const ws = new WebSocket("wss://" + host + "/ws"); const t = setTimeout(() => res("timeout"), 8000);
    ws.onopen = () => ws.send(JSON.stringify({ type: "hello", role: "camera", id: "tunnelchk", token: tok }));
    ws.onmessage = e => { if (/"type":"status"/.test(String(e.data))) { clearTimeout(t); ws.close(); res("status"); } };
    ws.onclose = e => { clearTimeout(t); res("closed " + e.code); }; ws.onerror = () => { };
  });
  out(hello === "status", "WebSocket hello with the camera token is accepted through the tunnel (" + hello + ")"); ok = ok && hello === "status";
  process.exit(ok ? 0 : 1);
})();' || say "the check FAILED: the phone will not work through this tunnel (see above)"
fi
say "tunnel is up. Waiting; Ctrl-C to close."
wait "$CFPID"
