# UNSW IoT attack traces through the Device world (19 Nov 2026)

Script: `experiments/unsw_replay.py` (extract, then run). Data: UNSW IoT attack traces (Hamza et al.,
ACM SOSR 2019), https://iotanalytics.unsw.edu.au/attack-data.html, MIT-0. Downloaded into
`experiments/data/unsw/` (git-ignored): `benign/18-10-19.pcap` (normal day, 1,214 MB),
`AttackAndBenign/18-10-23.pcap` (1,462 MB) and `18-10-24.pcap` (213 MB; the dataset's file ends at
05:14, so the Hue bridge's 30 attacks that afternoon are in no capture), `annotations.zip`,
`attackinfo.xlsx`.

## Protocol
- Real capture clock, one packet = one engine event, one forward timeline per device: normal day
  18-10-19 (first half learns, second half = normal-day false-alarm test), then 18-10-23 and 18-10-24.
- 51 annotated attacks, each 10 minutes, at 1, 10 and 100 packets/s, on 4 devices: LIFX bulb 15,
  Amazon Echo 9, Chromecast 24, iHome 3 (ARP spoofing, ping of death, Smurf, SSDP and TCP SYN
  reflection, TCP SYN, UDP; from the LAN or the Internet). The devices are victims, not bots.
- Views: `in` = packets sent to the device (the gateway's side in Certus); `out` = packets the device
  sends (N-BaIoT's view). Features: `engine` = payload and rate (deployed); `s4` = plus the four flow
  statistics of compare_models.SMALL_SETS["s4"], from the gateway's extractor. Release on (900 s,
  the default), `fresh` (CTE_DEVICE_FRESH_RELEASE=1) and off.
- AUC per attack: that attack's packets vs the attack days' packets outside every attack on that
  device. Caught = at least one packet above the step-up line (Device evidence < 0.25).
- `summary.csv` / `unsw_replay.json` at the top level: 18-10-24 alone (12 attacks, 3 devices).
  `summary_two_days.csv`, `two_days/`, `two_days_fresh/`: both attack days (51 attacks).

## Results, both attack days (summary_two_days.csv)

| view | features | release | AUC | 1 pps | 10 pps | 100 pps | caught | normal-day alarms/day (echo/chromecast/ihome/lifx) |
|---|---|---|---|---|---|---|---|---|
| in | engine | on    | 0.580 | 0.485 | 0.583 | 0.671 | 12/51 | 0 / 28 / 0 / 0 |
| in | engine | fresh | 0.611 | 0.479 | 0.634 | 0.719 | 16/51 | 0 / 0 / 0 / 0 |
| in | engine | off   | 0.827 | 0.663 | 0.902 | 0.916 | 38/51 | 0 / 58 / 0 / 0 |
| in | s4 | on        | 0.586 | 0.505 | 0.614 | 0.638 | 7/51  | 0 / 12 / 4 / 0 |
| in | s4 | fresh     | 0.598 | 0.483 | 0.628 | 0.682 | 31/51 | 0 / 102 / 2 / 0 |
| in | s4 | off       | 0.812 | 0.628 | 0.893 | 0.916 | 40/51 | 0 / 62 / 0 / 0 |
| out | engine | on   | 0.701 | | | | 22/51 | 2 / 30 / 0 / 2 |
| out | engine | off  | 0.603 | | | | 27/51 | 0 / 0 / 0 / 2 (LIFX locked: every normal packet flagged) |

18-10-24 alone (12 attacks): `in`/engine 0.755 with the release, 0.823 without.

## Why the release costs so much here
1. On 18-10-24 each device's 1, 10 and 100 pps attacks run back to back: one 30-minute escalating
   attack. The release fired about 15 minutes in (Echo 01:54:32, LIFX 00:26:34), just before the
   100 pps phase, which was then learned (100 pps AUC 0.70 with, 0.96 without). The N-BaIoT effect.
2. On 18-10-23 the attacks are 17 minutes apart. After an attack the device's traffic stays off its
   baseline (e.g. ARP re-resolution after a spoof), so the hold runs on and the release fires about
   15-17 minutes after the attack ends, at the next attack's start (Echo: end 00:39, release 00:54,
   next attack 00:55; iHome 03:35/03:36 and 04:01/04:03).
3. The new band is calibrated too wide: after the first release on the attack day, LIFX's floor is
   12.00 (it was 0.91 on the normal day), which is exactly CUSUM_FORCE, the severity the
   Page-Hinkley drift test forces when it fires. The drift test fires on the warm-up's own samples
   and those forced values become the calibration sample, so every attack scoring 12 or less reads
   as normal for the rest of the day. The fresh release (trackers restarted at the current level)
   does not prevent it here. Without the release the normal-day band stays (floor 1.18, top 40) and
   every LIFX attack scores 21-50.
4. The 1 pps attacks score mildly and start the release's clock without being flagged: the
   slow-ramp weakness of the adaptive-attack study.

## Other findings
- Quiet devices are easy without the release: LIFX `in` 0.982, iHome 0.955, Echo 0.857, no
  normal-day alarms. The Chromecast (bursty streaming) is hard: 0.52-0.70 and up to 58 alarms a day.
- The `out` view is weaker (0.60-0.70): a victim's own sending changes less than what it receives.
- Four flow statistics do not help (`in`: 0.586 vs 0.580 with the release; 0.812 vs 0.827 without).
- Speed: median 0.06-0.34 ms per packet, p99 at most 2.0 ms, on one laptop core; the devices
  average 0.2-6 packets/s and the floods peak at 100 pps, so the engine keeps up with a live feed.

## After the Cause-3 fix (uncommitted, under review)
Change in cte/evidence/device.py, post-release warm-ups only: the calibration sample takes each
event's severity before the drift test forces it (CUSUM_FORCE), and the drift test restarts once
the band is calibrated (it had learned the same warm-up and kept firing on the calibrated level).
Unit scenario: post-release floor 12.00 before, 0.23 after (0.28 before the release). Rerun:
`two_days_fixed/`, table `summary_before_after.csv` (release off is unchanged by construction).

| view | features | release | AUC before -> after | caught before -> after | normal-day alarms/day (echo/chromecast/ihome/lifx) before -> after | attack-day normal FPR before -> after |
|---|---|---|---|---|---|---|
| in | engine | off   | 0.827 -> 0.827 | 38 -> 38 /51 | 0/58/0/0 -> same | 4.9% -> 4.9% |
| in | engine | on    | 0.580 -> 0.653 | 12 -> 41 /51 | 0/28/0/0 -> 30/124/6/0 | 3.2% -> 14.7% |
| in | engine | fresh | 0.611 -> 0.655 | 16 -> 37 /51 | 0/0/0/0 -> 2/70/6/0 | 3.2% -> 6.4% |
| in | s4 | off       | 0.812 -> 0.812 | 40 -> 40 /51 | 0/62/0/0 -> same | 5.1% -> 5.1% |
| in | s4 | on        | 0.586 -> 0.702 | 7 -> 38 /51  | 0/12/4/0 -> 42/118/18/0 | 2.5% -> 10.6% |
| in | s4 | fresh     | 0.598 -> 0.707 | 31 -> 35 /51 | 0/102/2/0 -> 0/140/4/0 | 10.1% -> 9.4% |
| out | engine | on   | 0.701 -> 0.626 | 22 -> 35 /51 | 2/30/0/2 -> 30/90/0/4 | 3.0% -> 11.0% |
| out | engine | fresh | 0.681 -> 0.643 | 20 -> 25 /51 | 2/22/0/4 -> 16/80/0/6 | 3.0% -> 3.6% |

Per device, `in`/engine/release on, AUC before -> after: Echo 0.59 -> 0.64, Chromecast 0.52 -> 0.49,
iHome 0.44 -> 0.69, LIFX 0.70 -> 0.91.

Reading: the fix ends the blindness (attacks caught 12 -> 41 of 51 with the default release; LIFX
0.70 -> 0.91), but the 12.00 floor had also been hiding false alarms: with it gone, normal traffic
after a release is flagged far more (Chromecast 28 -> 124 alarms/day, Echo 0 -> 30; attack-day
normal FPR 3.2% -> 14.7%). AUC rises less than detection (0.580 -> 0.653) for the same reason. The
release off is still the best AUC (0.827). Not a clean win: the fix trades missed attacks for false
alarms. It also changes every result that involves a release (household false alarms, the camera,
N-BaIoT, the adaptive attacks), none of which has been rerun.

## Engine fix found by this run
`fresh_release` with flow features raised AttributeError (the release dropped the flow tracker on
the same event the warm-up updated it). Fixed in cte/evidence/device.py; regression test
`test_a_fresh_release_with_flow_features_keeps_learning_them` (tests/test_phase13_level_memory.py).
