# Step 4 (12 Nov 2026): level memory, live flow statistics, and a held-out camera test

## Built

All of this is off by default, and the defaults are unchanged (the 69 earlier tests pass). 78 engine tests
and 21 gateway tests pass in total.
- **Level memory** (`CTE_DEVICE_LEVEL_MEMORY=K`): the release remembers up to K baselines it replaced,
  and the device returns to one when it is back at that level.
- **Fresh release** (`CTE_DEVICE_FRESH_RELEASE=1`): the release starts the trackers fresh. The old
  release left them frozen at the old level, so the post-release band came out about 12 wide.
- **Live flow statistics** (`CTE_DEVICE_FLOW_EXTRACT=1`, `cte/evidence/flowstats.py`): N-BaIoT's 60
  one-directional damped-window features (Kitsune's formulas, checked by hand in a test), computed from
  the packets themselves.
- **Gateway:** it now sends `ts_ms`, `src_port`, `dst_port` and `l4_protocol`. An engine that does not
  use them ignores them.

## N-BaIoT on the 60 live-computable columns (`nbaiot_60col/`)

The 60 columns are exactly the extractor's features.

| | AUC, 60 columns | Episodes in 900 rows | FPR | AUC on 115 columns |
|---|---|---|---|---|
| Autoencoder | 0.992 | 76/80 | 5.4% | 0.992 |
| One-class SVM | 0.988 | 70/80 | 5.1% | 0.987 |
| LOF | 0.988 | 76/80 | 5.0% | 0.988 |
| Isolation forest | 0.974 | 73/80 | 1.6% | 0.953 |
| Engine + flow test | 0.646 | 57/80 | 10.0% | 0.650 (55/80) |
| Engine + hybrid | 0.664 | 37/80 | 6.8% | 0.691 (40/80) |

The subset loses nothing for the offline detectors. `hybrid_fixed.csv` replaces the hybrid row of
`model_comparison.csv`: in that first run the hybrid did not receive the features.

## Camera: tuned on session 3 (`camera_s3_dev/`), reported on session 4 (`report/`)

**Session 3**, where the choice was made:

| Configuration | Normal flagged | Attacks caught |
|---|---|---|
| Current engine, per packet with aggregation | 12.9% | 6/8 |
| Extractor + aggregation | 1.8% | 8/8 |
| Extractor per packet | 48.0% | 8/8 |
| Extractor + hybrid | 13–24% | 8/8 |

Level memory alone changed nothing on session 3. Its false alarms are a 222 s start-up transient, not a
return to a remembered level. The fresh release caught 0 of 8 there: a release fell just before the
injected flood, and the flood was learned during the new warm-up.

**Frozen:** extractor + aggregation.

**Session 4**, held out:

| Configuration | Normal flagged, s4 | Attacks injected into s4, caught |
|---|---|---|
| Paper's per-second engine | 24.7% | 8/8 |
| Current engine, per packet with aggregation | 27.4% | 8/8 |
| **Frozen configuration** | **28.8%** | **6/8** (slow drift 0%, flood ×2 0%) |

**The session 3 gain did not carry over to session 4.**

## Other checks with the frozen configuration

- **Household:** Device-world false alarms on normal test-day requests rose from 1 to 9 on seeds 1–5 and
  on seeds 16–20; the FPR went from 3.8% to 5.6% and from 3.2% to 5.1%, with AUC unchanged.
  Aggregation hurts the phone, as in step 3.
- **Lab day:** identical (9 / 2).

## Conclusion

Nothing is adopted as a default. The improvement on the tuning session did not survive the held-out
session, and the household gets worse.
EOF