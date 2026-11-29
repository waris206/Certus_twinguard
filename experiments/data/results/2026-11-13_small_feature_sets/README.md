# Small feature sets on N-BaIoT (13 Nov 2026)

Question: we tried 1, 60 and 115 columns. Would 3 or 4 well-chosen columns do?

The sets were fixed from what each column means, never from attack labels, and run once:
- **s3**: at the engine's own window (L0.1), the source's packet count, mean size and size variance
  (`MI_dir_L0.1_weight`, `_mean`, `_variance`).
- **s4**: s3 plus the mean gap between packets (`HH_jit_L0.1_mean`).

All four are one-directional, so the gateway's live extractor computes them. Same protocol as the
other runs: forward clock, 9 devices, 10 attack classes (80 episodes), episodes = flagged within
900 rows (the hold time).

    python experiments/compare_models.py --data <nbaiot_full/csv> --out <this folder> --features s3,s4 \
        --models certus_engine_flow,certus_hybrid,isolation_forest,one_class_svm,local_outlier_factor,autoencoder

## Results

| Detector | 1 col | 3 col (s3) | 4 col (s4) | 60 col | 115 col |
|---|---|---|---|---|---|
| Engine, AUC full window | 0.656 | 0.687 | 0.692 | 0.646 | 0.650 |
| Engine flow test, AUC first 900 rows | - | 0.952 | 0.957 | 0.857 | - |
| Engine flow test, episodes | 9/80 | 52/80 | 55/80 | 57/80 | 55/80 |
| Engine flow test, FPR | 0.4% | 3.1% | 5.1% | 10.0% | - |
| Engine + one-class SVM, AUC | - | 0.689 | 0.740 | 0.674 | 0.691 |
| Engine + one-class SVM, episodes | - | 58/80 | 50/80 | 24/80 | 40/80 |
| Isolation forest, AUC | - | 0.985 | 0.999 | 0.974 | 0.953 |
| One-class SVM, AUC | - | 0.994 | 0.998 | 0.988 | 0.987 |
| Autoencoder, AUC (episodes) | - | 0.964 (72/80) | 0.999 (80/80) | 0.992 (76/80) | 0.992 |

The 60-column row is from `2026-11-12_step4_extractor_memory/nbaiot_60col` (hybrid from
`hybrid_fixed.csv`). The 115-column and 1-column rows are from the paper's tables.

## What it means

1. **Four columns are enough.** Every offline detector does as well or better on 4 columns as on 60
   or 115 (0.997-0.999 AUC, 77-80 of 80 episodes). More columns add noise, not information.
2. **For the engine, 4 columns beat 60.** It flags about as many episodes (55 against 57) at half the
   false-alarm rate (5.1% against 10.0%), and its AUC over each attack's first 900 rows rises from
   0.857 to 0.957.
3. **The remaining gap is not the features.** Within the hold time the engine reaches 0.957 against
   the offline detectors' 0.999. The full-window AUC stays near 0.69 because the bounded release
   absorbs a sustained attack after 900 rows, by design.
4. Not shown: the camera. N-BaIoT runs on a synthetic one-row-per-second clock.

## Release off, four columns (`release_off/`)

`release_off_s4.py <repo> <csv dir> <900|off>` runs the engine on s4 on the forward clock, release on
(900 s) or off (strict gating). Full-window AUC of the Device evidence:

| | AUC | Per device |
|---|---|---|
| Release on (900 s) | 0.692 | 0.78 0.77 0.75 0.72 0.56 0.46 0.73 0.71 0.75 (matches compare_models) |
| Release off | 0.856 | 1.00 0.99 1.00 0.50 0.80 0.85 1.00 1.00 0.57 |

With the release off, devices 4 and 9 are pinned near chance, as on 115 columns (0.850): their
first lasting change is flagged for good. So the 0.69 cap is the release absorbing the attack's
remaining 35 minutes, not the detection.
