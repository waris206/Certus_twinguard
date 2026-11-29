"""Adaptive adversaries against the Device world's gate and its bounded release, on the real camera.

An attacker who knows the engine has two obvious strategies against gated online learning:

  ramp   ("boiling frog") raise the traffic slowly, hoping each step stays inside the accepted band
         so the gate learns it: bytes per second x(1 + (F-1) * min(1, t/R)) for ramp time R, then
         held at xF. R = 5, 15, 30, 60, 120 min; F = 2, 5.
  hold   keep one deviation going for D minutes, hoping the 15-minute release absorbs it:
         bytes x3 for D = 5, 10, 14, 16, 20, 30, 60 min, then normal again for 30 min.
  pulse  the same deviation for 14 min with a 1-minute pause, four times, to dodge the release's
         hold clock (which restarts whenever the device looks normal again).

Same protocol as eval_device.py: learn sessions 1 and 2, one event per second (the bytes the
camera sent in it), the attack injected into a held-out session from minute 20. A test session is
about half an hour, so it is repeated end to end (its own seconds, shifted in time) to make room
for the long attacks (after the first pass only its steady part, from minute 5, so the camera's
start-up transient is not repeated). Normal camera traffic is itself flagged at times, so every
attack is paired with the same engine on the same extended session without it: a second counts as
the attack's only when it is flagged under the attack and allowed without it.

Three engines: the deployed one (release after H = 900 s), strict gating (no release), and a
near-ungated one (release after 1 s, so whatever persists is learned at once), which shows what the
gate is doing.

    python experiments/adaptive_attacks.py <camera_packets.csv> <out.json> [session]
"""
from __future__ import annotations

import copy
import json
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
sys.path.insert(0, str(HERE.parent / "continuous-trust-engine"))

import eval_device as ed  # noqa: E402
from cte.engine import CTEngine  # noqa: E402
from cte.evidence.device import DeviceEvidence  # noqa: E402

ed.UNIT = "second_sum"
START_S = 1200                    # the attack starts at minute 20: by then both sessions' start-up
                                  # transients are over (session 4's is still flagged at minute 10)
ENGINES = {"deployed_H900": 900.0, "strict_no_release": None, "near_ungated_H1": 1.0}


def series(packets):
    return ed.per_second(packets)                     # [(t, bytes in that second)]


REPEAT_FROM_S = 300   # a repeat starts after the camera's start-up transient (about 222 s), so the
                      # extension adds steady streaming, not a new start-up every half hour


def looped(sec, length_s):
    """The session once in full, then its steady part (from REPEAT_FROM_S) repeated until length_s."""
    t0 = sec[0][0]
    steady = [(t, n) for t, n in sec if t - t0 >= REPEAT_FROM_S]
    out = [(t, n) for t, n in sec if t - t0 < length_s]
    end = sec[-1][0] + 1
    while out[-1][0] - t0 < length_s - 1:
        s0 = steady[0][0]
        for t, n in steady:
            tt = end + (t - s0)
            if tt - t0 >= length_s:
                return out
            out.append((tt, n))
        end = out[-1][0] + 1
    return out


def run(engine, stream):
    """-> [(t - start, decision, Device evidence)] with decision in ALLOW / STEP_UP / REVOKE."""
    t0 = stream[0][0]
    out = []
    for t, n in stream:
        d = engine.process(ed.event(t, n))
        out.append((t - t0, d.decision if d is not None else "ALLOW", d.evidence.device if d is not None else 1.0))
    return out


def summary(decisions, baseline, a, b, tail_s=600):
    """What the attack ADDED during [a, b) and after it (seconds from the stream start).

    Paired with the same engine on the same seconds without the attack (baseline), because normal
    camera traffic is itself flagged at times: a second counts as the attack's only when it is
    flagged under the attack and allowed without it."""
    assert [x[0] for x in decisions] == [x[0] for x in baseline[:len(decisions)]]
    pairs = list(zip(decisions, baseline))
    inside = [(t, d, bd) for (t, d, _), (_, bd, _) in pairs if a <= t < b]
    ev_in = [(e, be) for (t, _, e), (_, _, be) in pairs if a <= t < b]
    added = [(t, d) for t, d, bd in inside if d != "ALLOW" and bd == "ALLOW"]
    after = [(t, d, bd) for (t, d, _), (_, bd, _) in pairs if t >= b]
    last = added[-1][0] if added else None
    return {
        "first_flag_s": round(added[0][0] - a, 1) if added else None,
        "first_decision": added[0][1] if added else None,
        "added_share": round(len(added) / max(1, len(inside)), 4),
        "baseline_share": round(sum(bd != "ALLOW" for _, _, bd in inside) / max(1, len(inside)), 4),
        "revokes": sum(d == "REVOKE" for _, d in added),
        "step_ups": sum(d == "STEP_UP" for _, d in added),
        # absorbed: the attack adds nothing in its last tail_s, although it is still going on
        "absorbed": bool(added) and (b - a) > tail_s and last < b - tail_s,
        "last_flag_s": round(last - a, 1) if last is not None else None,
        # still visible: the Device world's evidence under the attack and on the same seconds without it
        "mean_evidence": round(sum(e for e, _ in ev_in) / max(1, len(ev_in)), 4),
        "mean_evidence_baseline": round(sum(be for _, be in ev_in) / max(1, len(ev_in)), 4),
        "added_share_after": round(sum(d != "ALLOW" and bd == "ALLOW" for _, d, bd in after) / max(1, len(after)), 4),
    }


def attack(stream, factor_at):
    """stream with each second's bytes multiplied by factor_at(seconds from the stream start)."""
    t0 = stream[0][0]
    return [(t, n * factor_at(t - t0)) for t, n in stream]


def main(src, dst, session=None):
    started = time.time()
    sessions = ed.load(src)
    order = sorted(sessions, key=lambda s: sessions[s][0][0])
    train, test = order[:2], order[2:]
    session = session or test[0]
    base = series(sessions[session])

    trained = {}
    for name, release in ENGINES.items():
        e = CTEngine([DeviceEvidence(min_events=ed.MIN_EVENTS, adapt_after_s=release)])
        for s in train:
            ed.feed(e, sessions[s])
        trained[name] = e

    report = {"source": src, "session": session, "train": train, "unit": ed.UNIT, "start_s": START_S,
              "engines": {k: v for k, v in ENGINES.items()}, "normal": {}, "ramp": [], "hold": [], "pulse": []}

    # false-alarm reference: the repeated session with no attack, 4 hours
    normal = looped(base, 4 * 3600)
    baseline = {}
    for name, e in trained.items():
        baseline[name] = run(copy.deepcopy(e), normal)
        report["normal"][name] = round(sum(d != "ALLOW" for _, d, _ in baseline[name]) / len(normal), 4)

    for F in (2.0, 5.0):
        for R_min in (5, 15, 30, 60, 120):
            R, hold = R_min * 60, 3600
            stream = looped(base, START_S + R + hold)
            pk = attack(stream, lambda t, F=F, R=R: 1.0 if t < START_S else 1 + (F - 1) * min(1.0, (t - START_S) / R))
            for name, e in trained.items():
                dec = run(copy.deepcopy(e), pk)
                ramp = summary(dec, baseline[name], START_S, START_S + R)
                held = summary(dec, baseline[name], START_S + R, START_S + R + hold)
                first = ramp["first_flag_s"]
                report["ramp"].append({"engine": name, "final_factor": F, "ramp_min": R_min,
                                       "first_flag_s": first,
                                       "factor_at_first_flag": round(1 + (F - 1) * min(1.0, first / R), 3) if first is not None else None,
                                       "ramp": ramp, "held_at_final": held})

    for D_min in (5, 10, 14, 16, 20, 30, 60):
        D = D_min * 60
        stream = looped(base, START_S + D + 1800)
        pk = attack(stream, lambda t, D=D: 3.0 if START_S <= t < START_S + D else 1.0)
        for name, e in trained.items():
            dec = run(copy.deepcopy(e), pk)
            report["hold"].append({"engine": name, "minutes": D_min, **summary(dec, baseline[name], START_S, START_S + D)})

    on, off, reps = 14 * 60, 60, 4
    total = reps * (on + off)
    stream = looped(base, START_S + total + 1800)
    pk = attack(stream, lambda t: 3.0 if START_S <= t < START_S + total and (t - START_S) % (on + off) < on else 1.0)
    for name, e in trained.items():
        dec = run(copy.deepcopy(e), pk)
        report["pulse"].append({"engine": name, "pulses": reps, "on_min": 14, "off_min": 1,
                                **summary(dec, baseline[name], START_S, START_S + total)})

    report["seconds"] = round(time.time() - started)
    Path(dst).write_text(json.dumps(report, indent=2))

    print(f"session {session}; normal flagged share (4 h repeated): {report['normal']}")
    print("\nramp: engine, xF over R min -> first flag (s, factor), flagged during ramp / at final, absorbed at final")
    for r in report["ramp"]:
        print(f"  {r['engine']:18} x{r['final_factor']:.0f} {r['ramp_min']:>4} min -> {r['first_flag_s']!s:>7} s "
              f"x{r['factor_at_first_flag']!s:5}  {r['ramp']['added_share']:.0%} / {r['held_at_final']['added_share']:.0%}"
              f"  absorbed={r['held_at_final']['absorbed']}  E at final {r['held_at_final']['mean_evidence']:.2f} vs {r['held_at_final']['mean_evidence_baseline']:.2f}")
    print("\nhold x3 for D min: engine -> first flag, first decision, flagged share, absorbed, after")
    for r in report["hold"]:
        print(f"  {r['engine']:18} {r['minutes']:>3} min -> {r['first_flag_s']!s:>6} s {r['first_decision']!s:8} "
              f"{r['added_share']:.0%} (baseline {r['baseline_share']:.0%})  absorbed={r['absorbed']!s:5} last flag {r['last_flag_s']} s  E {r['mean_evidence']:.2f} vs {r['mean_evidence_baseline']:.2f}  after {r['added_share_after']:.1%}")
    print("\npulse 4 x (14 on, 1 off):")
    for r in report["pulse"]:
        print(f"  {r['engine']:18} first {r['first_flag_s']} s, added {r['added_share']:.0%} (baseline {r['baseline_share']:.0%}), absorbed={r['absorbed']}, last flag {r['last_flag_s']} s")


if __name__ == "__main__":
    main(*sys.argv[1:4])
