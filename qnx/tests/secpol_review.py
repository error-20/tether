#!/usr/bin/env python3
"""
Turn the policy that secpolgenerate observed (build/secpol/policy.txt) into the
reviewed Tether policy (target/secpol/tether.pol), enforcing the safety property:

    Only tether_envelope_t and tether_mrm_t may connect to the vehicle channel
    (tether_vehicle_t). Every other type loses that grant (it appears only
    because the test suite deliberately tries to actuate from a root shell).
    A root shell keeps read-only diagnostics (envelope, recorder, MRM).

Fails loudly if the property does not hold after the edit.
    python3 tests/secpol_review.py [build/secpol/policy.txt] [target/secpol/tether.pol]
SPDX-License-Identifier: Apache-2.0
"""
import re, sys

src = sys.argv[1] if len(sys.argv) > 1 else "build/secpol/policy.txt"
dst = sys.argv[2] if len(sys.argv) > 2 else "target/secpol/tether.pol"
ALLOWED = {"tether_envelope_t", "tether_mrm_t"}
DIAG = ["tether_envelope_t", "tether_recorder_t", "tether_mrm_t"]
# Paths the suite cannot reliably exercise, added on review:
#   tether-link reads the MRM executor's status for degraded telemetry while the
#   envelope is down; SLM restarts the envelope so fast that secpolgenerate may
#   never observe it.
ADD = {"tether_link_t": ["tether_mrm_t"]}

text = open(src).read()
out, removed, added, cur = [], [], [], None
for line in text.splitlines():
    m = re.match(r"\s*allow\s+(\S+)\s+self:ability", line)
    if m:
        cur = m.group(1)
    if "channel_connect:" in line and cur:
        pre, lst = line.split("channel_connect:", 1)
        types = [t.strip() for t in lst.split(",") if t.strip()]
        if "tether_vehicle_t" in types and cur not in ALLOWED:
            types.remove("tether_vehicle_t")
            removed.append(cur)
        if cur == "user_root_t":
            for t in DIAG:
                if t not in types:
                    types.append(t)
        if cur in ADD and "tether_envelope_t" in types:
            for t in ADD[cur]:
                if t not in types:
                    types.append(t)
                    added.append(f"{cur}->{t}")
        line = pre + "channel_connect:" + ",".join(types) if types else None
    if line is not None:
        out.append(line)
policy = "\n".join(out) + "\n"

# verify the property on the result
cur, grants = None, set()
for line in policy.splitlines():
    m = re.match(r"\s*allow\s+(\S+)\s+self:ability", line)
    if m:
        cur = m.group(1)
    if "channel_connect:" in line and "tether_vehicle_t" in line:
        grants.add(cur)
    m2 = re.match(r"\s*allow\s+(\S+)\s+tether_vehicle_t\s*:\s*channel\s+connect", line)
    if m2:
        grants.add(m2.group(1))
# Any other appearance of tether_vehicle_t outside the forms we understand is a
# failure too (a grant in a syntax this parser does not model must not pass).
UNDERSTOOD = (r"^\s*type\s+tether_vehicle_t\s*;", r"^\s*allow_attach\s+tether_vehicle_t\b",
              r"^\s*allow\s+tether_vehicle_t\s+self:ability", r"settypeid:", r"channel_connect:",
              r"^\s*/dev/name/local/tether/vehicle", r"^\s*#")
for line in policy.splitlines():
    if "tether_vehicle_t" in line and not any(re.search(u, line) for u in UNDERSTOOD):
        sys.exit(f"UNREVIEWED vehicle-channel rule: {line.strip()!r}")
if not grants <= ALLOWED or not ALLOWED <= grants:
    sys.exit(f"SAFETY PROPERTY VIOLATED: vehicle channel granted to {sorted(grants)}; expected exactly {sorted(ALLOWED)}")

header = f"""# =============================================================================
# Tether security policy for QNX OS 8.0 (secpol)
#
# Generated with secpolgenerate on a SECPOL=open image while the full end-to-end
# suite exercised the system (qnx/tests/secpol_generate.sh), then reviewed by
# qnx/tests/secpol_review.py. Compiled by mkqnximage (secpolcompile) into
# /proc/boot/secpol.bin for SECPOL=secure images.
#
# Safety property enforced in the kernel (verified by secpol_review.py):
#   Only tether_envelope_t and tether_mrm_t may connect to the vehicle channel
#   (tether_vehicle_t). The network-facing processes (tether_link_t,
#   tether_video_t) cannot, and neither can a root shell (user_root_t).
#   This is in addition to the vehicle's own credential check (uid 1101).
#
# Review edits against the generated policy:
#   - removed the vehicle-channel grant from: {", ".join(sorted(set(removed))) or "none"}
#     (observed only because the suite deliberately tries to actuate from a root shell)
#   - user_root_t: read-only diagnostics ({", ".join(DIAG)})
#   - added (paths the suite cannot reliably exercise): {", ".join(added) or "none"}
#
# Least privilege after start-up: each Tether process holds abilities such as
# pathspace, setuid and mem_lock only while it is root during init; after it
# drops to its uid only the "nonroot" rules apply.
# SPDX-License-Identifier: Apache-2.0
# =============================================================================

"""
open(dst, "w").write(header + policy)
print(f"wrote {dst}: vehicle channel granted to {sorted(grants)}; removed from {sorted(set(removed))}; added {added}")
