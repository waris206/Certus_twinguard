# Final reruns for the paper (19 Nov 2026), engine 428f7db

Engine: commit 428f7db (post-release calibration, hold-start rule at band value 0.75, escalation reset,
drift threshold 16, band width 0.9; the recovery rule dropped). Every number in paper/draft3 that involves
the Device world comes from here or from `../2026-11-19_unsw/variants/FINAL_428f7db/` (UNSW).

| Folder | What | Command |
|---|---|---|
| `core/` | lab day, household (5 seeds), camera per second, metrics | eval_env.py, eval_behaviour.py, eval_device.py second_sum, metrics.py |
| `camera/` | camera per packet, per packet aggregated, one-class SVM (docker, scikit-learn) | eval_device.py packet; `CTE_DEVICE_AGGREGATE_S=1`; `CTE_DEVICE_SCORER=ocsvm` |
| `sweep/` | camera hold-time sweep (300, 1800, off; 900 = core) | `ADAPT_AFTER_S=...` eval_device.py |
| `frozen/` | live 60-statistic extractor, tuned on session 3, held out on 4, household | `CTE_DEVICE_FLOW_EXTRACT=1 CTE_DEVICE_AGGREGATE_S=1`, `INJECT_SESSION=session-4` |
| `adaptive/` | RQ6 on sessions 3 and 4 | adaptive_attacks.py |
| `decision/` | RQ7 (docker, scikit-learn) | decision_study.py |
| `nbaiot_115/` | N-BaIoT, full 115-column copy: engine rows, release off, hold sweep (accuracy) | compare_models.py, `--pin-core`, `ADAPT_AFTER_S` |
| `nbaiot_115_timing_core0/` | the four timed engine rows, one at a time on core 0, testbed paused | same |
| `cost/` | decision cost (deployed image, core 0) and held-packet wait (mutual TLS) | bench_engine.py, bench_hold.py |
| `paper_res/` | inputs assembled for paper_tables.py / paper_figures.py | gen_paper_tables.py (scratch) |

Accuracy rows of `nbaiot_115/` were run six at a time pinned to separate cores; their ms/row is not used
(the CPU is a hybrid i5-1235U). The paper's ms/row and peak MB come from `nbaiot_115_timing_core0/`.

Not rerun: the live testbed table (no sensor board; its latency was measured with the previous engine,
which the paper says), the tunnel latency rows (network, not the engine), and the offline detectors of
the N-BaIoT and household tables (they do not use the engine).
