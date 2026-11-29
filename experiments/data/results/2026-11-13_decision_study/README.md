# The decision rule: sensitivity, fusion, ablation and resident cost (13 Nov 2026)

`experiments/decision_study.py`. Household: 5 seeds, Identity + Behaviour + Device. Laboratory day:
the recorded replay, all four worlds, twin settings 15 s / 300 s, as in the paper. Settings and the
fusion rule are recomputed from the recorded evidence (checked to reproduce the engine's decisions
event for event); the ablation reruns the engine without each world.

## Deployed settings (reproduce the paper)

Household: recall 0.848, false-positive rate 3.8%, 29/35 anomalies caught.
Laboratory day: 9/15 anomaly steps flagged, 2/20 normal steps.

## One setting at a time

| Setting (deployed) | Range | Effect |
|---|---|---|
| theta_s (0.40) | 0.30-0.50 | none |
| tau_r (0.10) | 0.05-0.20 | none |
| lambda (0.7) | 0.0-0.9 | none (0.9: recall 0.844) |
| T0 (0.85) | 0.75-0.95 | none |
| theta_a (0.75) | 0.65-0.85 | none up to 0.75; 0.80: 30/35; 0.85: lab 12/15 but 5/20 false |
| tau_s (0.25) | 0.15-0.35 | 0.15: 28/35, lab 7/15; 0.35: recall 0.865 |

The decision is made almost entirely by the single-world override: the fused score and its memory
change nothing in this range.

## Fusion

| Rule | Household recall / FPR / caught | Lab detected / false |
|---|---|---|
| Equal-weight mean (deployed) | 0.848 / 3.8% / 29 | 9/15, 2/20 |
| Minimum | 0.874 / 4.0% / 30 | 13/15, 5/20 |
| Maximum | 0.844 / 3.8% / 29 | 9/15, 2/20 |
| Learned weights (logistic regression, leave one seed out) | 0.874 / 3.8% / 30 | not fitted |
| No single-world override | 0.822 / 3.1% / 28 | 5/15, 0/20 |
| Override only, no fusion | 0.844 / 3.8% / 29 | 9/15, 2/20 |

## Ablation (engine rerun without one world)

| Without | Household recall / FPR / caught | Lab detected / false |
|---|---|---|
| nothing | 0.848 / 3.8% / 29 | 9/15, 2/20 |
| Identity | 0.861 / 3.8% / 30 | 10/15, 3/20 |
| Device | 0.857 / 3.5% / 30 | 10/15, 3/20 |
| Behaviour | 0.178 / 0.2% / 6 | 10/15, 3/20 |
| Environment | (not in the household) | 0/15, 0/20 |

Every laboratory anomaly is caught by the Environment world and almost every household one by the
Behaviour world. Removing Identity or Device catches one more anomaly (probably because a mean over
fewer healthy worlds sinks faster; not checked), at the cost of one more false alarm on the
laboratory day.

## Resident cost (household, test days, 3 users x 7 days x 5 seeds = 105 user-days)

- Normal requests challenged: 0.15 per user per day on average; 87.6% of user-days have none; the
  90th percentile is 1.
- Of those, revocations: 0.14 per user per day, on 12 of the 105 user-days. Most false alarms are
  revocations, not step-ups, and a revocation needs the administrator's restore. Which evidence path
  reaches the revoke line on these normal requests is not broken down here.

    python experiments/decision_study.py decision_study.json
