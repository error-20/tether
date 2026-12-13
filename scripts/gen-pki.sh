#!/bin/sh
# Create the Tether PKI (docs/PROTOCOL.md 5.1) in <repo>/pki (or the directory given as $1):
#   ca.crt ca.key            "Tether Operations CA", EC P-256, 5 years (1825 days)
#   station.crt station.key  CN and SAN DNS:tether-station, serverAuth, 825 days
#   vehicle.crt vehicle.key  CN tether-vehicle, clientAuth, 825 days (renew with `reissue`, below)
#   esp32.key                32 random bytes as 64 hex characters (ESP32 <-> vehicle HMAC, section 5.2)
#   ca.db/                   OpenSSL CA database (index of issued certificates, CRL number); lets the CA revoke
#   ca.crl                   certificate revocation list signed by the CA (docs/PROTOCOL.md section 8)
# Never overwrites an existing file. Keys are mode 600. pki/ is gitignored.
#   scripts/gen-pki.sh [dir]                          create what is missing. An older pki/ is upgraded in place: ca.db and
#                                                     an empty ca.crl are added, no existing certificate or key is touched
#   scripts/gen-pki.sh crl <dir> [days]               re-issue ca.crl (default 30 days validity; env TETHER_CRL_DAYS)
#   scripts/gen-pki.sh revoke <dir> station|vehicle   revoke that role's certificate and re-issue ca.crl
#   scripts/gen-pki.sh reissue <dir> station|vehicle  revoke the role's current certificate (unless already revoked), create
#                                                     a new key and certificate for it, re-issue ca.crl
# The CRL has a nextUpdate: after it, a verifier that checks the CRL refuses every certificate (fail closed), so re-issue
# it before then (build-image.sh does so when less than 7 days remain) and redistribute it (docs/PROTOCOL.md section 8).
# Test hooks: TETHER_CRL_LASTUPDATE / TETHER_CRL_NEXTUPDATE (ASN.1 times, e.g. 20200101000000Z) override the validity.
# SPDX-License-Identifier: Apache-2.0
set -eu
CMD=gen
if [ $# -ge 2 ]; then case "$1" in crl|revoke|reissue) CMD="$1"; shift;; esac; fi
DIR="${1:-$(cd "$(dirname "$0")/.." && pwd)/pki}"
ROLE="${2:-}"
if [ ! -d "$DIR" ]; then mkdir -p "$DIR"; chmod 700 "$DIR"; fi   # only a directory this script created is chmod-ed (never an existing one such as /etc or $HOME)
umask 077
CN_CA="Tether Operations CA"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

# ---- CA database + CRL (docs/PROTOCOL.md section 8)
CRL_DAYS="${TETHER_CRL_DAYS:-30}"
DB="$DIR/ca.db"
ca_cnf() {
  cat > "$TMP/ca-db.cnf" <<CNF
[ca]
default_ca=CA_default
[CA_default]
database=$DB/index.txt
new_certs_dir=$DB
certificate=$DIR/ca.crt
private_key=$DIR/ca.key
serial=$DB/serial
crlnumber=$DB/crlnumber
default_md=sha256
default_crl_days=$CRL_DAYS
crl_extensions=crl_ext
policy=pol
[pol]
commonName=supplied
[crl_ext]
authorityKeyIdentifier=keyid:always
CNF
}
db_init() { # create the database files (never touches certificates or keys)
  [ -d "$DB" ] || { mkdir -p "$DB"; chmod 700 "$DB"; }
  [ -f "$DB/index.txt" ] || : > "$DB/index.txt"
  [ -f "$DB/index.txt.attr" ] || echo "unique_subject = no" > "$DB/index.txt.attr"
  [ -f "$DB/crlnumber" ] || echo 01 > "$DB/crlnumber"
  [ -f "$DB/serial" ] || echo 01 > "$DB/serial"
}
cert_serial() { openssl x509 -in "$1" -noout -serial | cut -d= -f2 | tr 'a-f' 'A-F'; }
db_register() { # add an existing certificate to the index unless it is already listed
  f="$1"; ser="$(cert_serial "$f")"
  if grep -q "	$ser	" "$DB/index.txt"; then return 0; fi
  exp="$(date -u -d "$(openssl x509 -in "$f" -noout -enddate | cut -d= -f2)" +%y%m%d%H%M%SZ)"
  subj="$(openssl x509 -in "$f" -noout -subject -nameopt compat | sed 's/^subject=//')"
  printf 'V\t%s\t\t%s\tunknown\t%s\n' "$exp" "$ser" "$subj" >> "$DB/index.txt"
}
db_revoked() { grep -q "^R	.*	$1	" "$DB/index.txt"; }
crl_issue() {
  ca_cnf
  extra="-crldays $CRL_DAYS"
  if [ -n "${TETHER_CRL_NEXTUPDATE:-}" ]; then extra="-crl_nextupdate $TETHER_CRL_NEXTUPDATE"; fi
  if [ -n "${TETHER_CRL_LASTUPDATE:-}" ]; then extra="$extra -crl_lastupdate $TETHER_CRL_LASTUPDATE"; fi
  # shellcheck disable=SC2086
  openssl ca -config "$TMP/ca-db.cnf" -gencrl $extra -out "$TMP/ca.crl" 2>/dev/null
  cp "$TMP/ca.crl" "$DIR/.ca.crl.new"; chmod 644 "$DIR/.ca.crl.new"; mv "$DIR/.ca.crl.new" "$DIR/ca.crl"
  echo "created: $DIR/ca.crl ($(openssl crl -in "$DIR/ca.crl" -noout -nextupdate), $(grep -c '^R' "$DB/index.txt" || true) revoked)"
}
crl_status() { # warn about a CRL that is expired or close to it
  nu="$(openssl crl -in "$DIR/ca.crl" -noout -nextupdate | cut -d= -f2)"
  left=$(( $(date -u -d "$nu" +%s) - $(date -u +%s) ))
  if [ "$left" -le 0 ]; then
    echo "WARNING: $DIR/ca.crl has EXPIRED ($nu): verifiers that check it refuse every certificate. Run: gen-pki.sh crl $DIR" >&2
  elif [ "$left" -le 604800 ]; then
    echo "WARNING: $DIR/ca.crl expires within 7 days ($nu): run gen-pki.sh crl $DIR and redistribute it" >&2
  else echo "CRL ok: $DIR/ca.crl (nextUpdate $nu)"; fi
}
need_ca() { if [ ! -s "$DIR/ca.crt" ] || [ ! -s "$DIR/ca.key" ]; then echo "no CA in $DIR (run gen-pki.sh $DIR first)" >&2; exit 1; fi; }
need_role() {
  case "$ROLE" in station|vehicle) ;; *) echo "role must be station or vehicle" >&2; exit 2;; esac
  [ -s "$DIR/$ROLE.crt" ] || { echo "no $DIR/$ROLE.crt" >&2; exit 1; }
}
revoke_role() {
  need_role; db_init; db_register "$DIR/$ROLE.crt"
  ser="$(cert_serial "$DIR/$ROLE.crt")"
  if db_revoked "$ser"; then echo "already revoked: $ROLE serial $ser"; return 0; fi
  ca_cnf
  openssl ca -config "$TMP/ca-db.cnf" -revoke "$DIR/$ROLE.crt" -crl_reason keyCompromise >/dev/null 2>&1 || { echo "openssl could not revoke $ROLE" >&2; exit 1; }
  echo "revoked: $ROLE serial $ser"
}

case "$CMD" in
  crl)     need_ca; db_init
           for r in station vehicle; do if [ -s "$DIR/$r.crt" ]; then db_register "$DIR/$r.crt"; fi; done
           if [ -n "$ROLE" ]; then CRL_DAYS="$ROLE"; fi   # crl <dir> [days]
           crl_issue; exit 0;;
  revoke)  need_ca; revoke_role; crl_issue
           echo "Distribute ca.crl: the station reads it at start (restart it); the vehicle image carries it (rebuild, or replace /data/tether/keys/ca.crl and restart tether-link and tether-video)."
           exit 0;;
  reissue) need_ca; revoke_role
           mkdir -p "$DB/revoked"; cp "$DIR/$ROLE.crt" "$DB/revoked/$ROLE-$(cert_serial "$DIR/$ROLE.crt").crt"
           rm -f "$DIR/$ROLE.crt" "$DIR/$ROLE.key";;   # the old key is dropped; the new pair is made below
esac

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

# ---- CA database and CRL: created for a new PKI, added in place to an older one (certificates and keys stay as they are)
db_init
db_register "$DIR/station.crt"
db_register "$DIR/vehicle.crt"
if [ "$CMD" = reissue ] || [ ! -s "$DIR/ca.crl" ]; then crl_issue; else echo "exists, kept: $DIR/ca.crl"; crl_status; fi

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
echo "  station (node station/server.js --pki $DIR): ca.crt station.crt station.key (and ca.crl, if present)"
echo "  vehicle (build-image.sh copies pki/ to /data/tether/keys): ca.crt ca.crl vehicle.crt vehicle.key esp32.key"
echo "  esp32 firmware: paste into hardware/esp32-rc/config.h"
echo "    #define TETHER_ESP32_KEY \"$(cut -d' ' -f1 "$DIR/esp32.key" | tr -d '\n')\""
echo "Keep ca.key offline in a real deployment. Rebuild the QNX image after creating the PKI."
