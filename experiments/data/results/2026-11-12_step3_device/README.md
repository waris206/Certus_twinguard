# Step 3 (12 Nov 2026): per-second aggregation in the engine, and gated half-space trees

Both are new opt-in Device-world options in `cte/evidence/device.py`:
- `aggregate_s` / `CTE_DEVICE_AGGREGATE_S=1`
- `scorer="hst"` / `CTE_DEVICE_SCORER=hst`

Their constants were fixed before this run, and 4 tests are in `tests/test_phase12_aggregation_hst.py`.
One design correction was found on that synthetic test, as with the hybrid: the trees' raw score sits
near 1 for almost every point, so it is now scored as −log(1 − s). **Neither option is adopted as a
default.** The reasons are below.

## Camera, on the unit the gateway really emits (one event per packet)

| Configuration | Normal flagged, s3 / s4 | Attacks caught in window | Beacon | Flood ×2 | Slow drift |
|---|---|---|---|---|---|
| Engine, no aggregation (audit) | 82% / 51% | | | | |
| **Engine + aggregation** | **12.9% / 27.4%** | 6/8 | missed | missed | 79.9 s, 82% |
| Engine + aggregation + hybrid | 16.0% / 27.1% | 8/8 | 6.0 s, 98% | 15.7 s, 77% | 57 s, 12% |
| Engine + aggregation + gated trees | 58.5% / 26.7% | 7/8 | 0% in window | 5.7 s, 31% | 6.7 s, 91% |
| Engine + aggregation, **rate only** | **7.5% / 3.6%** | **8/8** | **90%** | | |
| Engine + aggregation, payload only | 12.8% / 27.4% | 6/8 | 0% | | |

For reference, on the per-second unit built offline (the paper's camera table):

| Configuration | Normal flagged, s3 / s4 | Attacks caught | Slow drift |
|---|---|---|---|
| Engine | 12.6% / 24.7% | 6/8 | |
| Engine + hybrid | 3.0% / 1.8% | 8/8 | |
| Engine + gated trees | 13.0% / 24.4% | 7/8 | 1.8% |

**Reading:**
- Aggregation makes the deployed unit behave like the evaluated one: 82% / 51% falls to 12.9% / 27.4%,
  close to the paper's per-second 12.6% / 24.7%. The rate also becomes a real feature.
- **The hybrid's camera result does not carry over to the deployed unit.** It was 3.0% / 1.8% only
  because the per-second unit kept the rate constant.
- The best camera configuration on the deployed unit is aggregation with the rate alone. It was found
  by looking at this one camera, so it is a finding to test on another device, not a result to claim.

## Household and lab day, with aggregation

- **Household, seeds 1–5:** false alarms rose from 16 to 26 (FPR 3.8% → 6.1%), all ten extra from the
  Device world. AUC 0.931 is unchanged.
  The phone sends a few packets per request, so a bucket is a whole request. Its byte total varies
  from one request to the next, and the drift test fires on it. A request's first packet also carries
  the verdict of the previous request's last second.
  **In deployment the Device world sees exactly this kind of device: the resident's phone** (the
  gateway reports only remote-client packets). So aggregation would hurt the deployed system as it
  is today.
- **Lab day:** identical (9 / 2, every device evidence unchanged). There are too few events per device
  for aggregation to act.

## N-BaIoT, gated trees (forward clock, 9 devices)

| | AUC | AUC, first 900 rows | Episodes in 900 rows | FPR | ms/row |
|---|---|---|---|---|---|
| Engine | 0.656 | 0.762 | 9/80 | 0.37% | 0.13 |
| + gated trees, 1 column | 0.662 | 0.790 | 9/80 | 2.9% | 0.19 |
| + gated trees, 115 columns | 0.679 | 0.744 | 9/80 | 6.4% | 0.24 |
| + flow test, 115 columns (step 1) | 0.650 | 0.894 | 55/80 | 5.8% | 0.28 |
| + hybrid, 115 columns (step 1) | 0.691 | 0.824 | 40/80 | 3.8% | 0.33 |

The gated trees cost less than the hybrid, but they catch no more episodes than the plain engine and
have more false alarms. With river's 250-event window their density estimates are noisy (shown in the
unit test). **Not adopted.**

## Conclusion

Keep both options in the code, off, for the paper's ablation. The defaults are unchanged.
The deployed Device world needs per-device handling:
- aggregate streaming devices
- score request-driven ones per request
- treat the rate as the strongest feature for a stream

Each is a new design to test, not something to switch on from these numbers.
