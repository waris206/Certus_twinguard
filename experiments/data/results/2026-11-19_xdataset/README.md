# Device-world release upgrades across every dataset (19 Nov 2026, uncommitted, under review)

Engine: `continuous-trust-engine/cte/evidence/device.py` (working tree). One configuration for every
dataset. Measured with environment variables; since then C2 is the engine's default (hold resets on,
`PH_LAMBDA` 16, `BAND_SCALE` 0.9; the Day-1 floor stays off). `defaults_check/` reruns lab, household
and camera with no variables set and matches C2 exactly; so do UNSW LIFX and Echo. To rerun the older
columns on today's engine: `fix_only` = `CTE_DEVICE_HOLD_RESET=0 CTE_DEVICE_PH_LAMBDA=12
CTE_DEVICE_BAND_SCALE=1.0`; `before_head` = also `CTE_DEVICE_RELEASE_CALIB=0` (or the committed engine).

| Folder | Engine |
|---|---|
| `before_head/` | the committed engine (HEAD 23a72ca); reproduces every paper number |
| `fix_only/` | + post-release calibration fix (on by default in the working tree) |
| `C1_fix_hold_l16/` | + `CTE_DEVICE_HOLD_RESET=1 CTE_DEVICE_PH_LAMBDA=16` |
| `C2_fix_hold_l16_b09/` | + `CTE_DEVICE_HOLD_RESET=1 CTE_DEVICE_PH_LAMBDA=16 CTE_DEVICE_BAND_SCALE=0.9` (chosen) |
| `C3_fix_hold_l20/` | + `CTE_DEVICE_HOLD_RESET=1 CTE_DEVICE_PH_LAMBDA=20` |

Each folder: `lab.json` (experiments/eval_env.py), `beh_seed1..5.json` (eval_behaviour.py), `cam.json`
(eval_device.py, second_sum), `metrics.json` (metrics.py), `nbaiot/` (compare_models.py,
`--features engine,s4 --models certus_engine,certus_engine_flow`, certus-compare image). Table:
`summary.csv` (experiments/xdataset_summary.py). UNSW: `../2026-11-19_unsw/variants/` (sweep) and
`variants/FINAL_C2_full/` (the chosen configuration, every view, feature set and release mode).

C2 was chosen on UNSW alone (largest release-on catch rate with quiet-device normal-day false alarms
under 3%), then run unchanged on the other datasets.

## Before vs after (C2)

| Dataset | Metric | Before | After |
|---|---|---|---|
| UNSW, traffic to the device, 1 col | AUC / caught, release on | 0.580 / 12 of 51 | 0.849 / 45 of 51 |
| | AUC / caught, release off | 0.827 / 38 | 0.826 / 43 |
| | AUC / caught, fresh release | 0.611 / 16 | 0.714 / 23 |
| | normal-day false alarms, quiet devices (mean / worst) | 0% / 0% | 1.0% / 2.4% |
| | normal-day false alarms, Chromecast | 9.0% | 30.4% |
| UNSW, traffic to the device, 4 col | AUC / caught, release on | 0.586 / 7 | 0.784 / 37 |
| | AUC / caught, fresh release | 0.598 / 31 | 0.865 / 45 |
| UNSW, the device's own traffic, 1 col | AUC / caught, release on | 0.701 / 22 | 0.624 / 31 |
| Household, 5 seeds | anomalies caught; FPR; AUC | 29/35; 3.76%; 0.931 | same |
| Lab day | anomalies caught; normal flagged | 9/15; 2/20 | same |
| Camera | attacks flagged during the attack / at any time | 6/8 / 7/8 | 7/8 / 8/8 |
| | normal flagged, session 3 / 4 | 12.6% / 24.7% | 0.0% / 0.8% |
| | AUC | 0.699 | 0.634 |
| N-BaIoT, 1 col | AUC full / first 900; episodes; FPR | 0.656 / 0.762; 9/80; 0.37% | 0.731 / 0.804; 20/80; 4.34% |
| N-BaIoT, 4 col | AUC full / first 900; episodes; FPR | 0.692 / 0.957; 55/80; 5.07% | 0.683 / 0.965; 55/80; 4.67% |

Not adopted: Day-1 floor (UNSW release on 0.653 -> 0.599 alone, iHome 0.04 with the hold resets);
tighter drift tests (lambda 8-12) and band 0.8 (one quiet device 4.7%, over the budget).
Lab and household do not move because their alarms come from the other worlds, not the Device world.
