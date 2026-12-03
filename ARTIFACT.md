# Artifact: from each result to the command that makes it

Run from the repository root, with the engine importable (`export PYTHONPATH=continuous-trust-engine`) and
`pip install -r continuous-trust-engine/requirements.txt numpy scikit-learn river pandas`.
Inputs are in `experiments/data/`; `R` below means `experiments/data/results`. Commands write to `out/`, so
the committed results are never overwritten.

```bash
export PYTHONPATH=continuous-trust-engine; mkdir -p out/tables out/data out/timeline
LOG=experiments/data/engine/engine-20261105.jsonl     # recorded engine inputs of the laboratory day
LAB=experiments/data/20261105-130154_LAB_DAY_ALL      # the board's readings
LOCK=6ae79d234d7c8bbef59506e0                         # the lock's resource id in those recordings
CAM=experiments/data/device/camera_packets.csv
R=experiments/data/results
```

## Testbed

| What | Command |
|---|---|
| Start the testbed | `bash run.sh setup` (first time; asks for the console administrator), `bash run.sh up` afterwards |
| Mutual TLS and signed sensor readings | `bash run.sh secure on`, then `bash run.sh up` |
| Real sensor board | `bash run.sh sensors COMx` (its own terminal) |
| Check every hop | `bash run.sh e2e` |
| Manual steps, tests | `docs/RUN.md`, `README.md` (Tests) |

## Recorded inputs

| Input | Location |
|---|---|
| Laboratory day: readings, engine inputs, 24 labelled sessions | `$LAB`, `$LOG`, `experiments/data/sessions/` |
| Camera: packet records, four sessions (the video capture itself is not included) | `experiments/data/device/` |
| Household: generator and its five recorded seeds | `experiments/gen_behaviour.py $LOG <dir> --seed <1-5>`; `experiments/data/behaviour/seed1..5` |
| UNSW attack traces (Hamza et al., SOSR 2019); not redistributed | https://iotanalytics.unsw.edu.au/attack-data.html, into `experiments/data/unsw/` |
| N-BaIoT (Meidan et al., 2018); not redistributed | UCI Machine Learning Repository, into `experiments/data/nbaiot/` |

## Detection

| Result | Command | Recorded in |
|---|---|---|
| Laboratory day | `python experiments/eval_env.py $LOG experiments/data/sessions out/lab.json --lock $LOCK --readings $LAB/readings.jsonl --stale-s 15 --hold-s 300` | `$R/2026-11-19_final/core/lab.json` |
| Household, seeds 1 to 5 | `python experiments/eval_behaviour.py experiments/data/behaviour/seed1 out/beh_seed1.json` | `$R/2026-11-19_final/core/beh_seed*.json` |
| Camera | `python experiments/eval_device.py $CAM out/cam.json second_sum` | `$R/2026-11-19_final/core/cam.json` |
| UNSW traces | `python experiments/unsw_replay.py extract --pcap <capture> --out experiments/data/unsw/packets`, then `... run --packets experiments/data/unsw/packets --annotations <dir> --normal-day 18-10-19 --attack-day 18-10-23,18-10-24 --out out/unsw` | `$R/2026-11-19_unsw/variants/FINAL_428f7db/` |
| N-BaIoT, and the offline detectors on four features | `python experiments/compare_models.py --data experiments/data/nbaiot --out out/nbaiot --features engine,s4,uni,all` | engine: `$R/2026-11-19_final/nbaiot_115/`; offline detectors: `$R/model_comparison_laptop_nolimit_2026-11-11/` |
| Detection metrics, ROC data | `python experiments/paper_final_tables.py $R/2026-11-19_final out` | `out/tables/`, `out/data/` |
| Per attack and per device | `python experiments/paper_per_attack.py $R out/per_attack.json` | `$R/2026-11-25_impl_eval/per_attack.json` |
| Three system baselines | `python experiments/paper_baselines.py $R out/baselines.json` | `$R/2026-11-25_impl_eval/baselines.json` |
| Other detectors on the Behaviour inputs | `python experiments/compare_behaviour.py experiments/data/behaviour out/behaviour_cmp` | `$R/model_comparison_edge_115col_2026-11-11/behaviour/` (run of 11 Nov; its engine row predates the final engine) |
| Laboratory timelines | `python experiments/paper_timeline.py $LOG experiments/data/sessions $LAB/readings.jsonl out/timeline --lock $LOCK` | `out/timeline/` |

## Enforcement and overhead

The live rows need the running testbed in secure mode with a signed-in client (`docs/RUN.md`, step 9), so
a rerun gives new timings.

| Result | Command | Recorded in |
|---|---|---|
| Held attack unlocks, 65 trials with the board | `N=30 bash experiments/hold_trials.sh` (`BOARD=0` without the board) | `$R/2026-11-23_hold_trials/` |
| Non-held attacks, legitimate unlocks, engine stopped | `OUT=out/live bash experiments/live_eval.sh` | `$R/2026-11-25_impl_eval/live/` (`attack_notheld`, `legit_*`, `latency_*`) |
| Request latency, 300 samples | `N=300 OUT_FILE=out/latency_samples.json bash experiments/latency_samples.sh` | `$R/2026-11-25_impl_eval/live/latency_samples.json` |
| Engine decision time | `python experiments/bench_engine.py $LOG experiments/data/behaviour/seed1 out/bench_engine.json --lock $LOCK` | `$R/2026-11-25_impl_eval/bench_engine_samples.json` |
| Added wait of a held packet | `bash infra/pki/make_home_ca.sh out/pki && python experiments/bench_hold.py out/bench_hold.json out/pki` | `$R/2026-11-19_final/cost/bench_hold.json` |
| Throughput, Relay bytes, memory; CPU | `bash experiments/bench_throughput.sh`; `bash experiments/bench_cpu.sh` | `$R/2026-11-25_impl_eval/live/throughput.json`, `cpu.json` |

## Ablation and decision rule

| Result | Command | Recorded in |
|---|---|---|
| World removals, override, resident cost | `python experiments/decision_study.py out/decision_study.json` | `$R/2026-11-19_final/decision/` |
| Mean and SD over the seeds | `python experiments/ablation_per_seed.py out/ablation_per_seed.json` | `$R/2026-11-25_impl_eval/ablation_per_seed.json` |
| Safety rule against learned evidence; override only | `python experiments/isolate_physical.py out/isolate_physical.json`; `python experiments/ablation_extra_rows.py out/ablation_extra_rows.json` | same folder |
| Guarded learning | `python experiments/guarded_learning.py out/guarded_learning.json` | same folder |
| Camera adaptive attacks | `python experiments/adaptive_attacks.py $CAM out/adaptive_3.json session-3` | `$R/2026-11-19_final/adaptive/` |

## Formal analysis

ProVerif 2.05: the command in `README.md` (Formal verification). `formal/cte_protocol.pv`: 16 queries, all
true; `formal/old_handshake_misbinding.pv`: 3 false.

## Extensions

| Extension | Command | Recorded in |
|---|---|---|
| Operation-scoped endpoints (one address per operation class) | `bash run.sh segment on` (`off` restores); `docs/RUN.md`, step 8; test `digital-twin/backend/tests/test_op_scope.py` | no results file of its own; the matched trials use its lock address |
| Validity gate: scenarios under three policies | `python experiments/validity_gate_eval.py out/validity_gate.json` | `$R/2026-12-01_validity_gate/` (`validity_gate.json`, `summary.txt`) |
| Validity gate: value and freshness-limit sweep | `python experiments/validity_gate_sweep.py out/sweep.json` | `$R/2026-12-01_validity_gate/` (`sweep.json`, `sweep.txt`) |
| Laboratory day unchanged by the gate | the laboratory-day command above | same decisions as `core/lab.json` |
| Ascon-AEAD128 sealed readings on the ESP32 | `bash run.sh firmware COMx`, `bash run.sh sensors COMx --auth-mode ascon`; with the bridge stopped, `python experiments/bench_ascon_serial.py --port COMx --seconds 60 --out out/ascon.json` | `$R/2026-12-02_ascon/` (`bench.json`; `live_check.json`, a recorded broker check) |
| Matched held and not-held trials (ABBA, 32 and 32, stand-in readings) | segment on, secure mode: `bash experiments/matched_trials.sh`; summary: `python experiments/matched_summary.py $R/2026-12-02_matched` | `$R/2026-12-02_matched/` |

## What no script regenerates

- The bulk transfer that caused a false revocation: an observation from the live testbed, with no results file.
- The 95% Wilson intervals on laboratory recall and false-alarm rate: computed from 9/15 and 2/20.
- Architecture drawing, sensor-board photograph and configuration listing: made by hand.
- Plots: the scripts write their data; the plotting sources are not in this repository.
