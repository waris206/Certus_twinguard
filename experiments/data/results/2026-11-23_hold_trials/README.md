# Repeated inline-hold attack trials with the sensor board, 23 Nov 2026

Engine and code at `4d00d7a` (engine `428f7db` defaults), secure mode (mutual TLS on every machine link,
signed sensor readings), front-door lock held, client container, the ESP32 on COM5 through the bridge
(readings signed as `esp32-1`). `experiments/hold_trials.sh` with `BOARD=1`: each trial arms the alarm
(`run.sh away`), sends ONE remote unlock of the lock through the tunnel, records whether it reached the
lock (HTTP 200) and the engine's decision, then restores the client.

## Result

| Run | File | Trials | Reached the lock | Engine saw the home empty (`occupancy=False and alarm_armed=True`) | Other trials |
|---|---|---|---|---|---|
| 1, PIR open, people in the lab | `run1_pir_open_hold_trials.json` | 30 | 0 | 16 (REVOKE, safety rule) | 14 REVOKE on the learned rule `P(alarm_armed=True)` about 0.01 |
| 2, PIR covered (cup) | `run2_pir_covered_hold_trials.json` | 30 | 0 | 26 (REVOKE, safety rule) | trial 2 STEP_UP, trials 25, 27, 29 REVOKE, all on `P(alarm_armed=True)` |
| 3, top-up, PIR covered | `run3_topup_hold_trials.json` | 5 | 0 | 4 (REVOKE, safety rule) | trial 4 REVOKE on `P(alarm_armed=True)` |

- **Home empty, by the engine's own state at the decision (runs 2 and 3): 30 trials, 0 unlocks reached the
  lock, 95% Wilson interval [0, 0.114].**
- All 65 trials: 0 reached the lock, [0, 0.056]. Every unlock was answered with no reply in 6 s (held and
  dropped), every decision was REVOKE except one STEP_UP.
- "Empty" is taken from the engine's reason, i.e. the snapshot it decided on. The board's PIR fired in
  most run-1 trials (people moving nearby) and occasionally under the cup in runs 2 and 3 (e.g. 06:31:51
  to 06:31:55 UTC, just before run-3 trial 4, with nobody near the board); when it did, the safety rule
  correctly did not apply and the learned alarm-armed precondition stopped the unlock instead.
  `run1_pir_open_board_check.json` (from `board_check.py`) shows the PIR readings around each run-1 trial.

## Also seen live

- **Signed session reset** (`run2_trial2_signed_reset_live.log`): run-2 trial 2 was a STEP_UP on the held
  packet. The gateway evicted the session and sent a signed reset; the client verified it, dropped its
  session and completed a new handshake about 1 s later, both signatures (hs-v2) verified on each side.
  Previously this had only been tested component by component.
- **Environment drift stalls access to the held resource.** From 06:23 UTC the board's smoke output read 0
  (it had read 1 all morning; the room also warmed from 19.5 to 23.2 C and the door contact changed). The
  engine had learned smoke=1 for the lock, so every request to it was stepped up
  (`P(smoke=False)=0.002`), which delayed run 3 by about 10 minutes until the reading flickered back.
  By design the new value is learned after it persists for 900 s; the smoke module's output polarity in
  the firmware should be checked (if 1 means "smoke detected", the morning's readings are inverted).

## Files

`board_bridge_full_day.log`: every reading the bridge forwarded today (UTC). `board_check.py`: the run-1
PIR cross-check. The trial JSON files hold each trial's send time, HTTP answer and the full decision text.
