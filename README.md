# Certus TwinGuard

TwinGuard is a zero trust architecture for smart homes in which a digital twin of the home's physical
state is an authorisation input. This repository is the implementation and evaluation artifact of the
paper *TwinGuard: Continuous Trust Evaluation over a Multi-Plane Zero Trust Architecture for Digital-Twin
Smart Homes*.

## Architecture

Three planes run as Docker services on one bridge network (`172.28.0.0/16`).

| Plane | Component | Source | Address |
|---|---|---|---|
| Management | Controller: console, token issuer, policy push | `sect/controller` | 172.28.0.3; HTTP 3000, WS 3001 |
| | Policy store (etcd); identity and audit store (MongoDB) | `infra/docker-compose.yml` | 172.28.0.5; 172.28.0.2 |
| Data | Client Agent | `sect/client` | 172.28.0.30 |
| | Relay, payload-blind QUIC | `sect/relay-server` | 172.28.0.4; UDP 4242 |
| | Connector, the Policy Enforcement Point (PEP) | `sect/connector` | 172.28.0.20 |
| Evidence | Continuous Trust Engine (CTE) | `continuous-trust-engine` | 172.28.0.50; HTTP 19000 |
| | Digital twin with MQTT broker; signed sensor bridge | `digital-twin/backend` | 172.28.0.10; HTTP 8000 |
| | 3D twin, read-only view | `3D-Model` | 172.28.0.11; HTTP 8090 |

The Client Agent reaches the home through the Relay over two QUIC/TLS 1.3 hops, inside an end-to-end
ChaCha20-Poly1305 session the Relay cannot open. The Connector checks every frame against the policy,
forwards admitted packets and reports them to the CTE, which returns ALLOW, STEP-UP or REVOKE. For a
high-criticality resource such as the lock, the Connector holds each request until the CTE has decided.
Module details: [`docs/EXPLANATION.md`](docs/EXPLANATION.md).

## Prerequisites

- Linux, or Windows with WSL2 (Ubuntu 22.04 or later); 8 GB RAM, 15 GB disk.
- Docker Engine with the Compose plugin; `bash`, `openssl`, `python3`, `curl`.
- For the tests outside Docker: Python 3.12, Rust (stable), Node.js 20.
- Recorded data for the evaluation in `experiments/data/` (see *Data*).

## Deployment

```bash
git clone https://github.com/waris206/Certus_twinguard.git
cd Certus_twinguard
```

### Quick start with `run.sh`

`run.sh` runs the deployment as single commands (Linux or WSL; its header lists every command):

```bash
bash run.sh setup           # keys, images, admin account, demo home (first time, 10 to 20 minutes)
bash run.sh gateway         # only if you paste new connector tokens from the console
bash run.sh docker-client   # client container, signed in
bash run.sh e2e             # checks every hop of the architecture, with evidence
bash run.sh secure on       # mutual TLS and signed readings (the paper's live mode); apply with: bash run.sh up
bash run.sh status          # each service: up or down, and the fix
bash run.sh segment on     # optional: one twin address and resource per operation class (off = as in the paper)
bash run.sh firmware COM5  # optional: the board seals its readings (Ascon-AEAD128); then sensors COM5 --auth-mode ascon
bash run.sh stop            # stop everything, data kept
```

### Step by step

[`docs/RUN.md`](docs/RUN.md) gives the same deployment as individual `docker compose`, console and
`curl` steps: configuration and key generation, build, start-up, registering the home in the console,
gateway and client, sensor input, verification, secure mode and the live measurements.

## Tests

| Component | Command | Tests |
|---|---|---|
| Trust engine | `cd continuous-trust-engine && pip install -r requirements.txt scikit-learn river && python -m pytest -q` (Linux or WSL; the TLS tests need `bash`, `openssl`) | 116 |
| Connector | `cd sect/connector && cargo test` (Linux or WSL) | 34 |
| Client | `cd sect/client && cargo test` (Linux or WSL) | 3 |
| Controller machine ports, mutual TLS | `cd sect/controller && npm ci && npm run build:server && bash ../../infra/pki/make_home_ca.sh /tmp/pki && bash ../../infra/pki/make_home_ca.sh /tmp/pki_foreign && node tests/mtls.itest.cjs /tmp/pki /tmp/pki_foreign` | 11 checks |
| Digital twin, signed and sealed readings, operation-scoped addresses | `cd digital-twin/backend && pip install -r requirements.txt && python -m pytest -q tests` | 19 |
| 3D twin | `cd 3D-Model && npm ci && npm test` | 48 |

Replay and tamper rejection: the Connector's `proof_replay_window_rejects_duplicates` and
`proof_aead_roundtrip_and_tamper_rejected`. The signed handshake and reset: the Client's tests.

## Evaluation

[`ARTIFACT.md`](ARTIFACT.md) maps each result of the paper, and each later extension, to its command and
results folder.

From the repository root with `PYTHONPATH=continuous-trust-engine`; each script writes one JSON file.

| Result in the paper | Command |
|---|---|
| Laboratory day, detection and ROC | `python experiments/eval_env.py <engine log> <sessions dir> <out.json> --lock <id> --readings <readings.jsonl> --stale-s 15 --hold-s 300` |
| Household, 5 seeds (already in `experiments/data/behaviour/seed1..5`) | `python experiments/gen_behaviour.py experiments/data/engine/engine-20261105.jsonl <seed dir> --seed <1-5>`, then `python experiments/eval_behaviour.py <seed dir> <out.json>` |
| Device world: camera | `python experiments/eval_device.py experiments/data/device/camera_packets.csv <out.json> [packet\|second_sum\|second_mean]` |
| Device world: UNSW | `python experiments/unsw_replay.py extract --pcap <day.pcap> --out <dir>` per capture, then `python experiments/unsw_replay.py run --packets <dir> --annotations <dir> --normal-day 18-10-19 --attack-day 18-10-24 --out <dir>` |
| Device world: N-BaIoT and other detectors | `bash run.sh compare experiments/data/nbaiot` (Docker, 1 core, 512 MB), or `python experiments/compare_models.py --data experiments/data/nbaiot --out <dir>` |
| Per attack and per device | `python experiments/paper_per_attack.py experiments/data/results <out.json>` |
| System baselines | `python experiments/paper_baselines.py experiments/data/results <out.json>` |
| Fusion and decision rule | `python experiments/decision_study.py <out.json>` |
| Ablation, mean and SD over seeds | `python experiments/ablation_per_seed.py <out.json>` |
| Safety rule against learned evidence; override only | `python experiments/isolate_physical.py <out.json>`; `python experiments/ablation_extra_rows.py <out.json>` |
| Guarded learning | `python experiments/guarded_learning.py <out.json>` |
| Decision latency | `python experiments/bench_engine.py <engine log> <seed dir> <out.json> --lock <id>` |
| Hold wait over mutual TLS | `python experiments/bench_hold.py <out.json> <pki dir>` |
| Live enforcement and latency | `docs/RUN.md`, step 9 |

Result folders name the engine by its commit in the development history (`428f7db`, `4d00d7a`). The
gateway in this repository is that code unchanged. The engine adds the ablation-only switch `CTE_UNGATED=1`
(off unless set, used only by `guarded_learning.py`) and, after those runs, the validity gate on lock
resources (`docs/EXPLANATION.md`, section 4), which changes no recorded laboratory-day, household or camera
result.

Expected (final paper): laboratory day 9 of 15 anomalies, 2 of 20 false alarms (AUC 0.825), and 9 of 15
with the safety rule off; household 29 of 35 misuses, 16 of 426 normal requests flagged (AUC 0.931);
camera AUC 0.634; UNSW 42 of 51 attacks (AUC 0.800); guarded learning flags the nightly attack on 50 of 50
nights, ungated on 5 of 50; held lock 0 of 65 attack unlocks executed, not held 30 of 30.

## Formal verification

```bash
docker run --rm -v "$PWD/formal":/formal ocaml/opam:debian-ocaml-4.14 \
  sh -c 'opam install -y proverif.2.05 >/dev/null && eval $(opam env) && \
         proverif /formal/cte_protocol.pv | grep "^RESULT" && \
         proverif /formal/old_handshake_misbinding.pv | grep "^RESULT"'
```

`cte_protocol.pv` (the system as built): 16 queries, all true. `old_handshake_misbinding.pv` (the handshake
before the fix): 3 queries false. The result concerns the protocol model, not the implementation or
physical actuation.

## Data availability

The recorded inputs and every results folder of the paper are in `experiments/data/`. They hold the
testbed's own accounts and devices only.

| Dataset | Location | Used by |
|---|---|---|
| Laboratory day: sensor readings, engine logs, labelled sessions | `experiments/data/20261105-130154_LAB_DAY_ALL/`, `engine/`, `sessions/` | `eval_env.py`, `paper_timeline.py`, `isolate_physical.py`, `bench_engine.py`, `bench_hold.py` |
| Simulated household, 5 seeds | `experiments/data/behaviour/` | `eval_behaviour.py`, `compare_behaviour.py`, `decision_study.py`, `ablation_*.py`, `guarded_learning.py` |
| Camera traffic | `experiments/data/device/` | `extract_camera.py`, `eval_device.py`, `adaptive_attacks.py` |
| Results of every run reported in the paper | `experiments/data/results/` | `paper_per_attack.py`, `paper_baselines.py`, `paper_final_tables.py` |
| UNSW IoT attack traces (Hamza et al., SOSR 2019) | Public, download: https://iotanalytics.unsw.edu.au/attack-data.html, into `experiments/data/unsw/` | `unsw_replay.py extract --pcap <capture> --out <dir>`, then `run --packets <dir> --annotations <dir> ...` |
| N-BaIoT (Meidan et al., 2018) | Public, download: UCI Machine Learning Repository, into `experiments/data/nbaiot/` | `compare_models.py --data experiments/data/nbaiot` |

The two public datasets are not redistributed here (their size and licences); the paths above are
git-ignored.

## Repository layout

```
sect/controller          Controller: console, tokens, policies (etcd), devices (MongoDB), mutual-TLS ports
sect/relay-server        Relay: QUIC routing by device ID, rate limit; never decrypts
sect/connector           Connector (PEP): end-to-end session, per-frame policy, hold, deny list
sect/client              Client Agent: TUN interface, signed end-to-end handshake
continuous-trust-engine  CTE: evidence worlds, fusion, decision, guarded learning; tests
digital-twin/backend     Digital twin, MQTT handling, signed sensor bridge
3D-Model                 3D twin
infra                    Docker Compose files, secure overlay, MQTT ACL, home CA, status tool
scripts/gen-keys.sh      Key and certificate generation
experiments              Evaluation and live measurement scripts
formal                   ProVerif models
docs                     RUN.md (deployment and verification), EXPLANATION.md (modules)
```

## Authors

Muhammad Akash Waris (lead architect and primary developer), Habib, and Abdullah.

## License and citation

MIT License, see `LICENSE`. Citation metadata: `CITATION.cff`.
