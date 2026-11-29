#!/usr/bin/env bash
# The home's own certificate authority, and one certificate per machine component, for mutual TLS
# on the control and evidence links:
#
#   connector  -> controller   wss://controller:3001/ws          (policies, revoke and step-up pushes)
#   cte        -> controller   https://controller:3443/api/ai-decision   (trust decisions)
#   connector  -> cte          https://cte:9000/telemetry, /decide       (telemetry, held packets)
#   twin       -> cte          https://cte:9000/state                    (the home's physical state)
#
# Each certificate's common name is its role (controller, cte, connector, twin); the receiving side
# checks it, so a twin certificate cannot post telemetry and a connector certificate cannot post a
# trust decision. ECDSA P-256, PKCS#8 keys (what Node, rustls and Python all read).
#
#   bash infra/pki/make_home_ca.sh [out_dir]      default: infra/pki/out (git-ignored)
#
# Re-running keeps an existing CA and re-issues the component certificates, so nothing already
# trusting the CA has to change. Delete out_dir to start a new CA.
set -euo pipefail
# Git Bash on Windows rewrites "/O=..." subjects into paths; harmless elsewhere.
export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL="*"

OUT="${1:-$(dirname "$0")/out}"
DAYS_CA=3650
DAYS_LEAF=825
mkdir -p "$OUT"
cd "$OUT"
umask 077

key() { openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1" 2>/dev/null; }

if [ ! -f ca.key ] || [ ! -f ca.crt ]; then
  key ca.key
  openssl req -x509 -new -key ca.key -sha256 -days "$DAYS_CA" -subj "/O=Certus home/CN=Certus home CA" \
    -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" -out ca.crt
  echo "made a new home CA: $OUT/ca.crt"
fi

# leaf <name> <subjectAltName list>
leaf() {
  local name="$1" san="$2"
  key "$name.key"
  openssl req -new -key "$name.key" -subj "/O=Certus home/CN=$name" -out "$name.csr"
  cat > "$name.ext" <<EOF
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth,clientAuth
subjectAltName=$san
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid,issuer
EOF
  openssl x509 -req -in "$name.csr" -CA ca.crt -CAkey ca.key -CAcreateserial -sha256 \
    -days "$DAYS_LEAF" -extfile "$name.ext" -out "$name.crt" 2>/dev/null
  # cert + key in one file, for clients that load an identity from a single PEM (reqwest)
  cat "$name.crt" "$name.key" > "$name.pem"
  rm -f "$name.csr" "$name.ext"
  echo "issued $name"
}

# The addresses each component is reached at: compose service name, its fixed address on the
# compose bridge, and loopback for a component run on the host.
leaf controller "DNS:controller,DNS:localhost,IP:172.28.0.3,IP:127.0.0.1"
leaf cte        "DNS:cte,DNS:localhost,IP:172.28.0.50,IP:127.0.0.1"
leaf connector  "DNS:connector,DNS:localhost,IP:127.0.0.1"
leaf twin       "DNS:backend,DNS:localhost,IP:172.28.0.10,IP:127.0.0.1"
# The operator: the status tool and the measurement scripts read the engine's /stats and /health with it.
leaf operator   "DNS:localhost,IP:127.0.0.1"

chmod 600 ./*.key ./*.pem
chmod 644 ./*.crt
echo "certificates in $OUT; keep ca.key off the gateway once everything is issued"
