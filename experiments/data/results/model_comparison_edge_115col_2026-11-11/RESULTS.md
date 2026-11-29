# Other detectors, the flow test and the hybrid (11 Nov 2026)

Every number comes from a file in this folder.

- **Split:** the paper's N-BaIoT split (`experiments/compare_models.py`), with all 115 columns from the
  UCI download. That download matches the old 4-column copy row for row.
- **Edge setup:** `bash run.sh compare`. Each model runs in its own process with one thread, pinned to
  one core, and its peak memory is checked against 512 MB. WSL's kernel ignores `docker --memory` and
  rejects `--cpus`, so these limits are measured, not enforced.

## N-BaIoT, 9 devices (`model_comparison.csv`, `hybrid/model_comparison.csv`)

| Model | Labels | Online | AUC, 1 col | AUC, 115 col | FPR (115) | ms/row | Peak MB |
|---|---|---|---|---|---|---|---|
| Random forest | yes | no | 0.916 | 1.000 | 2.3% | 4.6 | 308 |
| Autoencoder | no | no | – | 0.992 | 5.0% | 0.18 | 262 |
| Local outlier factor | no | no | 0.806 | 0.988 | 3.4% | 1.0 | 279 |
| One-class SVM | no | no | 0.753 | 0.987 | 4.6% | 0.26 | 269 |
| Isolation forest | no | no | 0.875 | 0.953 | 1.8% | 4.4 | 272 |
| Half-space trees, frozen | no | no | 0.813 | 0.853 | 2.5% | 0.02 | 285 |
| Certus engine (paper) | no | yes | 0.709 | – | (0.37% at 1 col) | 0.16 | 191 |
| Certus + flow Mahalanobis | no | yes | – | 0.811 | 5.8% | 0.12 | 270 |
| **Certus hybrid (one-class SVM on gated traffic)** | no | yes | **0.800** | **0.812** | 3.3% (1 col) / 3.8% | 0.33–0.36 | 186–270 |
| Half-space trees, learn everything | no | yes | 0.078 | 0.259 | 4.2% | 0.03 | 277 |

The continuous-clock protocol gives lower numbers:

| Model | Continuous-clock AUC |
|---|---|
| Engine | 0.656 |
| Flow test | 0.650 |
| Hybrid | 0.674 (1 col) / 0.693 (115 col) |

**Diagnosis.** The flow engine reaches 0.850 with the 900 s release turned off, but devices 4 and 9 lock
at about 0.5. Each test attack lasts 3,000 rows at one row per second, and the release absorbs anything
that persists past 900 s. That gate/release trade-off, not the signal, is what caps the online numbers.

## Wi-Fi camera, bytes per second (`hybrid/camera_lab/cam_*.json`)

The hybrid-off run reproduces the paper's file exactly.

| | Paper engine | Hybrid |
|---|---|---|
| Unseen normal session 3, seconds flagged | 12.6% | **3.0%** |
| Unseen normal session 4, seconds flagged | 24.7% | **1.8%** |
| False alarms per hour, s3 / s4 | 5.68 / 2.92 | 1.89 / 1.95 |
| Attacks flagged inside the attack window | 6/8 | **8/8** |
| D4 beacon hijack | missed | caught in 7.6 s, 98% of the window |
| D5 flood ×2 | missed | caught in 44.6 s, 25% |
| D3 slow drift to ×2 | 80.6 s, 87% | **378.6 s, 1.5%** (worse) |
| D5 flood ×5 / ×10, share flagged | 95% / 95% | 53% / 93% |

## Lab day (`hybrid/camera_lab/lab_*.json`, settings stale 15 s / hold 300 s as in the paper)

- With the hybrid off, the run matches the paper step for step: 9 of 15 anomalies detected, 2 of 20
  normal steps flagged.
- With the hybrid on, nothing changes: 0 of 35 labelled steps differ in decisions or in any world's
  lowest evidence.
- The safety rules are untouched:
  - unlock while away still gives REVOKE (`dangerous_precondition`), on E1, E2 and E3
  - flame and gas still give a step-up
  - board unplugged still gives `sensors_silent`
- The lab day has too few gateway events per device for the hybrid to change anything. So this run shows
  the hybrid breaks nothing there; it does not show a benefit.

## Engine change

All of this is in `cte/evidence/device.py`; tests are in `tests/test_phase9_flow_features.py`. 59 tests pass.

- `TelemetryEvent.flow_features` is optional.
- `_EWMahalK` is the k-feature Mahalanobis test.
- `_OneClassScorer` is the hybrid:
  - training: a one-class SVM (nu 0.01, RBF) on a reservoir of the last 1,000 events the gate allowed,
    with the first fit at 60 and a refit every 250
  - score: −log of the kernel sum, in units of its training spread
  - learning: flagged events never enter its training set
  - release: the reservoir is cleared when the release re-baselines
- The hybrid is opt-in: `DeviceEvidence(scorer="ocsvm")` or `CTE_DEVICE_SCORER=ocsvm`. Using it needs
  scikit-learn in the engine image.
- One design fix was made during testing, on synthetic data only. The SVM's raw score is bounded and could
  not reach the step-up line, so the score is now −log of the kernel sum.

## Behaviour world, 5 seeds of the simulated household (`behaviour/`, `experiments/compare_behaviour.py`)

**Setup.**
- **Unit and measure:** the paper's, from `metrics.py`: one request on a test day, pooled over the
  5 seeds, so 426 normal and 230 anomalous requests. The 35 anomaly instances are 7 kinds × 5 seeds.
- **Engine row:** the Behaviour world alone gives the AUC, and the full engine (Identity, Behaviour,
  Device) gives the counts. It reproduces the paper: AUC 0.654 (0.653), TP 73, FP 16, TN 410, FN 157,
  and 18 of 35 instances.
- **Other detectors:** one model per user. They fit on the normal requests of training days 1–11,
  and the alarm line is the 99th percentile on days 12–14.
- **Random forest:** trained with labels on the other four seeds, so it has seen these exact
  attack kinds.
- **Feature sets:**
  - "engine": hour, resource, and the previous resource. This is what the Behaviour world reads.
  - "all": those plus weekend, gap, requests in the last 10 minutes, a known-device flag, and
    packets. The last two overlap the Identity and Device worlds.

| Detector | Features | AUC | FPR | Recall (requests) | Instances caught |
|---|---|---|---|---|---|
| **Certus (Behaviour world; full engine for the counts)** | engine | **0.654** | **3.8%** | 0.317 | 18/35 |
| Isolation forest | engine | 0.803 | 4.7% | 0.091 | 10/35 |
| Half-space trees, ungated | engine | 0.723 | 8.2% | 0.152 | 15/35 |
| One-class SVM | engine | 0.667 | 10.1% | 0.304 | 27/35 |
| Local outlier factor | engine | 0.603 | 5.6% | 0.165 | 17/35 |
| Autoencoder | engine | 0.600 | 7.5% | 0.252 | 23/35 |
| Random forest (labels, other seeds) | engine | 0.918 | 1.2% | 0.761 | 34/35 |
| Autoencoder | all | 0.965 | 9.1% | 0.874 | 30/35 |
| One-class SVM | all | 0.932 | 14.3% | 0.883 | 30/35 |
| Local outlier factor | all | 0.927 | 4.0% | 0.800 | 23/35 |
| Isolation forest | all | 0.762 | 2.8% | 0.065 | 10/35 |
| Half-space trees, ungated | all | 0.736 | 4.5% | 0.104 | 13/35 |
| Random forest (labels, other seeds) | all | 0.997 | 0.0% | 0.991 | 35/35 |

**Seeds caught per anomaly kind (of 5):**

| Kind | Engine | Best unsupervised detector, "engine" features | Best unsupervised detector, "all" features |
|---|---|---|---|
| B1 night unlock 03:10 | 5 | 4 (OCSVM) | 4 |
| B2 guest 02:30 | 1 | 5 (OCSVM, LOF, AE) | 5 |
| B3 two hours early | 0 | 4 (OCSVM) | 2 |
| B4 30-request burst | 2 | 0 (all) | 5 (OCSVM, LOF, AE) |
| B5 resident 2 at 01:00 | 5 | 5 | 5 |
| B6 resident 1 views the twin, weekday 11:00 | **0** | **5 (every unsupervised detector)** | 5 |
| B7 stolen token, new device | 5 | 4 (OCSVM) | 4 |

**Reading.**
- **On the same inputs,** the engine has the lowest false-alarm rate (3.8%) but not the best AUC.
  Isolation forest ranks better (0.803), and the one-class SVM catches more instances (27 of 35)
  at 2.7 times the false alarms.
- **B6 shows a concrete design gap.** The hour model is per (user, resource), and a pair with fewer
  than 7 days of history is cold, so it scores neutral instead of unusual. Resident 1 viewed the twin
  0–3 times in training. Any detector that treats a rarely used pair as unusual catches it 5 of 5.
- **B4 (the burst) is 150 of the 230 anomalous requests.** It needs the request rate, which the
  Behaviour world does not read. With the "all" features, the autoencoder, one-class SVM and LOF
  reach 0.93–0.97, mostly through the rate, gap and device inputs.
- **Ungated half-space trees do not collapse here** (0.72–0.74). Each user sees only one or two short
  anomalous visits on the test days, so there is little to learn from. The poisoning effect needs a
  long attack, as on N-BaIoT.
- **The data is our own generated routines.** A change to the engine chosen on these seeds would be
  tuned on its own test. Any fix should be designed from the gap, not from these numbers, and checked
  on held-out seeds.
- **The paper had the label wrong.** Its table described B6 as "a resource it never used". That is not
  true in seeds 2–4, so it was corrected on 11 Nov to "views the 3D twin, weekday 11:00".
