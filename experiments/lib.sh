# Helpers for the live measurement scripts in this folder (sourced, not run). Each is a plain
# docker compose, curl or MongoDB call against the stack started as in docs/RUN.md.
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEMO="$ROOT/infra/demo"
[ -f "$ROOT/infra/.env" ] && { set -a; . "$ROOT/infra/.env"; set +a; }
SECURE_FILE=""; [ "${SECT_SECURE:-0}" = 1 ] && SECURE_FILE=":secure/docker-compose.secure.yml"
export COMPOSE_FILE="docker-compose.yml:demo/docker-compose.demo.yml${SECURE_FILE}"
export COMPOSE_PROJECT_NAME=certus
CONSOLE=http://localhost:3000
ADMIN_FILE="$DEMO/.demo_admin"        # line 1: admin e-mail, line 2: password (git-ignored)
JAR="$DEMO/.cookies"

dc() { (cd "$ROOT/infra" && docker compose --profile connector --profile client "$@"); }
jget() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1], {}, {'d': d}))" "$1"; }
admin() { sed -n "${1}p" "$ADMIN_FILE"; }

login() {   # console session for the admin, kept in $JAR
  local csrf; rm -f "$JAR"
  csrf=$(curl -s -c "$JAR" -b "$JAR" "$CONSOLE/api/auth/csrf" | jget 'd["csrfToken"]') || return 1
  curl -s -o /dev/null -c "$JAR" -b "$JAR" -X POST "$CONSOLE/api/auth/callback/credentials" \
    --data-urlencode "csrfToken=$csrf" --data-urlencode "email=$(admin 1)" \
    --data-urlencode "password=$(admin 2)" --data-urlencode "json=true"
  grep -q "session-token" "$JAR"
}
api() { curl -s -b "$JAR" -H 'Content-Type: application/json' "$@"; }

sensor() {  # sensor <type> <value>: one reading on the broker, signed when the twin has SENSOR_HMAC_KEY
  dc exec -T backend sh -c 'mosquitto_pub -t home/sensor/data -m "$(python -m backend.sensor_auth sign "$0" "$1")"' "$1" "$2"
}
panel() {   # panel <device> <action>: the home's own panel, inside the twin's container
  dc exec -T backend python -c 'import sys, urllib.request as u
r = u.Request("http://127.0.0.1:8000/api/command", data=sys.argv[1].encode(), headers={"Content-Type": "application/json"}, method="POST")
u.urlopen(r, timeout=5).read()' "{\"device\":\"$1\",\"action\":\"$2\"}"
}
home() { sensor motion 1; sensor temperature 24.5; sensor contact 0; panel alarm disarmed; }
away() { sensor motion 0; panel alarm armed; }

docker_client() {   # start the client container and sign it in as the admin
  local since ch tok cid
  for _ in $(seq 1 12); do
    since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
    dc up -d client >/dev/null 2>&1
    ch=""
    for _ in $(seq 1 45); do
      ch=$(dc logs --since "$since" client 2>&1 | grep -oE "challenge=[A-Za-z0-9_-]+" | tail -1 | cut -d= -f2)
      [ -n "$ch" ] && break; sleep 1
    done
    if [ -n "$ch" ]; then
      tok=$(dc exec -T controller node mint_client_token.js "$(admin 1)" "$ch" 2>/dev/null)
      cid=$(dc ps -q client)
      [ -n "$cid" ] && [ -n "$tok" ] && docker run --rm --network "container:$cid" curlimages/curl -s -X POST \
        -H "Content-Type: application/json" -d "$tok" http://127.0.0.1:8080/callback >/dev/null 2>&1
      for _ in $(seq 1 20); do
        dc logs --since "$since" client 2>&1 | grep -q 'Handshake response: {"status":"success"}' && { echo "client signed in"; return 0; }
        sleep 1
      done
    fi
    dc stop client >/dev/null 2>&1; sleep 8
  done
  echo "client could not sign in: docker compose logs client"; return 1
}

reconnect() {   # gateway, then client: the relay must drop their old connections first
  dc stop client connector >/dev/null 2>&1; sleep 12
  dc up -d connector >/dev/null; sleep 10
  docker_client
}

restore() {     # Restore Access for the client device, then a fresh signed handshake
  local dev; dev=$(cat "$ROOT/sect/client/device_id.txt" 2>/dev/null)
  [ -n "$dev" ] || dev=$(dc exec -T client cat device_id.txt 2>/dev/null)
  login && api -o /dev/null -X PATCH -d "{\"deviceId\":\"$dev\"}" "$CONSOLE/api/device"
  dc restart client >/dev/null 2>&1; docker_client
}
