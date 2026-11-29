# Step 2 (12 Nov 2026): Behaviour world backoff for a cold pair, and a per-user request rate

The code is ported from the 11 Nov audit's prototype (PR 1, `behaviour_backoff_rate.patch`), with the
same constants, three tests, and a backwards-clock guard on the new rate window. Old = the engine
before this change; new = after.

| Seeds | Engine | TP | FP | TN | FN | Recall | FPR | F1 | AUC |
|---|---|---|---|---|---|---|---|---|---|
| 1-5 (the paper's) | old | 73 | 16 | 410 | 157 | 0.317 | 3.8% | 0.458 | 0.654 |
| 1-5 | new | 195 | 16 | 410 | 35 | 0.848 | 3.8% | 0.884 | 0.931 |
| 11-15 (the audit's held-out seeds) | old | 76 | 13 | 403 | 154 | 0.330 | 3.1% | 0.477 | 0.664 |
| 11-15 | new | 189 | 15 | 401 | 41 | 0.822 | 3.6% | 0.871 | 0.929 |
| 16-20 (fresh, generated and run once after the code was frozen) | old | 80 | 14 | 420 | 150 | 0.348 | 3.2% | 0.494 | 0.655 |
| 16-20 | new | 195 | 14 | 420 | 35 | 0.848 | 3.2% | 0.888 | 0.933 |

**Seeds caught per anomaly kind (of 5), old → new:**
- Seeds 1–5: night unlock 5 → 5; guest at night 1 → 5; two hours early 0 → 0; burst 2 → 5 (26 → 133
  of 150 requests); resident 2 at 01:00 5 → 5; resident 1 views the twin on a weekday 0 → 4; stolen
  token 5 → 5.
- Seeds 16–20: guest 4 → 5, burst 3 → 5 (27 → 134 of 150), weekday view 0 → 4; the rest are unchanged.

**What did not change:**
- False alarms on normal test days have the same count, from the same worlds.
- Lab day (`lab.json`): identical in every decision and every world's lowest evidence (9 / 2).
- Cost (`bench_old.json`, `bench_new.json`, this laptop):
  - lab-day median 0.281 → 0.279 ms
  - household median 0.163 → 0.170 ms
  - peak memory 0.63 → 0.64 MiB

**Comparison with other detectors** (`comparison/`): the engine row moves from 0.654 to 0.931. It is
now above every unsupervised detector on the world's own inputs (the best, isolation forest, has
0.803), at the lowest false-alarm rate.

**Limits:**
- Every seed comes from the same generator, with the same seven anomaly kinds. This shows that the two
  gaps are closed for those kinds, not that the world generalises to other households.
- The audit shaped the rate mechanism while looking at seeds 1–10. Seeds 11–15 and 16–20 were not
  used to choose anything.
- "Two hours early" is still missed.
- `eval/` holds every per-seed report.
