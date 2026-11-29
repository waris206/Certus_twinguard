# Adaptive adversaries against the Device world (13 Nov 2026)

`experiments/adaptive_attacks.py`, on the real camera (one event per second, the bytes sent in it),
learned on sessions 1 and 2, attacks from minute 20 of held-out session 3 or 4, each session extended
with its own steady seconds. Every attack is **paired** with the same engine on the same seconds
without it: a second counts as the attack's only when it is flagged under the attack and allowed
without it. `adaptive_3.*` and `adaptive_4.*` are the two sessions.

Engines: deployed (release after 900 s), strict gating (no release), near-ungated (release after 1 s).

## Normal seconds flagged on the extended session (the baseline)

| | Session 3 | Session 4 |
|---|---|---|
| Deployed | 46.6% | 6.5% |
| Strict, no release | 100% | 100% |
| Near-ungated | 0% | 0% |

Session 3's traffic is noisier: the paper's 12.6% is its first half hour; over four hours of its own
seconds the deployed engine flags almost half. Session 4 is the cleaner reference.

## Hold: bytes x3 for D minutes

| D | S4: first challenge | S4: seconds flagged | S4: last flag | S3: first challenge | S3: last flag |
|---|---|---|---|---|---|
| 5 min | 4 s, step-up | 90% | 299 s | 10 s | 13 s |
| 14 min | 4 s | 96% | 839 s | 10 s | 13 s |
| 16 min | 4 s | 94% | 936 s | 10 s | 13 s |
| 30 min | 4 s | 50% | 936 s (absorbed) | 10 s | 13 s |
| 60 min | 4 s | 26% | 3412 s | 10 s | 13 s |

- Session 4 is the release as designed: challenged in 4 s, flagged on nearly every second until the
  release at 900 s plus the 36 s re-warm-up, then absorbed. Under enforcement the first challenge has
  already forced a re-handshake; the absorption matters only to an attacker who holds the device key.
- Session 3 is a finding against the gate: the change is challenged at 10 s and invisible 3 s later
  (evidence 0.99 against 0.99 without the attack). On traffic this noisy, enough attack seconds score
  inside the band that ordinary gated learning (EWMA, alpha 0.05, a time constant of about 20 s)
  follows the new level long before the release. The gate stops a deviation only if it is flagged on
  nearly every event.

## Pulse: x3 for 14 min, 1 min off, four times (to restart the release clock)

Session 4: challenged at 4 s, 26% of seconds flagged across the hour, never absorbed (last flag at
3412 s). The pause does not help the attacker: it restarts the clock, so the release never comes.
Session 3: as in the hold.

## Ramp ("boiling frog"): bytes x(1 + (F-1) t/R), then held at xF for an hour

| | S4 first challenge | S4 at the final level | S3 first challenge | S3 at the final level |
|---|---|---|---|---|
| x2 over 5 min | 12 s (x1.04) | not flagged | 213 s | absorbed |
| x2 over 15 to 120 min | never | not flagged | 213 s (x1.24 to x1.06), or never at 120 min | absorbed |
| x5 over 5 min | 12 s, 83% of the ramp flagged | 18% flagged | 213 s | absorbed |
| x5 over 15 min | 12 s | not flagged | 213 s | absorbed |
| x5 over 30 min | 483 s (x2.07) | not flagged | 213 s | mostly absorbed |
| x5 over 60 or 120 min | never | not flagged | 213 s | absorbed |

**The slow ramp works against the Device world on camera traffic.** Doubling the camera's traffic
over a quarter of an hour, or multiplying it by five over an hour, is never challenged on session 4,
and on session 3 it is challenged once and then followed. Strict gating flags everything, normal
traffic included; the near-ungated engine flags nothing. What stops the ramp is not in this world:
the gateway sees the client's traffic, not the camera's (paper, Section VIII), and a resident's
request rate is the Behaviour world's.

    python experiments/adaptive_attacks.py experiments/data/device/camera_packets.csv adaptive_3.json session-3
    python experiments/adaptive_attacks.py experiments/data/device/camera_packets.csv adaptive_4.json session-4
