# How TwinGuard works

Module by module, with the deployed parameters. [`ARTIFACT.md`](../ARTIFACT.md) maps each result to its command.

## 1. Data plane: QUIC transport and end-to-end framing

- **Transport.** Client Agent to Relay and Relay to Connector are separate QUIC connections (quinn 0.10,
  rustls 0.21, TLS 1.3). The client pins the Relay's certificate by its SHA-256 hash (`RELAY_CERT_SHA256`).
  The Relay verifies the Controller's RS256 session token once, at registration, and binds the QUIC
  connection to the device ID.
- **End-to-end session.** Client and Connector run an X25519 exchange. Each side signs, with its Ed25519
  device identity key and a domain tag, both device IDs, the session ID and both ephemeral keys, so a session
  cannot be re-bound to another device. HKDF-SHA256 derives four values from the shared secret and session
  ID: a key and an IV for each direction.
- **Frames.** Binary frames with a 38-byte outer header; the Relay reads only the header. Payloads are
  sealed with ChaCha20-Poly1305 under a 64-bit counter; the receiver keeps a 4,096-slot replay window, and
  the sender persists its counter (lease of 1,000,000 frames) so a restart never reuses a nonce. With no
  end-to-end session the frame is dropped; there is no fallback to a key the Relay holds.
- **Relay.** Routes by device ID, caps each sender at 2,000 frames/s, and keeps one persistent stream per
  target and category (control, data).
- **Reset.** A step-up evicts the session and sends the device a signed reset (at most one per device every
  2 s); the device then makes a new signed handshake.

## 2. Management plane: Controller, etcd and mutual TLS

- **Controller** (Next.js, TypeScript): users, devices, resources and the audit log in MongoDB 7;
  policies in etcd 3.5, pushed to every Connector through etcd watches.
- **Policy at the PEP.** For each packet the Connector resolves user, resource and endpoint and admits it
  only if the user–resource pair is in the policy and the protocol and port are allowed.
- **Machine links.** In secure mode every machine link uses mutual TLS with certificates from a per-home
  CA (`infra/pki/make_home_ca.sh`), one role per certificate: Controller, Connector, CTE, twin, operator.
  Each endpoint accepts only the role it expects. The CTE posts STEP-UP and REVOKE to the Controller's
  machine port (3443), which pushes them to the Connectors. Without secure mode, a shared secret is used.

## 3. Continuous Trust Engine

Each admitted packet becomes an event `e_k`. Four worlds return evidence in [0, 1]:

| World | Model | Parameters |
|---|---|---|
| Identity | user–device binding (Laplace) and token freshness | α = 1, p_ref = 0.30, floor φ = 0.15, 20 events per user |
| Device | EWMA deviation, drift, Page–Hinkley, calibration band | EWMA 0.05; payload ρ = 0.15, φ = 4; rate ρ = 0.5, φ = 1; warm-up 60 events; drift threshold 16; band ℓ = P90, h = ℓ + 0.9·max{3(P99 − ℓ), 6s₀, 4} |
| Behaviour | hourly profile, second-order Markov with first-order backoff, request rate | warm-up 7 days; α = 0.5 (hours), 0.3 (sequence); cold pairs floored at 0.15; rate window 600 s, z from 3 to 9 |
| Environment | learned preconditions, continuous sensors, hazards, safety rule | α = 1, p_ref = 0.30, 12 observations; sensors 30 observations; flame, smoke, gas held 60 s, floor 0.15 |

Fusion and decision: equal weights (0.25 each), trust memory λ = 0.7, initial trust T₀ = 0.85.
ALLOW above θ_a = 0.75; REVOKE if T ≤ θ_s = 0.40 or any world is below τ_r = 0.10; STEP-UP if any world
is below τ_s = 0.25 or T ≤ θ_a. The single-world override (the minimum over worlds) produces every
revocation; on the evaluated data it, not the fused score, makes the decisions (`experiments/decision_study.py`).

## 4. Digital twin and physical state

- **Readings.** The ESP32 reports every 2 s over USB serial. The bridge (`digital-twin/backend/sensor_bridge.py`)
  signs each reading with HMAC-SHA256 over the board ID, a per-board counter, sensor, value and timestamp.
  The twin drops readings that are unsigned, altered, replayed or older than 60 s.
  Optionally the board seals each line itself with Ascon-AEAD128 (`docs/RUN.md`, step 8).
- **Snapshot.** The twin publishes a state snapshot to the CTE every second: occupancy, alarm, sensors. A
  sensor silent beyond its staleness limit is reported missing.
- **Safety rule.** An unlock-class action while the home is unoccupied and the alarm armed sets E_E = 0, so
  the override revokes. The rule is evaluated before any learning and is never learned or released.
- **Missing evidence.** A sensor missing from a fresh snapshot gives E_E = 0.15 (step-up).
- **Validity gate (lock resources, `CTE_UNLOCK_RESOURCES`).** With no snapshot or one older than 30 s, with
  occupancy or the alarm state unknown, or with an occupancy reading older than 30 s
  (`CTE_STATE_MAX_AGE_S`), E_E is at most 0.15: a step-up, not a revocation by itself. The safety rule is not
  applied to such a state. On other resources, with no fresh snapshot the Environment world is neutral and
  the decision rests on the other worlds.
- **Actuators.** The lock, lamp and alarm are states of the twin; no physical actuator is attached.

## 5. Pre-actuation hold

For a resource marked high-criticality the Connector holds the packet and asks the CTE synchronously; it
forwards only on ALLOW and drops the packet on any other verdict or after 50 ms (fail-closed;
`CTE_HOLD_FAIL_OPEN=1` would opt into fail-open and is off). Other resources are forwarded at once and judged
asynchronously; the verdict governs the session's later packets.

## 6. Guarded online learning

- **Eligibility.** After warm-up the Device world and the continuous sensors learn an observation only when
  its evidence is 1; Environment preconditions learn during their cold start or when the actuation's worst
  precondition evidence is 1; Behaviour sub-models gate on their own verdicts.
- **Calibration.** The band's width is floored by the warm-up spread s₀, fixed before any gating.
- **Bounded release.** A deviation that persists uncorroborated for H = 900 s releases once: the Device world
  and each sensor start one fresh warm-up, an Environment precondition value is learned. Corroboration means
  another world scored the same device's previous event below 0.5. The timer starts at the first gated
  deviation (Device world: only once E_D < 0.75), clears when evidence returns to 1, and restarts on
  corroboration, on a gap longer than H, on a clock step back, and (Device world) on escalation above three
  times its starting level. Identity and Behaviour have no release.
- **Scope.** Gating limits contamination by flagged observations; it does not stop a slow ramp (`experiments/adaptive_attacks.py`).
  `CTE_UNGATED=1` makes every update unconditional, for the ablation only.

## 7. Formal analysis

`formal/cte_protocol.pv` models the end-to-end protocol, the signed reset, the signed sensor readings, the
mutual-TLS machine links with their role checks, and revocation, against an attacker who controls every
network (the Relay included), may pair devices of its own, holds a valid operator certificate and later
learns every long-term identity key. All 16 queries are true. `formal/old_handshake_misbinding.pv` is the
handshake before the identity-binding fix (3 queries false). Replay is proved as non-injective agreement;
the accept-once checks are covered by unit tests. The result concerns the model, not the implementation or
physical actuation.
