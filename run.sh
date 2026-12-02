#!/usr/bin/env bash
# Certus on Docker: one entry point. Run inside WSL or Linux, from the repository folder.
# Steps, order and the manual version: docs/RUN.md
#
# Start and stop
#   bash run.sh setup       first time on a machine: keys, images, admin, demo data
#   bash run.sh up          start everything except the client
#   bash run.sh client      the real client in this WSL (own terminal, needs sudo and Rust)
#   bash run.sh status      every service: up or down, and how to fix it
#   bash run.sh twin3d      rebuild and restart the 3D digital twin (http://localhost:8090)
#   bash run.sh dashboard   the same on a live page: http://localhost:19100
#   bash run.sh stop        stop the client and every container (data is kept)
#   bash run.sh reset       delete the demo data and start again from nothing (asks first)
# Demonstration
#   bash run.sh home        resident is home: motion detected, alarm disarmed
#   bash run.sh away        nobody home: no motion, alarm armed
#   bash run.sh request     remote user reads the twin through the tunnel
#   bash run.sh open        remote user unlocks the front door through the tunnel
#   bash run.sh blocked     port 9000 on the same resource (not allowed by policy)
#   bash run.sh ping        ICMP to the twin through the tunnel
#   bash run.sh policy-off  delete the resident's policy (traffic is dropped)
#   bash run.sh policy-on   create it again
#   bash run.sh segment on|off  one twin address and resource per operation class (lock, alarm, light,
#                           status reads); off = the single front-door-lock resource of the paper
#   bash run.sh feed        live MQTT feed inside the home (second terminal)
#   bash run.sh sensors COM7  the real ESP32 over USB -> the twin (own terminal; COM port from Device Manager)
#   bash run.sh firmware COM5  flash the board's Ascon firmware (sealed readings); then
#                           bash run.sh sensors COM5 --auth-mode ascon
#   bash run.sh engine      engine counters and its latest decisions from the audit log
#   bash run.sh restore     Restore Access for the client device
#   bash run.sh tour        the whole story, one step at a time
#   bash run.sh e2e         check every hop of the architecture diagram, with evidence (client signed in;
#                           for the hardware hops also: bash run.sh sensors COMx)
#   bash run.sh as EMAIL    sign that person in on their own device and show what they can reach
#   bash run.sh devices     the lab home's people (2 residents, a guest), each on their own device
#   bash run.sh collect     guided data-collection sessions: bash run.sh collect plan
#   bash run.sh compare [N-BaIoT folder] [--quick]  other detectors vs the engine, 1 core / 512 MB
#   bash run.sh users       two people, one home: the admin adds a guest with a first password and
#                           view-only access, then disables and removes it (client signed in)
# Maintenance
#   bash run.sh gateway     start the gateway after pasting its tokens from the console
#   bash run.sh reconnect   restart gateway and client in the right order
#   bash run.sh password    set a new console password for the admin
#   bash run.sh docker-client  sign in a client container instead of the WSL client (no sudo)
#   bash run.sh dc ...      any docker compose command on this stack, e.g. dc logs -f cte
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEMO="$ROOT/infra/demo"
cd "$ROOT/infra" || exit 1

ENV_FILE="$ROOT/infra/.env"              # this machine's run configuration (git-ignored)
load_env() {                             # a value already set in the shell wins, as in docker compose
  [ -f "$ENV_FILE" ] || return 0
  while IFS='=' read -r k v; do
    case "$k" in ''|\#*) continue ;; esac
    [ -n "${!k+x}" ] || export "$k=$v"
  done < "$ENV_FILE"
}
set_env() {                              # set_env KEY VALUE: save to infra/.env and use it now
  grep -v "^$1=" "$ENV_FILE" > "$ENV_FILE.tmp"; echo "$1=$2" >> "$ENV_FILE.tmp"; mv "$ENV_FILE.tmp" "$ENV_FILE"
  export "$1=$2"
}
load_env

# SECT_COMPOSE_EXTRA adds one more compose file, relative to infra/ (e.g. demo/cloud.yml on a VM)
# SECT_SECURE=1 (bash run.sh secure on) adds mutual TLS and signed sensor readings: infra/secure/
SECURE_FILE=""; [ "${SECT_SECURE:-0}" = 1 ] && SECURE_FILE=":secure/docker-compose.secure.yml"
export COMPOSE_FILE="docker-compose.yml:demo/docker-compose.demo.yml${SECURE_FILE}${SECT_COMPOSE_EXTRA:+:$SECT_COMPOSE_EXTRA}"
export COMPOSE_PROJECT_NAME=certus
export SECT_BACKEND_PORT="${SECT_BACKEND_PORT:-8000}"
export SECT_CTE_PORT="${SECT_CTE_PORT:-19000}"
export SECT_TWIN3D_PORT="${SECT_TWIN3D_PORT:-8090}"
docker buildx version >/dev/null 2>&1 || export DOCKER_BUILDKIT=0   # classic builder if buildx is missing

CTRL_ENV="$ROOT/sect/controller/.env.local"
CONN_ENV="$DEMO/.connector.env"          # gateway tokens from the console (git-ignored)
ADMIN_FILE="$DEMO/.demo_admin"           # console admin for this machine (git-ignored)
touch "$CONN_ENV"
CONSOLE=http://localhost:3000
TWIN=172.28.0.10                         # the twin API and the lock: resource front-door-lock, TCP 8000
# With bash run.sh segment on (TWIN_OP_ENDPOINTS set) each class of operation has its own twin address.
if [ -n "${TWIN_OP_ENDPOINTS:-}" ]; then LOCK_ADDR=172.28.0.21 LIGHT_ADDR=172.28.0.23 READ_ADDR=172.28.0.24
else LOCK_ADDR=$TWIN LIGHT_ADDR=$TWIN READ_ADDR=$TWIN; fi
VIEW=172.28.0.11; VIEW_NAME=home-view    # the 3D twin: its own resource, TCP 8090
PKI="$ROOT/infra/pki/out"
ENGINE="http://localhost:$SECT_CTE_PORT"
# In secure mode the engine answers only home certificates; run.sh reads it as the operator.
[ "${SECT_SECURE:-0}" = 1 ] && ENGINE="https://localhost:$SECT_CTE_PORT"
ecurl() {
  if [ "${SECT_SECURE:-0}" = 1 ]; then curl -s --cacert "$PKI/ca.crt" --cert "$PKI/operator.crt" --key "$PKI/operator.key" "$@"
  else curl -s "$@"; fi
}
NET_NAME=home; GW_NAME=home-gateway; RES_NAME=front-door-lock; POL_NAME=resident-can-open-front-door

B=$'\e[1m'; G=$'\e[32m'; R=$'\e[31m'; C=$'\e[36m'; D=$'\e[2m'; N=$'\e[0m'
say()  { printf "\n${C}${B}== %s${N}\n" "$*"; }
note() { printf "${D}%s${N}\n" "$*"; }
ok()   { printf "${G}${B}%s${N}\n" "$*"; }
bad()  { printf "${R}${B}%s${N}\n" "$*"; }
check() { if [ "$1" = 0 ]; then ok "  PASS  $2"; pass=$((pass+1)); else bad "  FAIL  $2"; fail=$((fail+1)); fi; }  # check $? "what"
die()  { bad "$*"; exit 1; }

dc() { docker compose --profile connector --profile client "$@"; }
jget() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1], {}, {'d': d}))" "$1"; }
admin() { [ -f "$ADMIN_FILE" ] && sed -n "${1}p" "$ADMIN_FILE"; }   # 1 = email, 2 = password

keys_complete() {
  local f
  for f in sect/controller/.env.local sect/relay-server/.env.local sect/relay-server/server.crt \
           sect/relay-server/server.key sect/relay-server/private_key.pem sect/relay-server/public_key.pem \
           sect/connector/.env.local sect/connector/public_key.pem sect/client/.env.local sect/client/public_key.pem; do
    [ -f "$ROOT/$f" ] || return 1
  done
  grep -qE '^RELAY_CERT_SHA256=[0-9a-f]{64}' "$ROOT/sect/client/.env.local"
}

need_docker() {
  command -v docker >/dev/null || die "Docker is not installed (README.md, Prerequisites)"
  docker info >/dev/null 2>&1 || die "Docker is not running: sudo systemctl start docker  (or: sudo service docker start)"
  docker compose version >/dev/null 2>&1 || die "The docker compose plugin is missing (README.md, Prerequisites)"
  command -v python3 >/dev/null || die "python3 is needed for this script"
}
need_setup() { [ -s "$ADMIN_FILE" ] && [ -f "$CTRL_ENV" ] || die "Run setup first: bash run.sh setup"; }
need_ports() {  # say which port is taken before compose fails half way
  local p busy=""
  [ -n "$(docker compose ps -q --status running 2>/dev/null)" ] && return 0   # our own stack holds them
  for p in 3000 3001 "$SECT_BACKEND_PORT" "$SECT_CTE_PORT" "$SECT_TWIN3D_PORT" 27017 2379 8081 8002; do
    ss -ltnH "sport = :$p" 2>/dev/null | grep -q . && busy="$busy $p"
  done
  [ -z "$busy" ] && return 0
  busy="${busy# }"
  die "Port(s) $busy already in use. See what holds them: sudo ss -ltnp | grep -E ':(${busy// /|})\b'
The twin and engine ports can be changed in infra/.env (SECT_BACKEND_PORT, SECT_CTE_PORT). Stop anything else that holds a port."
}

wait_console() {
  printf "  waiting for the console"
  for _ in $(seq 1 90); do curl -s -o /dev/null "$CONSOLE/api/auth/csrf" && { echo " up"; return 0; }; printf "."; sleep 2; done
  echo; die "Console did not come up: docker compose logs controller"
}

JAR="$DEMO/.cookies"
login() {
  local email pass csrf
  email="$(admin 1)"; pass="$(admin 2)"
  [ -n "$email" ] || die "No admin saved. Run: bash run.sh setup"
  rm -f "$JAR"
  csrf=$(curl -s -c "$JAR" -b "$JAR" "$CONSOLE/api/auth/csrf" | jget 'd["csrfToken"]') || return 1
  curl -s -o /dev/null -c "$JAR" -b "$JAR" -X POST "$CONSOLE/api/auth/callback/credentials" \
    --data-urlencode "csrfToken=$csrf" --data-urlencode "email=$email" \
    --data-urlencode "password=$pass" --data-urlencode "json=true"
  grep -q "session-token" "$JAR" || die "Console sign-in failed for $email"
}
api() { curl -s -b "$JAR" -H 'Content-Type: application/json' "$@"; }   # api [-X METHOD -d JSON] URL

# The 3D twin's two tokens: admin edits the home in its UI, ingest posts readings over HTTP.
twin3d_tokens() {
  [ -n "${TWIN_ADMIN_TOKEN:-}" ] || { set_env TWIN_ADMIN_TOKEN "$(openssl rand -hex 24)"; note "  added TWIN_ADMIN_TOKEN to infra/.env"; }
  [ -n "${TWIN_INGEST_TOKEN:-}" ] || { set_env TWIN_INGEST_TOKEN "$(openssl rand -hex 24)"; note "  added TWIN_INGEST_TOKEN to infra/.env"; }
}
res_id() { api "$CONSOLE/api/resource" | jget "next((r['_id'] for r in d.get('resources',[]) if r['name']=='$1'), '')"; }
# The 3D twin is its own resource (home-view, $VIEW TCP 8090), so a policy can let someone view the
# home without the lock. Safe to run again; it also moves an older setup (8090 on the lock) to this.
home_view() {
  login
  local res net view pol
  res=$(res_id "$RES_NAME"); [ -n "$res" ] || return 0
  api "$CONSOLE/api/resource" | python3 -c "
import json, sys
r = next((r for r in json.load(sys.stdin).get('resources', []) if r['name'] == '$RES_NAME'), None)
if r and '8090' in r.get('tcpPorts', []):
    r['tcpPorts'] = [p for p in r['tcpPorts'] if p != '8090']; print(json.dumps(r))" > "$DEMO/.res.json"
  [ -s "$DEMO/.res.json" ] && api -o /dev/null -X PUT -d @"$DEMO/.res.json" "$CONSOLE/api/resource" \
    && note "  resource  $RES_NAME  now TCP 8000 only (the 3D view is $VIEW_NAME)"
  rm -f "$DEMO/.res.json"
  view=$(res_id "$VIEW_NAME")
  if [ -z "$view" ]; then
    net=$(api "$CONSOLE/api/resource" | jget "next(r['networkId'] for r in d['resources'] if r['_id']=='$res')")
    view=$(api -X POST -d "{\"name\":\"$VIEW_NAME\",\"address\":\"$VIEW\",\"alias\":\"\",\"networkId\":\"$net\",\"tcpStatus\":\"custom\",\"udpStatus\":\"blocked\",\"icmpStatus\":\"allowed\",\"tcpPorts\":[\"8090\"],\"udpPorts\":[]}" "$CONSOLE/api/resource" | jget 'd["resource"]["_id"]')
    note "  resource  $VIEW_NAME  $view  ($VIEW, TCP 8090: the 3D twin)"
  fi
  pol=$(policy_id); [ -n "$pol" ] || return 0      # the resident may use both
  api "$CONSOLE/api/policy" | python3 -c "
import json, sys
p = next(p for p in json.load(sys.stdin)['policies'] if p['_id'] == '$pol')
if '$view' not in p['resourceIds']:
    p['resourceIds'].append('$view'); print(json.dumps({k: p.get(k, '') for k in ('name', 'description', 'type', 'ids', 'resourceIds')}))" > "$DEMO/.pol.json"
  [ -s "$DEMO/.pol.json" ] && api -o /dev/null -X PUT -d @"$DEMO/.pol.json" "$CONSOLE/api/policy/$pol" \
    && note "  policy    $POL_NAME  now also allows $VIEW_NAME"
  rm -f "$DEMO/.pol.json"
}
cmd_twin3d() {
  twin3d_tokens
  dc build twin3d && dc up -d twin3d || die "3D twin did not start"
  ok "3D twin: http://localhost:$SECT_TWIN3D_PORT  (admin token for editing: TWIN_ADMIN_TOKEN in infra/.env)"
}

# ---------------------------------------------------------------------------------- setup
cmd_setup() {
  need_docker
  say "1/7 Keys and settings"
  [ -f "$ENV_FILE" ] || { cp "$ROOT/infra/.env.example" "$ENV_FILE"; note "  wrote infra/.env"; }
  load_env; SECT_BACKEND_PORT="$(grep '^SECT_BACKEND_PORT=' "$ENV_FILE" | cut -d= -f2-)"; SECT_CTE_PORT="$(grep '^SECT_CTE_PORT=' "$ENV_FILE" | cut -d= -f2-)"
  need_ports
  if keys_complete; then note "  keep existing keys"; else
    # All keys are made together. Tokens signed by older keys stop working, so a new gateway is created below.
    bash "$ROOT/scripts/gen-keys.sh" --force; : > "$CONN_ENV"
  fi
  [ -n "${CTE_SHARED_SECRET:-}" ] || { set_env CTE_SHARED_SECRET "$(openssl rand -hex 24)"; note "  added CTE_SHARED_SECRET to infra/.env"; }
  twin3d_tokens

  say "2/7 Console administrator for this machine"
  if [ ! -s "$ADMIN_FILE" ]; then
    read -r -p "  admin e-mail [admin@certus.local]: " email; email="${email:-admin@certus.local}"
    while :; do read -r -s -p "  admin password (8+ characters): " pass; echo; [ "${#pass}" -ge 8 ] && break; echo "  too short"; done
    printf '%s\n%s\n' "$email" "$pass" > "$ADMIN_FILE"; chmod 600 "$ADMIN_FILE"
  else note "  using the admin saved in infra/demo/.demo_admin ($(admin 1))"; fi

  say "3/7 Building images (10 to 20 minutes the first time)"
  # One retry: a download during a parallel build can fail
  dc build controller relay backend twin3d cte connector client || dc build controller relay backend twin3d cte connector client || die "build failed"
  docker pull -q curlimages/curl >/dev/null

  say "4/7 Starting etcd, MongoDB, console, relay, digital twin, trust engine"
  dc up -d etcd mongo controller relay backend twin3d cte || die "start failed"
  wait_console
  dc exec -T controller node scripts/seed-admin.js "$(admin 1)" "$(admin 2)" || die "could not create the admin"

  say "5/7 Demo data: network, gateway, resource (the twin), policy"
  login
  local net gw res pol
  net=$(api "$CONSOLE/api/network" | jget "next((n['_id'] for n in d.get('networks',[]) if n['name']=='$NET_NAME'), '')")
  [ -n "$net" ] || net=$(api -X POST -d "{\"name\":\"$NET_NAME\",\"location\":\"lab\"}" "$CONSOLE/api/network" | jget 'd["network"]["_id"]')
  note "  network   $NET_NAME  $net"
  gw=$(api "$CONSOLE/api/connector" | jget "next((c['_id'] for c in d.get('connectors',[]) if c['name']=='$GW_NAME'), '')")
  if [ -z "$gw" ] || ! grep -q '^ACCESS_TOKEN=.' "$CONN_ENV"; then
    [ -n "$gw" ] && GW_NAME="$GW_NAME-$(date +%s)"
    api -X POST -d "{\"name\":\"$GW_NAME\",\"networkId\":\"$net\",\"status\":true}" "$CONSOLE/api/connector" > "$DEMO/.gw.json"
    python3 - "$DEMO/.gw.json" "$CONN_ENV" <<'PY'
import json, sys
g = json.load(open(sys.argv[1]))
open(sys.argv[2], "w").write(f"ACCESS_TOKEN={g['accessToken']}\nREFRESH_TOKEN={g['refreshToken']}\nCONNECTOR_IP={g['ip']}\n")
PY
    rm -f "$DEMO/.gw.json"; note "  gateway   $GW_NAME  (tokens saved to infra/demo/.connector.env)"
  else note "  gateway   $GW_NAME  $gw"; fi
  res=$(api "$CONSOLE/api/resource" | jget "next((r['_id'] for r in d.get('resources',[]) if r['name']=='$RES_NAME'), '')")
  [ -n "$res" ] || res=$(api -X POST -d "{\"name\":\"$RES_NAME\",\"address\":\"$TWIN\",\"alias\":\"\",\"networkId\":\"$net\",\"tcpStatus\":\"custom\",\"udpStatus\":\"blocked\",\"icmpStatus\":\"allowed\",\"tcpPorts\":[\"8000\"],\"udpPorts\":[],\"hold\":true}" "$CONSOLE/api/resource" | jget 'd["resource"]["_id"]')
  note "  resource  $RES_NAME  $res  ($TWIN, TCP 8000 only)"
  pol=$(ensure_policy "$res")
  note "  policy    $POL_NAME  $pol"
  home_view
  set_env CTE_UNLOCK_RESOURCES "$res"

  say "6/7 Trust engine pointed at the lock, then gateway and client"
  dc up -d cte >/dev/null
  cmd_reconnect

  say "7/7 Database viewers"
  docker compose --profile ui up -d mongo-express etcd-workbench >/dev/null
  cmd_home
  cmd_status
  ok "Setup done. Next time: bash run.sh up"
}

# ------------------------------------------------------------------------------- running
cmd_up() {
  need_docker; need_setup; need_ports
  say "etcd, MongoDB, console, relay, digital twin, trust engine"
  twin3d_tokens
  dc up -d etcd mongo controller relay backend twin3d cte >/dev/null || die "start failed"
  wait_console
  home_view
  docker compose --profile ui up -d mongo-express etcd-workbench >/dev/null
  cmd_reconnect
  cmd_home
  cmd_status
}

cmd_docker_client() {
  local email ch tok cid
  email="$(admin 1)"
  for i in $(seq 1 12); do
    # Only this start's log lines count: an older challenge in the log makes the console's
    # token fail with "Invalid code verifier". After a reboot the client can take a while
    # to print its challenge, so wait for it instead of sleeping a fixed time.
    since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    dc up -d client >/dev/null 2>&1
    ch=""
    for _ in $(seq 1 45); do
      ch=$(dc logs --since "$since" client 2>&1 | grep -oE "challenge=[A-Za-z0-9_-]+" | tail -1 | cut -d= -f2)
      [ -n "$ch" ] && break; sleep 1
    done
    if [ -n "$ch" ]; then
      tok=$(dc exec -T controller node mint_client_token.js "$email" "$ch" 2>/dev/null)
      cid=$(dc ps -q client)
      [ -n "$cid" ] && [ -n "$tok" ] && docker run --rm --network "container:$cid" curlimages/curl -s -X POST \
        -H "Content-Type: application/json" -d "$tok" http://127.0.0.1:8080/callback >/dev/null 2>&1
      for _ in $(seq 1 20); do
        dc logs --since "$since" client 2>&1 | grep -q 'Handshake response: {"status":"success"}' \
          && { ok "  client signed in (attempt $i)"; return 0; }
        sleep 1
      done
    fi
    note "  attempt $i: not signed in yet ($(dc logs --since "$since" client 2>&1 | grep -oE 'Handshake failed: [^"]+|Invalid code verifier' | tail -1)), retrying"
    dc stop client >/dev/null 2>&1; sleep 8
  done
  bad "client could not sign in: docker compose logs client"; return 1
}

cmd_reconnect() {
  say "Gateway, then client (the relay must drop their old connections first)"
  dc stop client connector >/dev/null 2>&1
  sleep 12
  dc up -d connector >/dev/null || die "gateway did not start"
  sleep 10
  if [ "${SECT_CLIENT:-docker}" = wsl ] || host_client; then
    note "  (re)start the client in its own terminal: bash run.sh client"
  else
    cmd_docker_client
  fi
}

cmd_gateway() {
  need_docker; need_setup
  grep -q '^ACCESS_TOKEN=.' "$CONN_ENV" || die "No tokens in infra/demo/.connector.env. Create a connector in the console and paste them (docs/RUN.md)"
  dc up -d connector >/dev/null || die "gateway did not start"
  ok "Gateway started. Check it with: bash run.sh status"
}

cmd_client() {
  local target="$HOME/.cache/sect-client-target"
  dc stop client >/dev/null 2>&1        # same device identity; only one client may hold it
  say "Building the client for this WSL (first time takes a few minutes)"
  (cd "$ROOT/sect/client" && CARGO_TARGET_DIR="$target" cargo build --release) || die "cargo build failed (Rust: https://rustup.rs)"
  say "Starting the client as root (it creates the secttun interface)"
  note "  open the printed http://localhost:3000/profile?challenge=... link in the browser and sign in as $(admin 1)"
  note "  then, in another terminal: ping -I secttun $READ_ADDR   or   bash run.sh request"
  # SECT_SERVER=<address> points the client at a console and relay on another machine (cloud VM)
  local ws="ws://127.0.0.1:3001/ws" console="localhost:3000" relay="127.0.0.1:4242"
  [ -n "${SECT_SERVER:-}" ] && { ws="ws://$SECT_SERVER:3001/ws"; console="$SECT_SERVER:3000"; relay="$SECT_SERVER:4242"; }
  [ "${SECT_SECURE:-0}" = 1 ] && ws="${ws/ws:\/\//wss://}"   # the console's WebSocket is TLS in secure mode
  cd "$ROOT/sect/client" && exec sudo env CONTROLLER_WS_URL="$ws" CERTUS_TLS_CA="$PKI/ca.crt" \
    CONTROLLER_SERVER="$console" RELAY_SERVER="$relay" "$target/release/client"
}

cmd_secure() {  # secure on|off: mutual TLS on the machine links and signed sensor readings (infra/secure/)
  case "${1:-}" in
    on)
      command -v openssl >/dev/null || die "secure mode needs openssl"
      say "Issuing the home certificates (infra/pki/out, kept between runs)"
      bash "$ROOT/infra/pki/make_home_ca.sh" "$PKI" || die "certificate issue failed"
      [ -n "${SENSOR_HMAC_KEY:-}" ] || set_env SENSOR_HMAC_KEY "$(openssl rand -hex 32)"
      set_env SECT_SECURE 1
      ok "Secure mode on. Restart to apply: bash run.sh up"
      note "  the sensor bridge needs the same key: SENSOR_HMAC_KEY from infra/.env"
      note "  the engine dashboard now needs the operator certificate: $PKI/operator.pem" ;;
    off)
      set_env SECT_SECURE 0
      ok "Secure mode off (certificates and key kept). Restart to apply: bash run.sh up" ;;
    *) die "usage: bash run.sh secure on|off" ;;
  esac
}

cmd_status()    { python3 "$ROOT/infra/status/status.py" --once; }
cmd_dashboard() { exec python3 "$ROOT/infra/status/status.py"; }

host_client() { ip link show secttun >/dev/null 2>&1; }   # the real client runs in this WSL
client_container() {
  local cid; cid=$(dc ps -q --status running client 2>/dev/null)
  [ -n "$cid" ] || { bad "No client is running. Start it in its own terminal: bash run.sh client" >&2; return 1; }
  echo "$cid"
}
tunnel() {
  if host_client; then curl -s -m 6 --interface secttun "$@"
  else local cid; cid=$(client_container) || exit 1
    docker run --rm --network "container:$cid" curlimages/curl -s -m 6 --interface secttun "$@"; fi
}
cmd_ping() {
  say "ICMP to the twin through the tunnel"
  if host_client; then ping -c 4 -W 2 -I secttun "$READ_ADDR"
  else local cid; cid=$(client_container) || exit 1
    docker run --rm --network "container:$cid" alpine ping -c 4 -W 2 -I secttun "$READ_ADDR"; fi
}

policy_id() {  # the first API call after a quiet period can come back empty, so retry
  local out
  for _ in 1 2 3 4 5; do
    out=$(api "$CONSOLE/api/policy" 2>/dev/null) && [ -n "$out" ] && \
      { echo "$out" | jget "next((p['_id'] for p in d.get('policies',[]) if p['name']=='$POL_NAME'), '')"; return; }
    sleep 2
  done
}
ensure_policy() {  # ensure_policy <resource id>...  -> prints the policy id
  local pol ids; pol=$(policy_id)
  ids=$(printf '"%s",' "$@"); ids="[${ids%,}]"
  [ -n "$pol" ] || pol=$(api -X POST -d "{\"name\":\"$POL_NAME\",\"description\":\"Resident may open the front door\",\"type\":\"user\",\"ids\":[\"$(admin 1)\"],\"resourceIds\":$ids}" "$CONSOLE/api/policy" | jget 'd["policy"]["_id"]')
  echo "$pol"
}
cmd_policy_off() {
  say "Delete policy $POL_NAME (same as deleting it in the console)"
  login
  local id code; id=$(policy_id)
  [ -n "$id" ] || { note "  already deleted"; return 0; }
  code=$(api -o /dev/null -w '%{http_code}' -X DELETE "$CONSOLE/api/policy/$id")
  [[ "$code" == "200" ]] && ok "policy deleted: the gateway now drops this user's traffic to the lock" || bad "delete failed (HTTP $code)"
}
cmd_policy_on() {
  say "Create policy $POL_NAME again"
  login
  local ids="$CTE_UNLOCK_RESOURCES"
  [ -n "${TWIN_OP_ENDPOINTS:-}" ] && ids=$(seg_ids)     # segmented: every scoped resource, not only the lock
  # shellcheck disable=SC2086  # one argument per resource id
  ok "policy $(ensure_policy $ids) in place"
  home_view
}

# Operation-scoped resources: the twin gets one address per class of operation (its op_scope.py serves
# only that class on each), and each address is its own console resource. The lock's commands are then
# held and judged as unlocks, while status reads and light commands are not. "off" restores the paper's
# layout: one resource, front-door-lock at 172.28.0.10.
SEG_ENDPOINTS="172.28.0.21=lock,172.28.0.22=alarm,172.28.0.23=light,172.28.0.24=read"
# name:address:held:ICMP (ping goes to the status address)
SEG_RESOURCES="door-lock-actuate:172.28.0.21:true:blocked alarm-actuate:172.28.0.22:true:blocked light-actuate:172.28.0.23:false:blocked twin-status-read:172.28.0.24:false:allowed"
seg_ids() { local spec; for spec in $SEG_RESOURCES; do res_id "${spec%%:*}"; done | tr '\n' ' '; }
cmd_segment() {
  case "${1:-}" in on|off) ;; *) die "usage: bash run.sh segment on|off" ;; esac
  login
  local pol net legacy keep="" lock="" from to spec name addr hold icmp id body
  pol=$(policy_id); [ -n "$pol" ] || die "no policy $POL_NAME yet: bash run.sh setup"
  legacy=$(res_id "$RES_NAME")
  if [ "$1" = on ]; then
    say "Operation-scoped resources on the twin"
    net=$(api "$CONSOLE/api/network" | jget "next((n['_id'] for n in d.get('networks',[]) if n['name']=='$NET_NAME'), '')")
    for spec in $SEG_RESOURCES; do
      IFS=: read -r name addr hold icmp <<<"$spec"
      id=$(res_id "$name")
      [ -n "$id" ] || id=$(api -X POST -d "{\"name\":\"$name\",\"address\":\"$addr\",\"alias\":\"\",\"networkId\":\"$net\",\"tcpStatus\":\"custom\",\"udpStatus\":\"blocked\",\"icmpStatus\":\"$icmp\",\"tcpPorts\":[\"8000\"],\"udpPorts\":[],\"hold\":$hold}" "$CONSOLE/api/resource" | jget 'd["resource"]["_id"]')
      [ -n "$id" ] || die "could not create resource $name"
      note "  resource  $name  $id  ($addr, TCP 8000, held: $hold)"
      keep="$keep $id"; [ "$name" = door-lock-actuate ] && lock=$id
    done
    set_env TWIN_OP_ENDPOINTS "$SEG_ENDPOINTS"; set_env CTE_UNLOCK_RESOURCES "$lock"
    from="$legacy"; to="$keep"
  else
    say "One resource for the twin again ($RES_NAME, $TWIN)"
    [ -n "$legacy" ] || die "resource $RES_NAME not found"
    set_env TWIN_OP_ENDPOINTS ""; set_env CTE_UNLOCK_RESOURCES "$legacy"
    from="$(seg_ids)"; to="$legacy"
  fi
  # Every policy that names the twin moves with it: with segments on no account keeps a way round the
  # scoped addresses through 172.28.0.10, and with them off none keeps addresses that no longer serve.
  api "$CONSOLE/api/policy" | python3 -c "
import json, sys
src, dst = set('$from'.split()), '$to'.split()
for p in json.load(sys.stdin)['policies']:
    rids = [str(r) for r in p.get('resourceIds', [])]
    if not src & set(rids):
        continue
    p['resourceIds'] = [r for r in rids if r not in src] + [r for r in dst if r not in rids]
    print(p['_id'], json.dumps({k: p.get(k, '') for k in ('name', 'description', 'type', 'ids', 'resourceIds')}))" |
  while read -r id body; do
    api -o /dev/null -X PUT -d "$body" "$CONSOLE/api/policy/$id"
    note "  policy    $(echo "$body" | jget 'd["name"]')  now names the $( [ "$1" = on ] && echo scoped resources || echo "$RES_NAME resource")"
  done
  dc up -d backend cte >/dev/null || die "twin or engine did not restart"
  note "  twin restarted: its state is new, so set home/away (and the alarm) before testing"
  cmd_reconnect
}

sensor() {  # sensor <type> <value>: one reading on the broker, signed when the twin has SENSOR_HMAC_KEY
  dc exec -T backend sh -c 'mosquitto_pub -t home/sensor/data -m "$(python -m backend.sensor_auth sign "$0" "$1")"' "$1" "$2"
}
# The local panel talks to the twin inside its own container. Going through the published port
# would follow the WSL client's route into the tunnel, so a revoked device would block the panel.
twin() {  # twin GET <path> | twin POST <path> <json>
  dc exec -T backend python -c 'import sys, urllib.request as u
r = u.Request("http://127.0.0.1:8000" + sys.argv[2], data=sys.argv[3].encode() if len(sys.argv) > 3 else None,
              headers={"Content-Type": "application/json"}, method=sys.argv[1])
print(u.urlopen(r, timeout=5).read().decode())' "$@"
}
panel()  { twin POST /api/command "{\"device\":\"$1\",\"action\":\"$2\"}" >/dev/null; }
show_twin() { sleep 2; printf "twin sensors: "; twin GET /api/sensors; printf "twin devices: "; twin GET /api/devices; }

cmd_home() { say "Resident is home: motion detected, alarm disarmed"; sensor motion 1; sensor temperature 24.5; sensor contact 0; panel alarm disarmed; show_twin; }
cmd_away() { say "Nobody home: no motion, alarm armed"; sensor motion 0; panel alarm armed; show_twin; }

cmd_request() {
  say "Remote user reads the twin through the tunnel"
  local out; out=$(tunnel -w ' HTTP %{http_code} in %{time_total}s' "http://$READ_ADDR:8000/") || true
  [[ "$out" == *"HTTP 200"* ]] && ok "$out" || bad "no answer: dropped at the gateway"
}

cmd_open() {
  say "Remote user unlocks the front door through the tunnel"
  local out
  for i in 1 2 3; do
    out=$(tunnel -o /dev/null -w 'HTTP %{http_code}' -X POST -H 'Content-Type: application/json' \
          -d '{"device":"lock","action":"unlock"}' "http://$LOCK_ADDR:8000/api/command") || true
    [[ "$out" == "HTTP 200" ]] && ok "attempt $i: HTTP 200, the unlock command reached the twin" \
                               || bad "attempt $i: no answer, dropped at the gateway"
    sleep 2
  done
  dc logs --since 15s connector 2>&1 | grep -m1 "REVOKED" | sed 's/^.*\[CONNECTOR\]/gateway:/' || true
}

cmd_blocked() {
  say "Port 9000 on the same resource: the policy allows only 8000"
  local out; out=$(tunnel -o /dev/null -w 'HTTP %{http_code}' "http://$LOCK_ADDR:9000/") || true
  [[ "$out" == "HTTP 000" || -z "$out" ]] && ok "dropped at the gateway, as expected" || bad "unexpected: $out"
}

# WSL cannot see USB ports, so the bridge runs in Windows Python (WSL interop); on Linux or a Pi, python3.
cmd_sensors() {
  local port="${1:-}" py="python3" script="$ROOT/digital-twin/backend/sensor_bridge.py"; shift || true
  [ -n "$port" ] || die "Which port? Windows: Device Manager, Ports (COM & LPT), e.g. bash run.sh sensors COM7. Linux: /dev/ttyUSB0"
  if command -v python.exe >/dev/null; then py="python.exe"; script="$(wslpath -w "$script")"; fi
  "$py" -c "import serial" 2>/dev/null || { note "Installing pyserial for $py"; "$py" -m pip install -q pyserial || die "pip install pyserial failed"; }
  # Secure mode: the bridge signs every reading with the twin's key. A Windows python.exe sees a WSL
  # variable only if WSLENV names it.
  if [ "${SECT_SECURE:-0}" = 1 ]; then
    [ -n "${SENSOR_HMAC_KEY:-}" ] || die "secure mode is on but SENSOR_HMAC_KEY is empty: bash run.sh secure on"
    export SENSOR_HMAC_KEY WSLENV="${WSLENV:+$WSLENV:}SENSOR_HMAC_KEY"
  fi
  # To the home's MQTT broker (home/sensor/data), as in the diagram: both twins subscribe to it.
  # Piped in through the twin's container, not over the network: with the client running in this
  # WSL, the home's addresses (the broker's too) are routed into the tunnel, which only allows the
  # resources' ports. Readings print here (stderr); the messages go down the pipe.
  # --auth-mode ascon: the board seals its lines itself (bash run.sh firmware); they go unread to
  # home/sensor/ascon, and the twin verifies them.
  local topic=home/sensor/data; [[ " $* " == *" --auth-mode ascon "* ]] && topic=home/sensor/ascon
  say "ESP32 on $port -> MQTT $topic -> digital twin and 3D twin (Ctrl+C to stop)"
  "$py" -u "$script" --port "$port" --sink stdout "$@" | dc exec -T backend mosquitto_pub -l -t "$topic"
}

# The board's Ascon firmware (firmware/esp32_ascon_sensors): the key from infra/.env (made once), built in,
# compiled and flashed with arduino-cli, then the twin restarted with the same key. On WSL set
# ARDUINO_CLI to the Windows arduino-cli.exe, since only Windows sees the COM port.
cmd_firmware() {
  local port="${1:-}" cli="${ARDUINO_CLI:-arduino-cli}" sketch="$ROOT/firmware/esp32_ascon_sensors" board="${SENSOR_BOARD_ID:-esp32-01}"
  [ -n "$port" ] || die "Which port? bash run.sh firmware COM5 (Windows) or /dev/ttyUSB0"
  [ "${#board}" = 8 ] || die "SENSOR_BOARD_ID must be exactly 8 characters"
  [ -n "${SENSOR_ASCON_KEY:-}" ] || { set_env SENSOR_ASCON_KEY "$(openssl rand -hex 16)"; note "  added SENSOR_ASCON_KEY to infra/.env"; }
  printf '#pragma once\nstatic const unsigned char ASCON_KEY[16] = {%s};\n#define BOARD_ID "%s"\n' \
    "$(echo "$SENSOR_ASCON_KEY" | sed 's/../0x&, /g; s/, $//')" "$board" > "$sketch/ascon_key.h"
  [[ "$cli" == *.exe ]] && sketch="$(wslpath -w "$sketch")"
  "$cli" compile --fqbn esp32:esp32:esp32 --upload -p "$port" "$sketch" || die "compile or upload failed"
  dc up -d backend >/dev/null || die "the twin did not restart"
  ok "flashed; the twin has the key. Forward the board: bash run.sh sensors $port --auth-mode ascon"
}

# Stops a test early when the client is already revoked: nothing could pass, so say why.
not_revoked() {
  local out; out=$(dc exec -T mongo mongosh --quiet sect --eval "printjson(db.devices.findOne({deviceId:'$1'})?.isRevoked)")
  [ "$out" = true ] || return 0
  bad "The client $1 is already revoked, so nothing can pass. The engine's last reason:"
  dc exec -T mongo mongosh --quiet sect --eval "print(db.auditlogs.find({action:'cte.decision'}).sort({_id:-1}).limit(1).toArray().map(a=>a.message.replace(/ user=.*worst=/,' worst=')).join(''))"
  die "Run: bash run.sh restore (then restart the client), and run the test again."
}

# End-to-end check of every hop of the architecture, against the running stack. It changes the
# policy and revokes the client on purpose, and puts both back at the end.
cmd_e2e() {
  local pass=0 fail=0 out code dev a b n0 n1 occ
  twin_sensors() { twin GET /api/sensors | jget '{k: v for k, v in d.items() if k != "timestamp"}'; }
  dev=$(cat "$ROOT/sect/client/device_id.txt" 2>/dev/null)
  login
  not_revoked "$dev"
  # Steps 1-7 check the plumbing, so the engine runs observe-only: it still gets every telemetry
  # event and the state feed (steps 3 and 6), but sends no decision. It learns in memory within
  # seconds, and with the real PIR changing, a learned "occupancy" pattern could otherwise step in.
  # Step 8 starts it fresh and enforcing: then only its safety rule can act.
  note "Trust engine observe-only for steps 1-7 (scores and logs, sends nothing); enforcing for step 8"
  CTE_CONTROLLER_URL= dc up -d --force-recreate cte >/dev/null 2>&1; sleep 8

  say "1. Client -> relay -> gateway (PEP) -> twin, over the end-to-end encrypted session"
  out=$(tunnel -w ' HTTP %{http_code}' "http://$READ_ADDR:8000/") || true
  note "  $out"; [[ "$out" == *"HTTP 200"* ]]; check $? "the twin answers through the tunnel"
  if host_client; then note "  WSL client: its terminal shows 'E2E_RESPONSE signature verified' (the relay only forwards ciphertext)"
  else out=$(dc logs client 2>&1 | grep -c "E2E_RESPONSE signature verified"); [ "$out" -gt 0 ]; check $? "client verified the gateway's signed E2E handshake (relay only forwards ciphertext)"; fi

  say "2. PEP enforces the policy per packet"
  code=$(tunnel -o /dev/null -w '%{http_code}' "http://$LOCK_ADDR:9000/") || true
  [[ "$code" == 000 || -z "$code" ]]; check $? "port 9000 on the same resource is dropped (policy allows 8000 only)"

  say "3. Telemetry emitter: the gateway reports each session event to the engine"
  n0=$(ecurl "$ENGINE/stats" | jget 'd["events_ingested"]')
  tunnel -o /dev/null "http://$READ_ADDR:8000/api/sensors" || true; sleep 2
  n1=$(ecurl "$ENGINE/stats" | jget 'd["events_ingested"]')
  note "  engine events: $n0 -> $n1"; [ "$n1" -gt "$n0" ]; check $? "the request reached the engine as telemetry"

  say "4. Client command -> twin -> MQTT home/device/control"
  (dc exec -T backend timeout 8 mosquitto_sub -C 1 -t home/device/control > "$DEMO/.e2e_mqtt" 2>&1 &)
  sleep 2
  code=$(tunnel -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' \
         -d '{"device":"light","action":"on"}' "http://$LIGHT_ADDR:8000/api/command") || true
  sleep 3; out=$(cat "$DEMO/.e2e_mqtt" 2>/dev/null); rm -f "$DEMO/.e2e_mqtt"
  note "  HTTP $code, MQTT: $out"; [ "$out" = "light:on" ]; check $? "the command came out on the broker"
  note "  (the ESP32 firmware does not read commands, so it stops at the broker)"

  say "5. ESP32 -> bridge -> twin (needs: bash run.sh sensors COMx)"
  a=$(twin_sensors); sleep 8; b=$(twin_sensors)
  note "  twin: $b"
  [[ "$b" == *light_level* ]]; check $? "the twin has ESP32-only readings (light_level, flame, smoke, humidity)"
  [ "$a" != "$b" ]; check $? "they are live: the values changed within 8 s"

  say "6. Twin -> engine: physical state every second (environment evidence)"
  out=$(ecurl "$ENGINE/debug/state")
  note "  engine: $(echo "$out" | jget 'd["state"]["sensors"]')  age $(echo "$out" | jget 'round(d["age_s"],1)') s"
  [ "$(echo "$out" | jget 'd["age_s"] < 3')" = True ]; check $? "the engine's view is fresh"
  [ "$(echo "$out" | jget 'd["state"]["sensors"].get("light_level") is not None')" = True ]; check $? "the engine sees the ESP32's readings"

  say "6b. The 3D twin: through the tunnel, and showing the same ESP32 readings"
  code=$(tunnel -o /dev/null -w '%{http_code}' "http://$VIEW:8090/healthz") || true
  [ "$code" = 200 ]; check $? "the remote user reaches the 3D twin through the tunnel ($VIEW_NAME, $VIEW:8090)"
  out=$(curl -s "http://localhost:$SECT_TWIN3D_PORT/api/devices" | jget '{r["id"]: r["v"] for r in d["readings"] if r and r["ageMs"] < 10000}')
  note "  3D twin live readings: $out"
  [[ "$out" == *home-temp-01* ]]; check $? "the 3D twin gets the ESP32 over MQTT (live readings)"

  say "7. Console policy change -> etcd -> gateway, and the audit log"
  cmd_policy_off >/dev/null; sleep 5
  code=$(tunnel -o /dev/null -w '%{http_code}' "http://$READ_ADDR:8000/") || true
  [[ "$code" == 000 || -z "$code" ]]; check $? "policy deleted: the next request is dropped"
  cmd_policy_on >/dev/null; sleep 5
  code=$(tunnel -o /dev/null -w '%{http_code}' "http://$READ_ADDR:8000/") || true
  [ "$code" = 200 ]; check $? "policy created again: the next request passes"
  out=$(dc exec -T mongo mongosh --quiet sect --eval 'db.auditlogs.find({action:/^policy\./}).sort({_id:-1}).limit(3).toArray().map(a=>a.action).join(" ")')
  note "  audit: $out"; [[ "$out" == *policy.create* && "$out" == *policy.delete* ]]; check $? "both changes are in the audit log"

  note "  engine so far: $(ecurl "$ENGINE/stats" | jget 'd["decisions"]["observe_only"]') decisions logged, none enforced"

  say "8. Engine REVOKE from the real sensors: alarm armed, then a remote unlock"
  note "  trust engine: fresh, enforcing"
  dc up -d --force-recreate cte >/dev/null 2>&1; sleep 8
  panel alarm armed; sleep 3
  occ=$(ecurl "$ENGINE/debug/state" | jget 'd["state"]["occupancy"]')
  note "  ESP32 PIR says occupancy=$occ (keep away from the PIR for this step)"
  for _ in 1 2 3; do tunnel -o /dev/null -X POST -H 'Content-Type: application/json' \
      -d '{"device":"lock","action":"unlock"}' "http://$LOCK_ADDR:8000/api/command" || true; sleep 2; done
  out=$(dc exec -T mongo mongosh --quiet sect --eval "printjson(db.devices.findOne({deviceId:'$dev'}).isRevoked)")
  note "  MongoDB isRevoked: $out"; [ "$out" = true ]; check $? "the engine's REVOKE is stored in MongoDB"
  code=$(tunnel -o /dev/null -w '%{http_code}' "http://$READ_ADDR:8000/") || true
  [[ "$code" == 000 || -z "$code" ]]; check $? "the next request is dropped at the gateway"
  out=$(dc exec -T mongo mongosh --quiet sect --eval 'db.auditlogs.find({action:"cte.decision"}).sort({_id:-1}).limit(1).toArray().map(a=>a.createdAt.toISOString().slice(11,19)+" "+a.message.replace(/ device=.* reason=/," reason: ")).join("")')
  note "  audit: $out"; [[ "$out" == *REVOKE* ]]; check $? "the decision and its reason are in the audit log"
  note "  (dangerous_precondition = the safety rule: nobody home and alarm armed. env_precondition = a state"
  note "   the engine has rarely seen for this resource, learned in this run)"

  say "9. Restore Access (admin) -> access returns"
  panel alarm disarmed
  code=$(api -o /dev/null -w '%{http_code}' -X PATCH -d "{\"deviceId\":\"$dev\"}" "$CONSOLE/api/device")
  [ "$code" = 200 ]; check $? "Restore Access accepted"
  # A restored device needs a fresh signed handshake, which the client makes when it starts
  if host_client; then
    printf "  Restart the WSL client now (Ctrl+C, bash run.sh client), sign in, then press Enter here "; read -r _
  else dc restart client >/dev/null 2>&1; cmd_docker_client >/dev/null 2>&1; fi
  sleep 3
  code=$(tunnel -o /dev/null -w '%{http_code}' "http://$READ_ADDR:8000/") || true
  [ "$code" = 200 ]; check $? "after a fresh sign-in the client reaches the twin again"

  say "Result: $pass passed, $fail failed"
  [ "$fail" = 0 ]
}

# A person's own device, signed in the way the console's sign-in page does it: password sign-in,
# then /api/token with the device's challenge, handed to the app on localhost:8080. Each device is a
# client container with its own identity folder, beside the resident's client.
user_signin() {  # user_signin <email> <password> <cookie jar> -> 0 when the console accepted it
  local csrf; rm -f "$3"
  csrf=$(curl -s -c "$3" -b "$3" "$CONSOLE/api/auth/csrf" | jget 'd["csrfToken"]')
  curl -s -o /dev/null -c "$3" -b "$3" -X POST "$CONSOLE/api/auth/callback/credentials" --data-urlencode "csrfToken=$csrf" \
    --data-urlencode "email=$1" --data-urlencode "password=$2" --data-urlencode "json=true"
  grep -q session-token "$3"
}
user_device() {  # user_device <container> <ip> <signed-in cookie jar> -> 0 when signed in and connected
  local dir="$HOME/.cache/$1" ch tok
  rm -rf "$dir"; mkdir -p "$dir"                                     # a new phone: fresh identity
  cp "$ROOT/sect/client/.env.local" "$ROOT/sect/client/public_key.pem" "$dir/"
  docker rm -f "$1" >/dev/null 2>&1
  local ws=ws://172.28.0.3:3001/ws tls=()
  [ "${SECT_SECURE:-0}" = 1 ] && { ws=wss://172.28.0.3:3001/ws; tls=(-v "$PKI/ca.crt:/pki/ca.crt:ro" -e CERTUS_TLS_CA=/pki/ca.crt); }
  docker run -d --name "$1" --log-opt max-size=10m --log-opt max-file=3 \
    --network "${COMPOSE_PROJECT_NAME}_sectnet" --ip "$2" --privileged --device /dev/net/tun \
    -v "$dir":/app -w /app -e CONTROLLER_WS_URL="$ws" "${tls[@]}" -e CONTROLLER_SERVER=localhost:3000 \
    -e RELAY_SERVER=172.28.0.4:4242 -t certus-client >/dev/null || return 1
  ch=""; for _ in $(seq 1 45); do ch=$(docker logs "$1" 2>&1 | grep -oE "challenge=[A-Za-z0-9_-]+" | tail -1 | cut -d= -f2); [ -n "$ch" ] && break; sleep 1; done
  tok=$(curl -s -b "$3" "$CONSOLE/api/token?challenge=$ch")         # what the console's profile page fetches
  docker run --rm --network "container:$1" curlimages/curl -s -X POST -H "Content-Type: application/json" -d "$tok" \
    http://127.0.0.1:8080/callback >/dev/null                          # and hands to the app on localhost:8080
  for _ in $(seq 1 25); do docker logs "$1" 2>&1 | grep -q 'Handshake response: {"status":"success"}' && return 0; sleep 1; done
  return 1
}

# What one person may reach, shown on their own device: sign in with their password, then try
# each part of the home through their tunnel. Their device keeps running for more tries.
AC=certus-client-as
cmd_as() {
  local email="${1:-}" pw jar="$DEMO/.cookies-as" code
  [ -n "$email" ] || die "Whose account? For example: bash run.sh as ash@certus.local"
  read -r -s -p "Password for $email: " pw; echo
  say "1. $email signs in on the console"
  user_signin "$email" "$pw" "$jar" \
    || die "Sign-in refused: wrong password, the account is disabled, or it has no password (Users page: Edit User, New password)"
  ok "  signed in, role: $(curl -s -b "$jar" "$CONSOLE/api/auth/session" | jget 'd.get("user", {}).get("role")')"

  say "2. $email's own device, beside the resident's"
  user_device $AC 172.28.0.32 "$jar" || { rm -f "$jar"; die "Their device did not connect: docker logs $AC"; }
  ok "  device $(cat "$HOME/.cache/$AC/device_id.txt") connected"
  docker logs $AC 2>&1 | grep -oE "To reach [0-9.]+" | sort -u | sed 's/^/  resources given to this device: /'
  sleep 3

  say "3. What $email can reach through their own tunnel"
  try() {
    code=$(docker run --rm --network container:$AC curlimages/curl -s -m 6 -o /dev/null -w '%{http_code}' \
             --interface secttun "$2" 2>/dev/null || true)
    if [ "$code" = 200 ]; then ok "  ALLOWED  $1"; else bad "  BLOCKED  $1  (no answer)"; fi
  }
  try "3D twin, view the home   ($VIEW_NAME, $VIEW:8090)" "http://$VIEW:8090/healthz"
  try "twin API, status read  ($READ_ADDR:8000)" "http://$READ_ADDR:8000/api/sensors"
  try "another port on the twin ($LOCK_ADDR:9000)" "http://$LOCK_ADDR:9000/"
  if curl -s -D - -o /dev/null -b "$jar" "$CONSOLE/policies" | grep -qi "x-middleware-rewrite: /denied"; then
    ok "  REFUSED  the console's admin pages (only managers and admins)"
  else note "  the console's admin pages are open to this account (manager or admin)"; fi
  rm -f "$jar"

  say "4. Why the blocked ones got no answer"
  out=$(dc logs --since 1m connector 2>&1 | grep "Policy check FAILED" | grep "$email" | tail -3 | sed 's/^.*Policy check FAILED/  gateway dropped:/' | cut -c1-150)
  if [ -n "$out" ]; then echo "$out"
  else note "  The console gave this device only the resources in $email's policies, so its app does not even"
       note "  send anywhere else. Anything that did arrive would fail the gateway's per-packet policy check;"
       note "  bash run.sh users shows that case (a guest's packets dropped at the gateway before its policy)."; fi
  note "Their device keeps running. Try more through it:"
  note "  docker run --rm --network container:$AC curlimages/curl -s -m 6 --interface secttun http://$VIEW:8090/healthz"
  note "Stop it: docker rm -f $AC"
}

# ------------------------------------------------------------------------------ data collection
# The people of the lab home: resident 1 is the admin (the client container),
# resident 2 and a view-only guest are member accounts, each on their own device. Their passwords
# are local test values in git-ignored files.
R2=res2@certus.local; R2C=certus-client-res2; GV=ash@certus.local
member() {  # member <email> <password file> <policy name> <resource names...>: once, safe to repeat
  local email=$1 pwf=$2 pol=$3 code ids r; shift 3
  [ -s "$pwf" ] || { openssl rand -base64 12 | tr -d '/+=' > "$pwf"; chmod 600 "$pwf"; }
  code=$(api -o /dev/null -w '%{http_code}' -X POST -d "{\"email\":\"$email\",\"password\":\"$(cat "$pwf")\"}" "$CONSOLE/api/user")
  if [ "$code" = 409 ]; then   # it exists: the admin sets the password from the file (Edit User)
    api "$CONSOLE/api/user" | python3 -c "
import json, sys
u = next(u for u in json.load(sys.stdin)['users'] if u['email'] == sys.argv[1])
print(json.dumps({'email': u['email'], 'role': u.get('role'), 'name': u.get('name'), 'groups': u.get('groups', []),
                  'status': True, 'password': open(sys.argv[2]).read().strip()}))" "$email" "$pwf" > "$DEMO/.u.json"
    api -o /dev/null -X PUT -d @"$DEMO/.u.json" "$CONSOLE/api/user"; rm -f "$DEMO/.u.json"
  fi
  if [ "$(api "$CONSOLE/api/policy" | jget "any(p['name'] == '$pol' for p in d.get('policies', []))")" != True ]; then
    ids=""; for r in "$@"; do ids="$ids,\"$(res_id "$r")\""; done
    api -o /dev/null -X POST -d "{\"name\":\"$pol\",\"description\":\"lab home\",\"type\":\"user\",\"ids\":[\"$email\"],\"resourceIds\":[${ids#,}]}" "$CONSOLE/api/policy"
  fi
  note "  $email: policy $pol ($*)"
}
cmd_devices() {
  say "The people of the lab home and their own devices"
  login
  member "$R2" "$DEMO/.demo_res2" res2-lives-here "$RES_NAME" "$VIEW_NAME"
  member "$GV" "$DEMO/.demo_ash" ash-can-view-home "$VIEW_NAME"
  if [ -z "$(dc ps -q --status running client 2>/dev/null)" ]; then cmd_docker_client; fi
  note "  $(admin 1): the client container (resident 1)"
  local email c ip jar="$DEMO/.cookies-dev"
  for spec in "$R2 $R2C 172.28.0.33 $DEMO/.demo_res2" "$GV $AC 172.28.0.32 $DEMO/.demo_ash"; do
    set -- $spec; email=$1 c=$2 ip=$3
    if docker logs "$c" 2>/dev/null | grep -q 'Handshake response: {"status":"success"}' && [ -n "$(docker ps -q -f name="^$c$")" ]; then
      note "  $email: device $c already connected"; continue; fi
    user_signin "$email" "$(cat "$4")" "$jar" || die "$email could not sign in"
    user_device "$c" "$ip" "$jar" || die "$email's device did not connect: docker logs $c"
    ok "  $email: device $c connected"
  done
  rm -f "$jar"
}
# The guided session runner: prompts, labels and the remote users' requests (experiments/collect.py)
cmd_collect() { exec python3 "$ROOT/experiments/collect.py" "$@"; }

# Other detectors on the same N-BaIoT data as the engine (experiments/compare_models.py): every model on
# one CPU core, one thread, its peak memory checked against 512 MB (about a Raspberry Pi-class hub; an
# approximation, not a Pi). WSL's kernel cannot enforce docker --cpus/--memory, so the script pins the
# core and measures memory itself; --memory is still passed for hosts that do enforce it.
cmd_compare() {
  local data="${NBAIOT_DIR:-$ROOT/experiments/data/nbaiot}"
  case "${1:-}" in ''|-*) ;; *) data="$1"; shift ;; esac
  [ -f "$data/1.benign.csv" ] || { echo "No N-BaIoT files in $data. Give the folder: bash run.sh compare /path/to/nbaiot"; return 1; }
  say "Building the benchmark image"
  docker build -q -t certus-compare -f "$ROOT/experiments/Dockerfile.compare" "$ROOT/experiments" >/dev/null || return 1
  say "Running every model on one core, one thread, 512 MB budget (one process per model)"
  docker run --rm --memory=512m --user "$(id -u):$(id -g)" \
    -v "$ROOT":/work -v "$data":/data:ro -w /work certus-compare \
    python experiments/compare_models.py --data /data --out experiments/data/results/model_comparison \
      --pin-core 0 --mem-budget-mb 512 "$@"
}

# Two people in one home, managed only by the admin: the resident (admin) may use the lock and view
# the home; the guest gets a first password from the admin, their own device, and may only view.
GUEST=guest@certus.local; GUEST_FILE="$DEMO/.demo_guest"; GC=certus-client-guest
cmd_users() {
  local pass=0 fail=0 code pw gpol rl rv gl gv gjar="$DEMO/.cookies-guest"
  via() { docker run --rm --network "container:$1" curlimages/curl -s -m 6 -o /dev/null -w '%{http_code}' \
            --interface secttun "$2" 2>/dev/null || true; }      # via <client container> <url>
  show() {
    rl=$(tunnel -o /dev/null -w '%{http_code}' "http://$READ_ADDR:8000/api/sensors" || true)
    rv=$(tunnel -o /dev/null -w '%{http_code}' "http://$VIEW:8090/healthz" || true)
    gl=$(via $GC "http://$READ_ADDR:8000/api/sensors"); gv=$(via $GC "http://$VIEW:8090/healthz")
    note "  resident: lock $rl  view $rv      guest: lock $gl  view $gv      (000 = dropped at the gateway)"
  }
  local t0; t0=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
  user_json() {  # user_json <status 0|1> [password] -> the guest's record for PUT /api/user
    api "$CONSOLE/api/user" | python3 -c "
import json, sys
u = next(u for u in json.load(sys.stdin)['users'] if u['email'] == '$GUEST')
out = {k: u.get(k) for k in ('email', 'role', 'name', 'groups')}
out['status'] = sys.argv[1] == '1'
if len(sys.argv) > 2: out['password'] = sys.argv[2]
print(json.dumps(out))" "$@" > "$DEMO/.u.json"
  }
  login
  not_revoked "$(cat "$ROOT/sect/client/device_id.txt" 2>/dev/null)"
  # This tests what the admin's policies and user status do, so the engine runs observe-only: it
  # scores and logs every request but sends no decision (bash run.sh e2e tests the engine).
  # With the real PIR changing, its learned "occupancy" patterns would otherwise step in.
  note "Trust engine observe-only for this test (decisions logged, not enforced); switched back at the end"
  CTE_CONTROLLER_URL= dc up -d --force-recreate cte >/dev/null 2>&1; sleep 8

  say "1. The admin adds the guest with a first password (Users page: New User)"
  [ -s "$GUEST_FILE" ] || { openssl rand -base64 12 | tr -d '/+=' > "$GUEST_FILE"; chmod 600 "$GUEST_FILE"; }
  pw=$(cat "$GUEST_FILE")
  code=$(api -o /dev/null -w '%{http_code}' -X POST -d "{\"email\":\"$GUEST\",\"password\":\"$pw\"}" "$CONSOLE/api/user")
  if [ "$code" = 409 ]; then   # already there: the admin resets the password instead (Edit User)
    user_json 1 "$pw"; code=$(api -o /dev/null -w '%{http_code}' -X PUT -d @"$DEMO/.u.json" "$CONSOLE/api/user"); rm -f "$DEMO/.u.json"
  fi
  [ "$code" = 200 ]; check $? "$GUEST exists with a password set by the admin (saved in infra/demo/.demo_guest)"

  say "2. The guest signs in with that password, and their own device signs in through it"
  user_signin "$GUEST" "$pw" "$gjar"; check $? "the guest's password sign-in on the console works"
  for p in $(api "$CONSOLE/api/policy" | jget "' '.join(p['_id'] for p in d.get('policies', []) if '$GUEST' in p.get('ids', []))"); do
    api -o /dev/null -X DELETE "$CONSOLE/api/policy/$p"; done                  # start without guest policies
  user_device $GC 172.28.0.31 "$gjar"
  check $? "the guest's device $(cat "$HOME/.cache/$GC/device_id.txt" 2>/dev/null) is signed in and connected"

  say "3. No policy for the guest yet"
  show; [ "$rl$rv" = 200200 ] && [ "$gl" != 200 ] && [ "$gv" != 200 ]; check $? "resident uses both, guest reaches nothing"

  say "4. The admin lets the guest view the home (Policies page: New Policy, $GUEST, $VIEW_NAME)"
  gpol=$(api -X POST -d "{\"name\":\"guest-can-view-home\",\"description\":\"Guest may view the home, not use the lock\",\"type\":\"user\",\"ids\":[\"$GUEST\"],\"resourceIds\":[\"$(res_id "$VIEW_NAME")\"]}" "$CONSOLE/api/policy" | jget 'd["policy"]["_id"]')
  sleep 5; show
  [ "$rl$rv" = 200200 ] && [ "$gv" = 200 ] && [ "$gl" != 200 ]; check $? "guest views the home but cannot reach the lock"

  say "5. The admin disables the guest's account, then enables it (Edit User: Status)"
  user_json 0; api -o /dev/null -X PUT -d @"$DEMO/.u.json" "$CONSOLE/api/user"; sleep 5; show
  [ "$rl$rv" = 200200 ] && [ "$gv" != 200 ]; check $? "disabled: guest reaches nothing, resident unaffected"
  user_json 1; api -o /dev/null -X PUT -d @"$DEMO/.u.json" "$CONSOLE/api/user"; rm -f "$DEMO/.u.json"; sleep 5; show
  [ "$gv" = 200 ] && [ "$gl" != 200 ]; check $? "enabled again: guest views the home again, still no lock"

  say "6. The admin deletes the guest's policy"
  api -o /dev/null -X DELETE "$CONSOLE/api/policy/$gpol"; sleep 5; show
  [ "$rl$rv" = 200200 ] && [ "$gv" != 200 ]; check $? "guest reaches nothing again, resident unaffected"

  say "7. The audit log"
  dc exec -T mongo mongosh --quiet sect --eval "db.auditlogs.find({createdAt:{\$gt:new Date('$t0')},action:/^(user|policy)\./}).sort({_id:1}).toArray().forEach(a=>print('  '+a.createdAt.toISOString().slice(11,19)+'  '+a.actor+'  '+a.action+'  '+a.message.slice(0,70)))"
  note "  engine: $(ecurl "$ENGINE/stats" | jget 'd["decisions"]["observe_only"]') decisions logged but not enforced in this run"
  dc up -d --force-recreate cte >/dev/null 2>&1 && note "  trust engine enforcing again"
  rm -f "$gjar"
  # Stopped at the end: left running, a test client is one more process that can misbehave
  # unattended. Its last lines are kept here instead.
  docker logs --tail 40 $GC > "$DEMO/.guest_client.log" 2>&1; docker rm -f $GC >/dev/null 2>&1
  note "  The guest's device was stopped; its last 40 log lines: infra/demo/.guest_client.log"

  say "Result: $pass passed, $fail failed"
  [ "$fail" = 0 ]
}

cmd_feed()   { say "MQTT inside the home (Ctrl+C to stop)"; dc exec backend mosquitto_sub -v -t 'home/#'; }

cmd_engine() {
  say "Trust engine counters"; ecurl "$ENGINE/stats" | python3 -m json.tool
  say "Latest engine decisions, from the console's audit log"
  dc exec -T mongo mongosh --quiet sect --eval '
    db.auditlogs.find({actor:"cte"}).sort({_id:-1}).limit(4).forEach(a =>
      print(a.createdAt.toISOString().slice(11,19) + "  " + a.action + "  " + a.message.slice(0,150)))'
}

cmd_restore() {
  say "Restore Access for the client device"
  local dev code; dev=$(cat "$ROOT/sect/client/device_id.txt" 2>/dev/null)
  [ -n "$dev" ] || dev=$(dc exec -T client cat device_id.txt 2>/dev/null)
  login
  code=$(api -o /dev/null -w '%{http_code}' -X PATCH -d "{\"deviceId\":\"$dev\"}" "$CONSOLE/api/device")
  [[ "$code" == "200" ]] && ok "restored $dev" || bad "restore failed (HTTP $code); use Restore Access in the console"
  # A REVOKE deletes the device's session at the gateway; the client resumes only with a fresh
  # signed handshake, which it makes when it starts.
  if host_client; then note "  now restart the WSL client (Ctrl+C, then: bash run.sh client) to open a fresh session"
  else dc restart client >/dev/null 2>&1; cmd_docker_client; fi
}

cmd_password() {
  local email pass
  email="$(admin 1)"; email="${email:-admin@certus.local}"
  read -r -p "admin e-mail [$email]: " e; email="${e:-$email}"
  while :; do read -r -s -p "new password (8+ characters): " pass; echo; [ "${#pass}" -ge 8 ] && break; echo "too short"; done
  dc exec -T controller node scripts/seed-admin.js "$email" "$pass" || die "could not set the password"
  printf '%s\n%s\n' "$email" "$pass" > "$ADMIN_FILE"; chmod 600 "$ADMIN_FILE"
  ok "Console password set for $email"
}

pause() { printf "\n${D}[Enter for the next step]${N}"; read -r _; }
cmd_tour() {
  cmd_status; pause
  cmd_home; pause
  cmd_request; pause
  cmd_blocked; pause
  cmd_open; pause
  cmd_away; pause
  cmd_open; pause
  cmd_engine; pause
  cmd_request; pause
  cmd_home; cmd_restore; sleep 3; cmd_request   # home first: restored while "away", it is revoked again
}

stop_wsl_client() {
  pgrep -f "sect-client-target/release/client" >/dev/null || return 0
  note "Stopping the WSL client (needs sudo; its secttun interface goes away with it)"
  sudo pkill -f "sect-client-target/release/client"
}
cmd_stop() {
  stop_wsl_client
  docker compose --profile connector --profile client --profile ui stop
  ok "Stopped, data kept. Start again with: bash run.sh up"
}

cmd_reset() {
  read -r -p "Delete the demo database, gateway tokens, admin and device identity on this machine? [y/N] " yes
  [[ "$yes" == [yY] ]] || { note "Nothing changed."; return 0; }
  stop_wsl_client
  docker compose --profile connector --profile client --profile ui down -v
  rm -f "$CONN_ENV" "$ADMIN_FILE" "$DEMO/.cookies"
  # The client may have created these as root
  rm -f "$ROOT"/sect/client/device_id.txt "$ROOT"/sect/client/identity_key.bin "$ROOT"/sect/client/*_tokens.json \
        "$ROOT"/sect/connector/device_id.txt "$ROOT"/sect/connector/identity_key.bin 2>/dev/null \
    || sudo rm -f "$ROOT"/sect/client/device_id.txt "$ROOT"/sect/client/identity_key.bin "$ROOT"/sect/client/*_tokens.json \
                  "$ROOT"/sect/connector/device_id.txt "$ROOT"/sect/connector/identity_key.bin
  [ -f "$ENV_FILE" ] && set_env CTE_UNLOCK_RESOURCES ""
  ok "Clean. Keys and infra/.env are kept. Start again with: bash run.sh setup"
}

case "${1:-}" in
  setup|up|status|dashboard|client|stop|reset|gateway|home|away|request|open|blocked|ping|feed|engine|restore|reconnect|password|tour|e2e|users) "cmd_$1" ;;
  policy-off|policy-on|docker-client) "cmd_${1//-/_}" ;;
  sensors) shift; cmd_sensors "$@" ;;
  firmware) shift; cmd_firmware "$@" ;;
  secure) shift; cmd_secure "$@" ;;
  segment) shift; cmd_segment "$@" ;;
  as) shift; cmd_as "$@" ;;
  devices) cmd_devices ;;
  collect) shift; cmd_collect "$@" ;;
  compare) shift; cmd_compare "$@" ;;
  dc) shift; docker compose --profile connector --profile client --profile ui "$@" ;;
  *) sed -n '2,45p' "$ROOT/run.sh" ;;   # not "$0": run.sh works from infra/
esac
