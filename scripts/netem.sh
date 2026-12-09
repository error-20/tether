#!/usr/bin/env bash
# TETHER: Linux tc netem helper for the impairment matrix.      *** UNTESTED: needs root, not run by its author ***
#
#   sudo scripts/netem.sh apply [--iface lo] --delay 120 [--jitter 40] [--loss 2] [--ports 8090,47000,47001]
#   sudo scripts/netem.sh clear [--iface lo] [--ports ...]
#   sudo scripts/netem.sh show  [--iface lo]
#   sudo scripts/netem.sh trace  trace.csv [--iface lo] [--ports ...] [--loop]
#   scripts/netem.sh detect-iface [target-ip]
#
# Units: delay and jitter in ms, loss in percent. All-zero "apply" is the same as "clear".
# trace.csv: lines "t_s,delay_ms,jitter_ms,loss_pct" ('#' comments and a header line are skipped); each row is held
# until the next row's t_s. Same format as tools/impairment-matrix.js --trace.
#
# WHICH INTERFACE?  In our setup the station runs in WSL and QNX runs in QEMU with user-mode (slirp) networking.
# Slirp traffic is made by the qemu process on the host, so the QNX<->station UDP and the browser/tool websockets all
# travel over loopback (`lo`) inside WSL. tc on `lo` therefore impairs "everything" between those processes.
# `lo` is the default; use --iface for a real NIC when the vehicle (or the browsers) are on another machine (e.g. eth0).
#
# Notes and caveats
#  * netem shapes EGRESS only. On `lo` every packet leaves once, so the delay is applied once per hop: the operator
#    command path crosses two hops (browser/tool -> station, station -> QEMU) and sees ~2x the delay, TEL sees 1x.
#  * Loss on the TCP websocket is retransmitted by TCP (it shows up as delay spikes, not missing commands); loss on the
#    UDP legs is real packet loss. This differs from the station's own `impair` message, which drops commands itself.
#  * --ports restricts impairment to packets whose source or destination port is listed (prio qdisc + u32 filters), so
#    OTHER loopback traffic is untouched. IMPORTANT on this machine: unrelated QEMU VMs forward 2222/8080/12222/18080
#    over loopback. Without --ports (or with those ports) they WOULD be impaired. impairment-matrix.js --tc always
#    passes --ports (URL port + 47000,47001); never add the VM ports.
#  * Use `clear` afterwards (impairment-matrix.js does it on exit; a crash can leave the qdisc installed).
set -euo pipefail

IFACE=lo; DELAY=0; JITTER=0; LOSS=0; PORTS=""; LOOP=0
usage() { sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; exit "${1:-1}"; }
die() { echo "netem.sh: $*" >&2; exit 1; }

cmd="${1:-}"; [ -n "$cmd" ] || usage 1; shift || true
TRACE=""
if [ "$cmd" = trace ]; then TRACE="${1:-}"; [ -n "$TRACE" ] || die "trace needs a csv file"; shift; fi
if [ "$cmd" = detect-iface ]; then
  tgt="${1:-127.0.0.1}"
  ip route get "$tgt" 2>/dev/null | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -1
  exit 0
fi
while [ $# -gt 0 ]; do
  case "$1" in
    --iface)  IFACE="$2"; shift 2;;
    --delay)  DELAY="$2"; shift 2;;
    --jitter) JITTER="$2"; shift 2;;
    --loss)   LOSS="$2"; shift 2;;
    --ports)  PORTS="$2"; shift 2;;
    --loop)   LOOP=1; shift;;
    -h|--help) usage 0;;
    *) die "unknown argument $1";;
  esac
done
[ "$(id -u)" -eq 0 ] || die "needs root (run with sudo)"
command -v tc >/dev/null || die "tc not found (apt install iproute2)"

is_num() { [[ "$1" =~ ^[0-9]+([.][0-9]+)?$ ]]; }

clear_qdisc() { tc qdisc del dev "$IFACE" root 2>/dev/null || true; }

netem_args() {
  local a="" d="$1" j="$2" l="$3"
  if awk "BEGIN{exit !($d>0)}"; then a="delay ${d}ms"; if awk "BEGIN{exit !($j>0)}"; then a="$a ${j}ms"; fi; fi
  if awk "BEGIN{exit !($l>0)}"; then a="$a loss ${l}%"; fi
  echo "$a"
}

apply() {
  local d="$1" j="$2" l="$3" args
  is_num "$d" && is_num "$j" && is_num "$l" || die "delay/jitter/loss must be numbers"
  args="$(netem_args "$d" "$j" "$l")"
  if [ -z "$args" ]; then clear_qdisc; return; fi
  if [ -z "$PORTS" ]; then
    # whole interface
    tc qdisc replace dev "$IFACE" root netem $args
  else
    if tc qdisc show dev "$IFACE" | grep -q "parent 1:1 .*netem"; then
      tc qdisc change dev "$IFACE" parent 1:1 handle 10: netem $args
    else
      clear_qdisc
      tc qdisc add dev "$IFACE" root handle 1: prio
      tc qdisc add dev "$IFACE" parent 1:1 handle 10: netem $args
      local p
      for p in ${PORTS//,/ }; do
        [[ "$p" =~ ^[0-9]+$ ]] || die "bad port $p"
        tc filter add dev "$IFACE" protocol ip parent 1:0 prio 1 u32 match ip dport "$p" 0xffff flowid 1:1
        tc filter add dev "$IFACE" protocol ip parent 1:0 prio 1 u32 match ip sport "$p" 0xffff flowid 1:1
      done
    fi
  fi
}

case "$cmd" in
  apply) apply "$DELAY" "$JITTER" "$LOSS";;
  clear) clear_qdisc;;
  show)  tc qdisc show dev "$IFACE"; tc filter show dev "$IFACE" 2>/dev/null || true;;
  trace)
    [ -r "$TRACE" ] || die "cannot read $TRACE"
    trap 'clear_qdisc; exit 0' INT TERM
    while :; do
      prev_t=""; pd=0; pj=0; pl=0
      while IFS=, read -r t d j l _; do
        t="${t//[$'\r ']/}"; [[ "$t" =~ ^[0-9]+([.][0-9]+)?$ ]] || continue   # skips comments and the header
        if [ -n "$prev_t" ]; then sleep "$(awk "BEGIN{print $t-$prev_t}")"; fi
        apply "${d:-0}" "${j:-0}" "${l:-0}"
        echo "t=${t}s delay=${d}ms jitter=${j:-0}ms loss=${l:-0}%"
        prev_t="$t"
      done < "$TRACE"
      [ "$LOOP" -eq 1 ] || break
    done
    clear_qdisc;;
  *) usage 1;;
esac
