#!/usr/bin/env bash
# Turn the hold (pre-actuation gating) of the lock's resource on or off, as the console's
# "High criticality" tick box does, then restart the gateway and the client container so the gateway
# reloads the resource. Used to compare held with asynchronous enforcement on the same stack.
#
#   bash experiments/set_hold.sh on|off
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
want="${1:?usage: set_hold.sh on|off}"
LOCK_RES="${LOCK_RES:-front-door-lock}"   # with bash run.sh segment on: LOCK_RES=door-lock-actuate
case "$want" in on) flag=true ;; off) flag=false ;; *) echo "usage: set_hold.sh on|off"; exit 1 ;; esac
CONSOLE=http://localhost:3000; ADMIN_FILE="$ROOT/infra/demo/.demo_admin"; JAR="$(mktemp)"
trap 'rm -f "$JAR"' EXIT
jget() { python3 -c "import sys,json; d=json.load(sys.stdin); print(eval(sys.argv[1], {}, {'d': d}))" "$1"; }
csrf=$(curl -s -c "$JAR" -b "$JAR" "$CONSOLE/api/auth/csrf" | jget 'd["csrfToken"]')
curl -s -o /dev/null -c "$JAR" -b "$JAR" -X POST "$CONSOLE/api/auth/callback/credentials" \
  --data-urlencode "csrfToken=$csrf" --data-urlencode "email=$(sed -n 1p "$ADMIN_FILE")" \
  --data-urlencode "password=$(sed -n 2p "$ADMIN_FILE")" --data-urlencode "json=true"
grep -q "session-token" "$JAR" || { echo "console sign-in failed"; exit 1; }
api() { curl -s -b "$JAR" -H 'Content-Type: application/json' "$@"; }
body=$(api "$CONSOLE/api/resource" | python3 -c "
import sys, json
r = next(x for x in json.load(sys.stdin)['resources'] if x['name'] == '$LOCK_RES')
r['hold'] = $( [ "$flag" = true ] && echo True || echo False )
print(json.dumps(r))")
api -X PUT -d "$body" "$CONSOLE/api/resource" >/dev/null
now=$(api "$CONSOLE/api/resource" | jget "next(x.get('hold', False) for x in d['resources'] if x['name']=='$LOCK_RES')")
echo "$LOCK_RES hold = $now"
[ "$now" = "$( [ "$flag" = true ] && echo True || echo False )" ] || { echo "hold not changed"; exit 1; }
. "$ROOT/experiments/lib.sh"
reconnect 2>&1 | tail -1
