# Engine fixes, 6 Nov 2026: before and after

Internal notes. This folder is git-ignored (`experiments/data/`). Engine evaluation detail belongs on
`research-notes`, not on `master`, and stays out of committee documents (supervisor's rule).

Every number below comes from a JSON file in this folder. "Before" is the engine at `991a503`
(master, 5 Nov). The original N-BaIoT harness reproduces the published September results exactly
(`nbaiot/before.json` = `nbaiot/fix3_band_floor_published.json` for every device).

## What changed in the code (uncommitted)

| # | Change | Where |
|---|---|---|
| 1a | Device warm-up waits until the 60 s rate window is full | `cte/evidence/device.py` |
| 1b | Bounded release of decision-gated learning: a deviation held out of learning for the hold time (900 s by default, 300 s in the first commit) with no other world flagging the same device starts one fresh warm-up; strict gating resumes after it. Drift test (Page-Hinkley) restarts with it. Same rule for continuous sensors and, per value, for the occupancy/alarm priors | `device.py`, `environment.py`, `base.py` (corroboration) |
| 2 | On/off sensors (motion, contact, light, flame, smoke, gas) never enter the continuous path. Flame/smoke/gas are judged as preconditions, latched 60 s after their last "on", evidence floored at 0.15 (step-up, never revoke on its own) | `environment.py` |
| 3a | A sensor the home has reported before and that is now missing gives evidence 0.15 (step-up) | `environment.py` |
| 3b | Arming the alarm ends the occupancy hold | `digital-twin/backend/backend/cte/publisher.py` |
| 3c | Replay can re-apply the twin's `SENSOR_STALE_S` / `OCCUPANCY_HOLD_S` with the twin's own code; values 15 s / 300 s as chosen in `docs/EXPERIMENTS.md` on 4 Nov, not tuned | `experiments/eval_env.py` |

Tests: 41 existing + 12 new (`tests/test_phase8_real_data_fixes.py`) pass. The 7 new tests of new
behaviour fail on the old engine; the 5 guard tests pass on both. Twin self-checks pass.

## Environment world, lab day (24 sessions, 35 labelled steps with requests)

| Run | Anomaly steps flagged | Normal steps flagged |
|---|---|---|
| A. Before | 7/15 (5 for the right reason) | 10/20 |
| B. Fix 2 only | 8/15 | 10/20 |
| C. Fixes 1+2 | 8/15 | 10/20 |
| E. Fixes 2+3 | 9/15 | 4/20 |
| **D. All fixes** | **9/15 (8 for the right reason)** | **4/20** |

All fixes, per anomaly: A01 unlock while away and armed 3/3 (safety rule), DHT11 warmed 2/2, USB
unplugged 2/2 (sensors silent; was 0/2), B01 slow warming 1/1 (humidity; was flagged for the wrong
reason), F02 repeat flagged but its worst reason is occupancy, not gas. Missed: LDR covered 0/2,
spoofed 80 °C 0/2 (overwritten by the board within 2 s), F01 and the first F02.

The F01/F02 misses are in the data, not the engine: the flame sensor first fired 4 s after F01's
unlock, and the gas sensor 33 s after the first F02's unlock.

Remaining false alarms: S04/E1 and the E1 empty-room redo (occupancy "away" is rare for the lock:
every packet to it counts as an actuation, REMAINING.md S1), S01/E2 and S01/E3 (Behaviour world,
out of sequence). The release (1b) changes nothing here: every lab step is shorter than 300 s.

## Device world, Wi-Fi camera (214,691 packets, 4 sessions, 2.5 h)

Learn sessions 1–2, normal = unseen sessions 3–4, attacks injected into session 3. Device world alone.

| Unit | Engine | Normal flagged (s3 / s4) | Attacks |
|---|---|---|---|
| bytes per second | before | 100% / 100% | all "detected", meaningless |
| bytes per second | warm-up fix only | 100% / 100% | same |
| **bytes per second** | **all fixes** | **15.7% / 0.5%** | floods ×3–×20 and oversized in 3.6–5.6 s; slow drift in 80 s; **missed: flood ×2, beacon replacing the stream** |
| per packet | before | 100% / 99.9% | meaningless |
| per packet | all fixes | 62% / 27% | floods in 2–19 s, drift in 62 s; oversized and beacon effectively missed |
| mean size per second | all fixes | 0.5% / 0% | floods invisible by construction (one event per second) |

Root cause found: the 60-packet warm-up ended after ~2 s, on a rate of ~238/min while the real rate
is ~1,500/min; the gate then froze the baseline (1% of events learned).

## Device world, N-BaIoT (9 devices, harness from `research-notes`)

| | Before | All fixes |
|---|---|---|
| Mean evidence AUC, clock restarts per attack (as published) | 0.799 | 0.638 |
| Mean evidence AUC, continuous clock | 0.645 | 0.577 |
| Devices with benign traffic pinned/flagged (saturated) | 3, 4 (and 6 with continuous clock) | 8 |
| Benign traffic flagged at the decision line (<0.25), continuous clock | dev 3: 100%, dev 4: 100%, dev 8: 92% | ≤3.2% on every device |
| Attack classes detected with ≤3.2% benign flagged | 6 (dev 1: 3, dev 9: 3) | 8 (dev 1: 3, dev 4: 3, dev 6: 2) |

Why the AUC drops: an attack held out of learning for 300 s with nothing else objecting is
re-baselined and stops being flagged (device 1, mirai.udp: mean evidence 0.025 for the first 300
rows, then absorbed). AUC scores the whole 50-minute attack, so it counts that. The warm-up fix
alone changes only device 9 (0.92 → 0.50): its earlier band was widened by the rate ramp artifact.

A magnitude-limited release (never absorb a deviation that mostly scored below the revoke line 0.10)
was tried on a copy: camera and lab identical, N-BaIoT 0.663 (restart clock) / 0.517 (continuous),
devices 3 and 4 saturated again. Not applied.

## Hold-time sweep and the chosen value (900 s)

The sections above were measured at a 300 s hold (committed as `75e62a5`). The team then chose
900 s from this sweep. It was chosen after seeing these results, so the paper reports the whole
table as a sensitivity analysis.

| Hold | N-BaIoT AUC (restart / continuous clock) | N-BaIoT saturated devices | Camera normal flagged (s3 / s4) | Camera attacks caught | Lab day |
|---|---|---|---|---|---|
| Original engine | 0.799 / 0.645 | 3, 4 | 100% / 100% | 8/8, meaningless | 7/15, 10/20 |
| off (strict, with warm-up fix) | 0.750 / 0.676 | 3, 4, 9 | 100% / 100% | 8/8, meaningless | not run |
| 300 s | 0.638 / 0.577 | 8 | 15.7% / 0.5% | 6/8 | 9/15, 4/20 |
| **900 s (default)** | **0.709 / 0.656** | 8 | **12.6% / 0.4%** | 6/8 | **9/15, 4/20** |
| 1800 s | 0.779 / 0.688 | 8, 9 | 85.3% / 0.4% | 8/8 | not run |

Files: `nbaiot/nb_*.json`, `nbaiot/cam_*.json`, `nbaiot/lab_900.json`. The engine's default reproduces
the 900 s rows exactly.

The release still trades two failure modes. Without it, a real device whose normal changes is
flagged forever (camera 100%; N-BaIoT devices 3/4). With it, a single-world attack that persists
15 minutes uncorroborated is absorbed. Under enforcement the first flag already steps up or revokes
within seconds, but a paper reporting full-window AUC must state the cost.

## Limits of this evaluation

- Lab: small counts (9 unlocks while armed, a few flame and gas events), steps of 1–5 min.
- Camera: one camera, attacks injected, Device world alone (stricter than the full system, where
  three other worlds also count).
- N-BaIoT: payload feature only, synthetic 1-row-per-second clock (no real timestamps).

## Update: idle clock, request-level sequence, Behaviour dataset (uncommitted)

Two more engine bugs, found by the Behaviour dataset:
- The release clock kept running while a device sent nothing, so a device sending a few requests a
  day re-baselined on its next small deviation and kept falling back into warm-up. A silence longer
  than the hold now restarts the clock (Device world and Environment sensors).
- The Behaviour world's sequence model counted packets as actions (about 7 per request), so every
  switch of resource looked rare. Packets to the same resource no more than 2 s apart are now one
  action.

Results with both (files in `v3_idle_clock_and_sequence/`):

| Dataset | Before this update | After |
|---|---|---|
| Lab day | 9/15 caught, 4/20 normal flagged | **9/15, 2/20** (Behaviour false alarms on S01/E2, S01/E3 gone) |
| Camera bytes/s, normal flagged s3 / s4 | 12.6% / 0.4% | **12.6% / 24.7%** (worse: the earlier s4 number was helped by the idle-clock bug, which re-baselined at the start of each session) |
| Camera per packet | 62% / 27% (at 300 s) | 82% / 51% |
| N-BaIoT AUC | 0.709 / 0.656 | 0.709 / 0.656 (no idle gaps in that data) |

Behaviour dataset (`experiments/gen_behaviour.py`, `eval_behaviour.py`): 14 normal days plus 7 test
days, 3 users, every request a real lab-day burst; only dates and times are generated from assumed
routines. 5 seeds. Whole engine minus Environment:
- normal test-day requests flagged: 1.2–7.1% (0.14–0.86 per day), all by the hour model
  (resident 1's every-other-night 22:00 check and weekend mornings; the model has no weekday notion)
- caught: night unlock 5/5, resident 2 at 1 AM 5/5, stolen token from a new device at night 5/5,
  guest at night 1/5 (the guest visits about 3 days a week, so its hour model rarely reaches 7 days),
  burst at a usual hour 2/5, two hours early 0/5 (hour smoothing reaches ±2 h), new resource for a
  user 0/5 (a new user-resource pair is in warm-up by design)

## Paper metrics (engine at 37c4c63, `experiments/metrics.py`, output `v3_idle_clock_and_sequence/metrics.json`)

| Dataset (unit) | TP | FP | TN | FN | Accuracy | Precision | Recall | FPR | F1 | AUC |
|---|---|---|---|---|---|---|---|---|---|---|
| Environment, lab day (labelled step) | 9 | 2 | 18 | 6 | 0.771 | 0.818 | 0.600 | 0.100 | 0.692 | 0.825 |
| Behaviour, 3 users × 5 seeds (request on a test day) | 73 | 16 | 410 | 157 | 0.736 | 0.820 | 0.317 | 0.038 | 0.458 | 0.654 |
| Device, camera bytes/s (event, 8 attacks pooled) | 771 | 1153 | 4447 | 339 | 0.778 | 0.401 | 0.695 | 0.206 | 0.508 | 0.699 |
| Device, N-BaIoT (row, step-up line, continuous clock) | 7201 | 201 | 53799 | 232799 | 0.208 | 0.973 | 0.030 | 0.004 | 0.058 | 0.709 / 0.656 |

Behaviour recall per request is dominated by the 30-request burst (150 of 157 FN); per anomaly
instance it is 18/35 (night anomalies 16/20). N-BaIoT accuracy is low because attack rows outnumber
benign rows 4:1 and the Device world alone, on one payload feature, crosses the step-up line for 3%
of attack rows. Prevalence differs per dataset, so precision is not comparable across rows.
