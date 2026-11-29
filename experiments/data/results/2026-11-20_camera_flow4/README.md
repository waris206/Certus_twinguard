# Camera with the four flow statistics (20 Nov 2026), engine 428f7db

Question: should the four flow statistics of compare_models SMALL_SETS["s4"] (MI_dir_L0.1 weight, mean,
variance; HH_jit_L0.1 mean) be the gateway's default Device-world input instead of one column?

Harness: a scratch wrapper of experiments/eval_device.py (the paper's protocol: learn sessions 1-2, normal
sessions 3-4 unseen, 8 attacks injected into session 3 at minute 10) whose events also carry the four
statistics, computed from the camera's own packets by cte/evidence/flowstats.py (the gateway's extractor).
Per second: the second's bytes as payload, the statistics after the second's last packet. The one-column
run through the same wrapper reproduces the paper exactly (check row).

| Input | Normal flagged s3 / s4 | Flagged during attack | AUC | FPR (pooled seconds) |
|---|---|---|---|---|
| 1 column, per second (paper) | 0.0% / 0.8% | 7/8 (beacon missed) | 0.634 | 0.5% |
| 4 columns, per second | 7.6% / 21.7% | 8/8 (beacon at 9.6 s, 97% flagged) | 0.709 | 16.9% |
| 4 columns, per packet | 51.1% / 61.3% | 8/8 | 0.434 | 57.7% |

`sec_1col_check.*`, `sec_s4.*`, `pkt_s4.*`. Compare UNSW (2026-11-19_unsw/variants/FINAL_428f7db, release
on): 4 columns flag 0.1% of quiet devices' normal-day packets (worst 0.3%) against 1.8% (Echo 4.8%), and
27.5% of the Chromecast's against 34.6%, catching 41 of 51 against 42 (AUC 0.779 against 0.800).
Household and lab day with four columns: below.

## Household and lab day with the four statistics (`home/`)

The same four statistics, computed live by the engine's extractor (CTE_DEVICE_FLOW_EXTRACT=1, restricted to
the four by a scratch wrapper), on the phone's packets as the gateway reports them.

| | 1 column | 4 columns |
|---|---|---|
| Household anomalies caught | 29/35 | 29/35 |
| Household normal requests flagged | 16/426 (3.76%) | 19/426 (4.46%) |
| of which by the Device world | 1 | 4 |
| Lab day: anomalies / normal flagged | 9/15 / 2/20 | 9/15 / 2/20 |
| Lab steps where the Device world flags | 0 | 0 |
