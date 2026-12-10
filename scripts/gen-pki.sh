#!/bin/sh
# Create the Tether PKI (docs/PROTOCOL.md 5.1) in <repo>/pki (or the directory given as $1):
#   ca.crt ca.key            "Tether Operations CA", EC P-256, 5 years (1825 days)
#   station.crt station.key  CN and SAN DNS:tether-station, serverAuth, 825 days
#   vehicle.crt vehicle.key  CN tether-vehicle, clientAuth, 825 days (renew with a new run after deleting the leaf files)
#   esp32.key                32 random bytes as 64 hex characters (ESP32 <-> vehicle HMAC, section 5.2)
# Never overwrites an existing file. Keys are mode 600. pki/ is gitignored.
#   scripts/gen-pki.sh [dir]
# SPDX-License-Identifier: Apache-2.0
set -eu
DIR="${1:-$(cd "$(dirname "$0")/.." && pwd)/pki}"
if [ ! -d "$DIR" ]; then mkdir -p "$DIR"; chmod 700 "$DIR"; fi   # only a directory this script created is chmod-ed (never an existing one such as /etc or $HOME)
umask 077
CN_CA="Tether Operations CA"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT


# ---- CA
if [ -s "$DIR/ca.crt" ] && [ -s "$DIR/ca.key" ]; then
  echo "exists, kept: $DIR/ca.crt"
else
  if [ -s "$DIR/ca.crt" ] || [ -s "$DIR/ca.key" ]; then echo "ca.crt/ca.key half-present in $DIR: remove both or restore them" >&2; exit 1; fi
  openssl ecparam -name prime256v1 -genkey -noout -out "$DIR/ca.key"; chmod 600 "$DIR/ca.key"
  cat > "$TMP/ca.cnf" <<CNF
[req]
distinguished_name=dn
prompt=no
x509_extensions=v3
[dn]
CN=$CN_CA
O=TETHER
[v3]
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
CNF
  openssl req -x509 -new -key "$DIR/ca.key" -sha256 -days 1825 -config "$TMP/ca.cnf" -out "$DIR/ca.crt"
  echo "created: $DIR/ca.crt $DIR/ca.key"
fi

# ---- leaf certificates
mk_leaf() { # name cn eku san
  name="$1"; cn="$2"; eku="$3"; san="$4"
  if [ -s "$DIR/$name.crt" ] && [ -s "$DIR/$name.key" ]; then echo "exists, kept: $DIR/$name.crt"; return 0; fi
  if [ -s "$DIR/$name.crt" ] || [ -s "$DIR/$name.key" ]; then echo "$name.crt/$name.key half-present in $DIR: remove both or restore them" >&2; exit 1; fi
  openssl ecparam -name prime256v1 -genkey -noout -out "$DIR/$name.key"; chmod 600 "$DIR/$name.key"
  {
    echo "[req]"; echo "distinguished_name=dn"; echo "prompt=no"
    echo "[dn]"; echo "CN=$cn"; echo "O=TETHER"
    echo "[v3]"
    echo "basicConstraints=critical,CA:FALSE"
    echo "keyUsage=critical,digitalSignature"
    echo "extendedKeyUsage=$eku"
    echo "subjectKeyIdentifier=hash"
    echo "authorityKeyIdentifier=keyid"
    [ -n "$san" ] && echo "subjectAltName=$san"
  } > "$TMP/$name.cnf"
  openssl req -new -key "$DIR/$name.key" -config "$TMP/$name.cnf" -out "$TMP/$name.csr"
  openssl x509 -req -in "$TMP/$name.csr" -CA "$DIR/ca.crt" -CAkey "$DIR/ca.key" -CAcreateserial -CAserial "$TMP/ca.srl" \
    -days 825 -sha256 -extfile "$TMP/$name.cnf" -extensions v3 -out "$DIR/$name.crt" 2>/dev/null
  echo "created: $DIR/$name.crt $DIR/$name.key"
}
mk_leaf station tether-station serverAuth "DNS:tether-station"
mk_leaf vehicle tether-vehicle clientAuth ""
chmod 644 "$DIR/ca.crt" "$DIR/station.crt" "$DIR/vehicle.crt"

# ---- ESP32 key
if [ -s "$DIR/esp32.key" ]; then
  echo "exists, kept: $DIR/esp32.key"
else
  head -c 32 /dev/urandom | od -An -v -tx1 | tr -d ' \n' > "$DIR/esp32.key"
  echo >> "$DIR/esp32.key"
  chmod 600 "$DIR/esp32.key"
  echo "created: $DIR/esp32.key"
fi

openssl verify -CAfile "$DIR/ca.crt" "$DIR/station.crt" "$DIR/vehicle.crt" >/dev/null
echo
echo "PKI in $DIR"
echo "  station (node station/server.js --pki $DIR): ca.crt station.crt station.key"
echo "  vehicle (build-image.sh copies pki/ to /data/tether/keys): ca.crt vehicle.crt vehicle.key esp32.key"
echo "  esp32 firmware: paste into hardware/esp32-rc/config.h"
echo "    #define TETHER_ESP32_KEY \"$(cut -d' ' -f1 "$DIR/esp32.key" | tr -d '\n')\""
echo "Keep ca.key offline in a real deployment. Rebuild the QNX image after creating the PKI."
