# Running TwinGuard

Step-by-step deployment and verification with `docker compose`, the web console and `curl`. All
commands run from `infra/`, where Docker Compose reads `infra/.env` (Compose files and project name).
The same steps are available as single commands in `run.sh` at the repository root (`bash run.sh
setup`, `gateway`, `docker-client`, `e2e`, `secure on`, `status`, `stop`; the full list is in its header).

```bash
cd infra
alias dc='docker compose --profile connector --profile client'
setenv() { sed -i "/^$1=/d" .env; echo "$1=$2" >> .env; }   # set one key in infra/.env
```

## 1. Configure

```bash
bash ../scripts/gen-keys.sh          # Controller signing keys, Relay certificate and pin, client and gateway settings
cp .env.example .env
setenv CTE_SHARED_SECRET "$(openssl rand -hex 24)"
setenv TWIN_ADMIN_TOKEN  "$(openssl rand -hex 24)"
setenv TWIN_INGEST_TOKEN "$(openssl rand -hex 24)"
setenv SECT_CLIENT docker
```

`gen-keys.sh` writes the git-ignored `.env.local` files and key material under `sect/`.

## 2. Build

```bash
dc build controller relay backend twin3d cte connector client       # 10 to 20 minutes the first time
```

## 3. Start the management plane, the Relay, the twins and the engine

```bash
dc up -d etcd mongo controller relay backend twin3d cte
dc exec -T controller node scripts/seed-admin.js admin@certus.local '<password>'
```

The console is at http://localhost:3000.

## 4. Register the home in the console

Sign in as the administrator, then:

1. **Networks**: add `home`, location `On-prem` (the field is required).
2. **Connectors**: add `home-gateway` in `home`. Write its tokens and IP to `infra/demo/.connector.env`:
   ```
   ACCESS_TOKEN=<access token>
   REFRESH_TOKEN=<refresh token>
   CONNECTOR_IP=<IP shown for the connector>
   ```
3. **Resources**: add `front-door-lock`: address `172.28.0.10`, TCP custom `8000`, UDP blocked, ICMP allowed,
   **High criticality** ticked (its requests are held). Add `home-view`: address `172.28.0.11`, TCP custom `8090`.
4. **Policies**: add `resident-can-open-front-door`: type user, user `admin@certus.local`, resources
   `front-door-lock` and `home-view`.

Point the engine's safety rule at the lock:

```bash
LOCK=$(dc exec -T mongo mongosh --quiet sect --eval 'print(db.resources.findOne({name:"front-door-lock"})._id.toString())')
setenv CTE_UNLOCK_RESOURCES "$LOCK"
dc up -d cte
```

## 5. Start the gateway (PEP) and a client

```bash
dc up -d connector
dc up -d client
```

Sign the client container in. Its token callback listens on `127.0.0.1:8080` inside the container, so
the token is minted by the Controller and posted from the container's own network:

```bash
signin() {
  local ch tok
  ch=$(dc logs client | grep -oE 'challenge=[A-Za-z0-9_-]+' | tail -1 | cut -d= -f2)
  tok=$(dc exec -T controller node mint_client_token.js admin@certus.local "$ch")
  docker run --rm --network "container:$(dc ps -q client)" curlimages/curl -s -X POST \
    -H 'Content-Type: application/json' -d "$tok" http://127.0.0.1:8080/callback
}
signin
```

`dc logs client` then shows `Handshake response: {"status":"success"}`.

Native client instead of the container (Linux or WSL, needs `sudo` and Rust). It prints a
`http://localhost:3000/profile?challenge=...` link; open it in a browser signed in to the console:

```bash
cd ../sect/client && cargo build --release && sudo ./target/release/client
```

Status of every service: `python3 status/status.py --once`.

## 6. Sensor input

The twin reports a sensor as missing after 15 s without a reading (`SENSOR_STALE_S`), and a missing sensor
forces a step-up. Publish simulated readings shortly before each test, or stream the ESP32.

```bash
reading() { dc exec -T backend sh -c 'mosquitto_pub -t home/sensor/data -m "$(python -m backend.sensor_auth sign "$0" "$1")"' "$1" "$2"; }
alarm()   { curl -s -X POST -H 'Content-Type: application/json' -d "{\"device\":\"alarm\",\"action\":\"$1\"}" http://localhost:8000/api/command; }

reading motion 1; reading temperature 24.5; reading contact 0; alarm disarmed   # resident home
reading motion 0; alarm armed                                                   # nobody home
curl -s http://localhost:8000/api/sensors                                       # the twin's view
```

ESP32 over USB (Linux `/dev/ttyUSB0`; on WSL use Windows Python and the COM port):

```bash
pip install pyserial
python ../digital-twin/backend/sensor_bridge.py --port /dev/ttyUSB0 --sink stdout | dc exec -T backend mosquitto_pub -l -t home/sensor/data
```

## 7. Verify

```bash
CID=$(dc ps -q client)
tunnel()  { docker run --rm --network "container:$CID" curlimages/curl -s -m 6 --interface secttun "$@"; }
unlock()  { tunnel -o /dev/null -w '%{http_code}\n' -X POST -H 'Content-Type: application/json' -d '{"device":"lock","action":"unlock"}' http://172.28.0.10:8000/api/command; }
devices() { dc exec -T mongo mongosh --quiet sect --eval 'db.devices.find({},{_id:0,deviceId:1,isRevoked:1}).toArray()'; }
```

| Property | Procedure | Expected |
|---|---|---|
| End-to-end tunnel | `tunnel -o /dev/null -w '%{http_code}\n' http://172.28.0.10:8000/` | `200` |
| Per-packet policy | `tunnel -o /dev/null -w '%{http_code}\n' http://172.28.0.10:9000/` | `000`, dropped at the gateway |
| Legitimate unlock | resident home (step 6), then `unlock` | `200` |
| Safety rule on the held lock | nobody home (step 6), then `unlock`; `devices` | `000`; the client's device `isRevoked: true` |
| Decision record | `dc exec -T mongo mongosh --quiet sect --eval 'db.auditlogs.find({action:"cte.decision"}).sort({_id:-1}).limit(1).toArray()'` | `REVOKE`, `dangerous_precondition` |
| Restore | console **Devices**: open the revoked client, *Restore Access*; `dc stop client`, wait 10 s, `dc up -d client`, `signin` (step 5) | requests return `200` |
| Policy propagation | delete the policy in the console and request; recreate it and request | `000`, then `200` |
| Telemetry to the engine | `curl -s http://localhost:19000/stats` before and after a request | `events_ingested` increases |

`bash run.sh e2e` runs the same checks in one go. Its steps 5, 6, 6b and 8 read the ESP32 (`bash run.sh
sensors COMx`); without the board they fail by design and this table is the check. The engine learns
the conditions under which each resource is used, so many attack runs in one session (alarm armed)
make an unarmed alarm look unusual and later requests get a step-up (`env_precondition`). Between
rounds of tests, start the engine fresh: `dc restart cte`.

## 8. Secure mode

Mutual TLS with role certificates on every machine link and HMAC-signed sensor readings. Every live
result in the paper was measured in this mode.

```bash
bash pki/make_home_ca.sh pki/out
setenv SENSOR_HMAC_KEY "$(openssl rand -hex 32)"
setenv SECT_SECURE 1
setenv COMPOSE_FILE docker-compose.yml:demo/docker-compose.demo.yml:secure/docker-compose.secure.yml
dc up -d etcd mongo controller relay backend twin3d cte
dc up -d --force-recreate connector client          # then sign the client in again (step 5)
curl -s --cacert pki/out/ca.crt --cert pki/out/operator.crt --key pki/out/operator.key https://localhost:19000/stats
```

The ESP32 bridge needs the same key: `export SENSOR_HMAC_KEY=<value in infra/.env>` before step 6.

### Operation-scoped endpoints (optional)

`bash run.sh segment on` gives the twin one extra address per class of operation and registers each as
its own resource, so the lock's commands are held and judged as unlocks while status reads are not:

| Resource | Address | Serves | Held |
|---|---|---|---|
| `door-lock-actuate` | 172.28.0.21:8000 | `POST /api/command` for `lock` only (in `CTE_UNLOCK_RESOURCES`) | yes |
| `alarm-actuate` | 172.28.0.22:8000 | `POST /api/command` for `alarm` only | yes |
| `light-actuate` | 172.28.0.23:8000 | `POST /api/command` for `light` only | no |
| `twin-status-read` | 172.28.0.24:8000 | `GET /`, `/api/sensors`, `/api/devices` | no |

The twin answers anything else on these addresses with 403, and the resident's policy no longer lists
`front-door-lock`, so 172.28.0.10 is reachable only inside the home. The twin restarts, so set the state
(step 6) before testing. `bash run.sh segment off` restores the single resource used in the paper. The
live scripts take `LOCK_ADDR=172.28.0.21 READ_ADDR=172.28.0.24 LOCK_RES=door-lock-actuate`.

### Sealed sensor readings on the board (optional)

The ESP32 can seal each reading line itself with Ascon-AEAD128 (NIST SP 800-232), so the USB link and the
bridge host only forward ciphertext and the twin verifies it (tag, board id, replay). Needs `arduino-cli`
with the `esp32:esp32` core and the `DHT sensor library`; on WSL point `ARDUINO_CLI` at the Windows
`arduino-cli.exe`, since only Windows sees the COM port. Back up the board's flash first
(`esptool --port COM5 read-flash 0 0x400000 backup.bin`).

```bash
ARDUINO_CLI=/mnt/<drive>/<path>/arduino-cli.exe bash run.sh firmware COM5   # key in infra/.env, build, flash, twin restarted
bash run.sh sensors COM5 --auth-mode ascon                                  # sealed lines -> MQTT home/sensor/ascon
python experiments/bench_ascon_serial.py --port COM5 --seconds 60 --out <out.json>   # bridge stopped
```

The firmware (`firmware/esp32_ascon_sensors`) uses the lab wiring: LED GPIO 16 (button 15), light sensor 32,
door 5, flame 18, gas 14, PIR 12, DHT11 23. It checks three official test vectors at boot.

## 9. Live measurements

Secure mode on, the client container signed in, and the ESP32 streaming (or `BOARD=0` for published
readings). The scripts read the console administrator from `infra/demo/.demo_admin` (two lines: e-mail,
password) and use `experiments/lib.sh`.

```bash
cd ..
N=5 bash experiments/hold_trials.sh                                       # held lock, home empty and armed
OUT=experiments/data/results/live bash experiments/live_eval.sh           # held against not held
N=300 OUT_FILE=experiments/data/results/live/latency_samples.json bash experiments/latency_samples.sh
bash experiments/legit_trials.sh                                         # legitimate held unlocks
bash experiments/bench_throughput.sh; bash experiments/bench_cpu.sh      # throughput; CPU and memory
```

Expected: no held attack unlock executes (paper: 0 of 65); without the hold every attack unlock executes
(30 of 30); median request latency about 19 ms held and 10 ms not held.

## 10. Stop and reset

```bash
dc stop          # keeps the data
dc down -v       # deletes the database volumes
```
