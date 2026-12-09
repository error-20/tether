#!/bin/sh
# Create <repo>/link.key (the pre-shared HMAC key of the station <-> vehicle UDP link, docs/PROTOCOL.md 4.1)
# if it does not exist yet: 64 hex characters from /dev/urandom, mode 600. Never overwrites an existing key
# (the vehicle image and the station must hold the same key). link.key is gitignored.
#   scripts/gen-link-key.sh [path]
# SPDX-License-Identifier: Apache-2.0
set -eu
KEY="${1:-$(cd "$(dirname "$0")/.." && pwd)/link.key}"
if [ -s "$KEY" ]; then
  echo "link key exists: $KEY (not overwritten)"
  exit 0
fi
umask 077
head -c 32 /dev/urandom | od -An -v -tx1 | tr -d ' \n' > "$KEY.tmp"
echo >> "$KEY.tmp"
chmod 600 "$KEY.tmp"
mv "$KEY.tmp" "$KEY"
echo "link key created: $KEY (64 hex chars, mode 600). Keep it secret; rebuild the QNX image after creating it."
