"""
Behavior evidence — UC-1.1 (off-hours actuation), the flagship.

What it learns: for each (user_id, resource_id), a 24-bin hour-of-day histogram
of *actuations* (msg_type == 1 / event_type == "actuation"). Laplace-smoothed so
a single never-before-seen hour is unusual, not infinitely surprising.

What it catches: an actuation at an hour with (near) zero learned activity for
that (user, resource) — "Alice never touches the front lock at 3 AM."

Evidence calibration: `value = clip(count[hour] / c_ref, 0, 1)`, where `c_ref` is
this entity's own typical *busy* level (mean of its top-K hour bins). Busy hours
→ 1.0; rare/never hours → ~0. This is per-entity and learned online — nothing is
hardcoded about which hours are "bad".

Cold-start: until the entity has been observed on >= `min_days` distinct days,
`ready=False` and evidence is neutral (1.0) — a new home must not flag on night one.

(The 2nd-order Markov actuation-sequence model, also Behavior, is added in Phase 5.)
"""

from __future__ import annotations

import math
import os
from collections import deque

from cte.evidence.base import Evidence
from cte.event_tuple import UniversalEventTuple


# Packets to the same resource no further apart than this are one request (see process()).
REQUEST_GAP_S = 2

# Backoff for a cold (user, resource) pair: until the pair has min_days of its own, its hour is
# judged against the user's hours over all resources, and failing that the household's. A pair the
# user has rarely or never used is itself evidence; before this the world scored it neutral (the
# 11 Nov comparison: resident 1 viewing the 3D twin on a weekday morning, 0 of 5 seeds caught).
# Both verdicts below are floored here: they can ask for proof (step-up) but never revoke on their
# own, the placement the Identity world and the hazards use.
BACKOFF_FLOOR = 0.15
# Request rate: a user's events in the trailing RATE_WINDOW_S, against the peaks of that user's
# own past activity episodes, one-sided (only more than usual), with the Device world's rate floors
# (relative 0.5, absolute 1). z from RATE_Z_LO to RATE_Z_HI maps evidence 1.0 down to 0.0. A burst
# at a usual hour was otherwise invisible to this world (150 of the household's 230 anomalous
# requests). Constants from the 11 Nov audit's prototype, not tuned on the reported seeds.
RATE_WINDOW_S = 600
RATE_Z_LO, RATE_Z_HI = 3.0, 9.0


class _HourHistogram:
    """Per-(user,resource) 24-bin hour-of-day histogram.

    Evidence calibration is relative to the entity's OWN typical active level, so
    it is robust to peaked (front lock: two rush windows) vs broad (camera: all
    day) habits alike:

        c_ref  = mean count over this entity's *active* hours (hours ever used)
        value  = clip( count[hour] / (FACTOR * c_ref), 0, 1 )

    An hour used anywhere near the typical active level → 1.0; an hour essentially
    never used (count ~ 0) → ~0. FACTOR < 1 gives head-room so a merely-quieter
    legitimate hour is not punished — only near-zero hours fall through.
    """

    ACTIVE_MIN = 1.0   # a bin counts as "active" once seen at least once
    FACTOR = 0.30      # fraction of the typical active level that still fully trusts

    def __init__(self, alpha: float = 0.5):
        self.alpha = alpha
        self.counts = [0.0] * 24
        self.days: set[int] = set()

    def _effective(self) -> list[float]:
        """Temporal (hour-axis) kernel smoothing: an hour borrows evidence from its
        neighbours. This encodes that habits are contiguous in time — a legitimate
        active hour that simply hasn't been sampled yet (e.g. 18:00 between busy
        17:00 and 19:00) is plausible, whereas 03:00 sits in a dead zone with dead
        neighbours. Fixes the low-frequency cold-start false positive without
        weakening detection of genuinely off-pattern hours."""
        c = self.counts
        eff = [0.0] * 24
        for h in range(24):
            eff[h] = (c[h]
                      + 0.5 * (c[(h - 1) % 24] + c[(h + 1) % 24])
                      + 0.25 * (c[(h - 2) % 24] + c[(h + 2) % 24]))
        return eff

    def score(self, hour: int) -> tuple[float, float]:
        """Return (evidence in [0,1], probability P(hour)) using current baseline."""
        smoothed = [c + self.alpha for c in self.counts]
        total = sum(smoothed)
        p_hour = smoothed[hour] / total

        eff = self._effective()
        active = [eff[i] for i in range(24) if self.counts[i] >= self.ACTIVE_MIN]
        c_ref = (sum(active) / len(active)) if active else (sum(eff) / 24 or 1.0)
        value = min(1.0, eff[hour] / (self.FACTOR * c_ref)) if c_ref > 0 else 1.0
        return value, p_hour

    def observe_day(self, day: int) -> None:
        """Readiness bookkeeping. Always advances, even for an actuation the
        world flagged: whether this entity has been watched long enough to be
        judged is a fact about elapsed observation, not about the baseline.
        Keeping it separate from `learn` is what lets the baseline be
        decision-gated without a flagged event stalling warm-up forever."""
        self.days.add(day)

    def learn(self, hour: int) -> None:
        """Baseline update. Gated by the caller on the world's own verdict."""
        self.counts[hour] += 1.0

    def n_days(self) -> int:
        return len(self.days)


class _SecondOrderMarkov:
    """P(current resource | previous TWO resources actuated by this user). Second
    order (not first) so it captures short-horizon routine — 'unlock → thermostat
    → camera' — that a one-step chain cannot. An actuation whose (prev2, prev1) →
    current triple is rare/never for the user is out-of-sequence."""

    def __init__(self, alpha: float = 0.3, min_context: int = 20,
                 concentration: float = 0.85, novelty_ref: float = 1.5):
        self.alpha, self.min_context = alpha, min_context
        self.concentration, self.novelty_ref = concentration, novelty_ref
        self.trans: dict[tuple[str, str], dict[str, float]] = {}
        # First-order table (keyed by prev1 alone), learned in parallel -
        # far less sparse with only ~23 possible contexts vs up to 529 for
        # second-order, so it has real evidence long before most
        # second-order contexts ever reach min_context.
        self.trans1: dict[str, dict[str, float]] = {}

    def score(self, ctx: tuple[str, str], curr: str) -> tuple[float, float, bool]:
        table2 = self.trans.get(ctx, {})
        total2 = sum(table2.values())
        prev1 = ctx[1]
        table1 = self.trans1.get(prev1, {})
        total1 = sum(table1.values())

        if total2 < self.min_context and total1 < self.min_context:
            return 1.0, 0.0, False  # neither order has enough evidence → neutral

        # Backoff weight: how much of the blend comes from the sparser but
        # more specific second-order context vs the richer but less
        # specific first-order one. min_context was already calibrated as
        # "enough second-order evidence to trust it alone" (that is what
        # made a context scoreable at all before this fix), so lam2 ramps
        # linearly and reaches exactly 1.0 AT total2==min_context - a
        # context that already had enough data scores exactly as Fix A
        # would, undiluted. Below min_context (previously: neutral, zero
        # credit, for 526 of 528 CASAS contexts), lam2 ramps down toward 0,
        # backing off increasingly toward the richer first-order model
        # instead of contributing nothing.
        lam2 = min(1.0, total2 / self.min_context)

        vocab = sorted(set(table2) | set(table1) | {curr})
        n_vocab = len(vocab) + 1  # +1 unseen bucket, same convention as Fix A

        def p_smoothed(table, total, r):
            return (table.get(r, 0.0) + self.alpha) / (total + self.alpha * n_vocab) if total > 0 else 1.0 / n_vocab

        p = lam2 * p_smoothed(table2, total2, curr) + (1 - lam2) * p_smoothed(table1, total1, curr)

        # Confidence: same normalized-entropy idea as Fix A, but over the
        # BLENDED raw (unsmoothed) distribution across both orders, so a
        # context backed off almost entirely to a highly deterministic
        # first-order habit still reads as confident, not diluted.
        def p_raw(table, total, r):
            return table.get(r, 0.0) / total if total > 0 else 0.0

        blended = {r: lam2 * p_raw(table2, total2, r) + (1 - lam2) * p_raw(table1, total1, r) for r in vocab}
        nonzero = [q for q in blended.values() if q > 0]
        if len(nonzero) <= 1:
            confidence = 1.0
        else:
            h = -sum(q * math.log(q) for q in nonzero)
            h_max = math.log(len(nonzero))
            confidence = 1.0 - (h / h_max if h_max > 0 else 0.0)
        confidence = min(1.0, max(0.0, confidence))

        # Value by PROBABILITY relative to the context's own distribution,
        # not raw count: a continuation seen 2 times out of 1000 is NOT the
        # same as one seen 2 times out of 3 - the old raw-count formula
        # scored both identically (min(1, (2+alpha)/novelty_ref) either
        # way), ignoring how much more likely the alternatives were. Compare
        # `curr`'s smoothed probability `p` (already blended above) to what
        # a UNIFORM distribution over this context's vocabulary would give
        # it (1/n_vocab): at or above uniform share -> fully legitimate; a
        # continuation the context's own history says is rare relative to
        # its alternatives is scored down proportionally, however many raw
        # occurrences it happens to have.
        value_if_certain = min(1.0, p * n_vocab)
        # Damp toward neutral (1.0) proportionally to (1 - confidence): a
        # fully-peaked context (confidence=1) scores exactly as before; a
        # fully-uniform context (confidence=0) stays exactly neutral, same
        # as the old gate's "not a routine" case.
        value = 1.0 - confidence * (1.0 - value_if_certain)
        return value, p, True

    def learn(self, ctx: tuple[str, str], curr: str) -> None:
        self.trans.setdefault(ctx, {})[curr] = self.trans.setdefault(ctx, {}).get(curr, 0.0) + 1.0
        prev1 = ctx[1]
        self.trans1.setdefault(prev1, {})[curr] = self.trans1.setdefault(prev1, {}).get(curr, 0.0) + 1.0


def _percentile(sorted_vals: list[float], pct: float) -> float:
    """Linear-interpolation percentile over an already-sorted list."""
    if not sorted_vals:
        return 0.0
    if len(sorted_vals) == 1:
        return sorted_vals[0]
    idx = (pct / 100.0) * (len(sorted_vals) - 1)
    lo_i = int(idx)
    hi_i = min(lo_i + 1, len(sorted_vals) - 1)
    frac = idx - lo_i
    return sorted_vals[lo_i] + frac * (sorted_vals[hi_i] - sorted_vals[lo_i])


class _BehaviorCalibration:
    """Per-(user,resource) calibration of the FUSED behaviour score onto
    [0,1] evidence - mirrors _DeviceState / _calibrate in
    cte/evidence/device.py, direction INVERTED: for Behaviour a LOW score
    is anomalous (a HIGH severity is, for Device), so the percentiles are
    taken from the low tail (P10/P1, mirroring Device's P90/P99 from the
    high tail) and the calibrated band sits BELOW the entity's typical
    level instead of above it.

    Without this, a monotone rescale never happens: the raw fused score is
    compared directly against the fixed 0.25/0.10 decision cuts, which only
    makes sense if every entity's benign score distribution sits in the
    same place - it does not. Device and Environment already map their raw
    signal onto [0,1] against the entity's OWN benign spread before a
    decision is made; Behaviour did not, which is why AUC could reach 0.98
    and recall at the real decision boundary still never left 0% - AUC is
    monotone-invariant, decisions are not.
    """

    BAND_FLOOR_GAP_MULT = 3.0    # matches Device's gap*3.0 factor
    # Not a pure numerical safety net: the raw fused score is naturally
    # bimodal (mostly exactly 1.0, with a real but not-rare lower tail down
    # to ~0.4-0.5 even for entirely legitimate traffic - measured directly
    # on simulator normal-traffic runs, e.g. r_camera's raw scores included
    # 0.455/0.476/0.645/0.839 among ordinary events). Once non-flagged
    # scores skew the reservoir toward 1.0 (see _calibrate's docstring),
    # gap*3.0 alone can underestimate real spread since the reservoir may
    # by chance contain few or no low-tail samples. This floor is sized to
    # that measured legitimate range, not fit to any specific test case.
    BAND_FLOOR_ABS_MIN = 0.5

    def __init__(self, min_events: int = 20, reservoir: int = 100,
                 hi_pct: float = 5.0, lo_tail_pct: float = 0.5):
        self.min_events = min_events
        self.warmup: list[float] = []
        self.warmup_gap: float | None = None  # fixed at calibration, used as the band-floor reference
        self.calib_reservoir: deque = deque(maxlen=reservoir)
        self.n = 0
        self.lo: float | None = None  # score at/below which evidence is 0 (max distrust)
        self.hi: float | None = None  # score at/above which evidence is 1 (fully trusted)
        # Operating-point percentiles, from the low tail (mirroring Device's
        # P90/P99 from the high tail). Default (5, 0.5) was INHERITED from
        # Device's pair unchanged - not chosen for Behaviour's own signal
        # shape - and is one arbitrary point on the ROC curve AUC=0.968
        # implies is available. Overridable so the operating point can be
        # swept and chosen deliberately instead.
        self.hi_pct = hi_pct
        self.lo_tail_pct = lo_tail_pct

    def _calibrate(self, scores: list[float]) -> tuple[float, float]:
        # `scores` sets the CENTER (hi, and the gap*3 term) and may be the
        # rolling, non-flagged-only reservoir - but the band-width floor
        # uses self.warmup_gap, fixed at the ORIGINAL, unconditional
        # warm-up, not `scores` itself. Using the rolling reservoir's own
        # gap here would be circular (same failure mode found and fixed in
        # Device Fix 3): only non-flagged scores enter the reservoir, which
        # skews toward the ALREADY-trusted end (near 1.0) over time, so a
        # narrowing band admits an ever-narrower sample next time, with
        # nothing to stop it - measured directly: hi collapsed to exactly
        # 1.0 with a 0.05-wide band after ~50 recalibrations, flagging
        # ordinary mid-range (0.6-0.9) legitimate scores as anomalous.
        w = sorted(scores)
        hi = _percentile(w, self.hi_pct)        # mirrors Device's lo=P90, from the low tail
        p1 = _percentile(w, self.lo_tail_pct)   # mirrors Device's P99
        gap = hi - p1
        floor_gap = self.warmup_gap if self.warmup_gap is not None else gap
        lo = hi - max(gap * self.BAND_FLOOR_GAP_MULT,
                       floor_gap * self.BAND_FLOOR_GAP_MULT,
                       self.BAND_FLOOR_ABS_MIN)
        return max(0.0, lo), hi

    def calibrate(self, raw: float) -> tuple[float, bool]:
        self.n += 1
        if self.lo is None:
            # Warm-up: unconditional, same as Device - no band exists yet
            # for anything to be "flagged" against.
            self.warmup.append(raw)
            if self.n >= self.min_events:
                w = sorted(self.warmup)
                self.warmup_gap = _percentile(w, 10) - _percentile(w, 1)
                self.lo, self.hi = self._calibrate(self.warmup)
                self.calib_reservoir.extend(self.warmup)
            return 1.0, False

        span = self.hi - self.lo
        value = min(1.0, max(0.0, (raw - self.lo) / span)) if span > 0 else 1.0

        if value >= 1.0:
            # Non-flagged only, same rule as Device Fix 2: an anomaly must
            # never widen the band that would have caught it.
            self.calib_reservoir.append(raw)
            self.lo, self.hi = self._calibrate(list(self.calib_reservoir))
        return value, True


class BehaviorEvidence:
    """Behavior world = two sub-signals fused by worst-case: the UC-1.1 hour
    histogram AND the 2nd-order Markov actuation sequence. Either can sink
    Behavior evidence; the reason names whichever is worse."""

    world = "behavior"

    def __init__(self, min_days: int = 7, calib_min_events: int = 10,
                 calib_hi_pct: float = 5.0, calib_lo_tail_pct: float = 0.5,
                 markov_min_context: int = 20, ungated: bool | None = None):
        self.min_days = min_days
        # Ablation only (CTE_UNGATED=1): learn every event's hour and transition, flagged or not,
        # so the cost of removing decision-gated learning can be measured. Off in every deployment.
        self.ungated = ungated if ungated is not None else os.environ.get("CTE_UNGATED") == "1"
        # Sub-model ablation hook, the same shape DeviceEvidence uses for
        # use_payload/use_rate. Default matches _SecondOrderMarkov's own default, so
        # normal operation is unchanged; setting it unreachably high keeps every
        # context cold, which is how a leave-one-out study removes the sequence model
        # without removing the hour histogram beside it. It exists as a constructor
        # argument because the models are created per user and lazily, so there is no
        # single object an ablation can reach in afterwards.
        self._markov_min_context = markov_min_context
        self._hist: dict[tuple[str, str], _HourHistogram] = {}
        # One transition model PER USER. Keying the tables on the resource pair
        # alone made the model global: one resident's routine then scored another
        # resident's first-ever action as fully familiar, which is not what a
        # per-resident behavioural model means.
        self._markov: dict[str, _SecondOrderMarkov] = {}
        self._last: dict[str, deque] = {}
        self._last_ts: dict[str, int] = {}   # user -> time of their previous actuation
        self._calib: dict[tuple[str, str], _BehaviorCalibration] = {}
        self._hist_user: dict[str, _HourHistogram] = {}   # backoff: a user's hours over all resources
        self._hist_home = _HourHistogram()                 # backoff: every user's hours
        self._req_ts: dict[str, deque] = {}                # rate: this user's event times in the window
        self._rate_stat: dict[str, tuple] = {}             # rate: (mean, var) of past episode peaks
        self._episode: dict[str, list] = {}                # rate: [peak, flagged, last ts] of the open episode
        self._calib_min_events = calib_min_events
        self._calib_hi_pct = calib_hi_pct
        self._calib_lo_tail_pct = calib_lo_tail_pct

    def process(self, ev: UniversalEventTuple) -> Evidence:
        # Only *actuations* carry behavioural meaning; control frames pass through.
        #
        # P-6, DECIDED: the live connector deliberately emits no control-type record,
        # so in deployment this guard is a contract check rather than a live branch.
        # It was worth deciding rather than patching. Session churn LOOKS like a
        # signal, but the connector resolves neither user_id nor resource_id at
        # E2E_INIT — the identity behind the handshake is not known until the signed
        # session exists — so every control record would arrive with both fields
        # empty, which is exactly the shape every world already scores as
        # unresolved. Worse, the Device world's payload and rate baselines are
        # calibrated on data frames; feeding handshake frames into them moves the
        # baseline with traffic that is not the traffic being modelled. The branch
        # stays because the harnesses and the dataset replays DO produce control
        # events, and because a future emitter must not be able to have them scored
        # as actuations by omission.
        if ev.event_type != "actuation":
            return Evidence(1.0, "not-an-actuation", ready=True)

        user, res = ev.actor.user_id, ev.target.resource_id
        day = ev.ts // 86400

        # --- UC-1.1 hour-of-day ---
        hist = self._hist.setdefault((user, res), _HourHistogram())
        h_val, p_hour = hist.score(ev.hour_of_day)
        h_ready = hist.n_days() >= self.min_days
        if h_val < 0.5:
            h_reason = f"off_hours: P(hour={ev.hour_of_day:02d})={p_hour:.4f} for ({user},{res})"
        else:
            h_reason = f"in_pattern: P(hour={ev.hour_of_day:02d})={p_hour:.4f}"
        hist.observe_day(day)
        # --- backoff for a cold pair: the user's hours, then the household's ---
        uh = self._hist_user.setdefault(user, _HourHistogram())
        backoff_val, backoff_reason = 1.0, ""
        if not h_ready:
            for name, bh in (("user", uh), ("home", self._hist_home)):
                if bh.n_days() >= self.min_days:
                    v, p = bh.score(ev.hour_of_day)
                    backoff_val = max(BACKOFF_FLOOR, v)
                    backoff_reason = (f"off_hours({name}): P(hour={ev.hour_of_day:02d})={p:.4f} "
                                      f"for {user}, new pair {res}")
                    break
        uh.observe_day(day)
        self._hist_home.observe_day(day)
        # Gated like the pair histogram: an hour either verdict flags is not learned.
        if self.ungated or (backoff_val >= 0.5 and (not h_ready or h_val >= 0.5)):
            uh.learn(ev.hour_of_day)
            self._hist_home.learn(ev.hour_of_day)
        # --- 2nd-order Markov sequence ---
        markov = self._markov.setdefault(
            user, _SecondOrderMarkov(min_context=self._markov_min_context))
        last = self._last.setdefault(user, deque(maxlen=2))
        s_val, s_ready, s_reason = 1.0, False, "seq_ok"
        pending_ctx = None
        # The gateway reports packets, and one request is several of them (about 7
        # on the 5 Nov lab day). Packets to the same resource with no gap longer than
        # REQUEST_GAP_S are one action in the sequence; counted one by one, every
        # switch of resource looked rare against the self-transitions around it, and
        # ordinary use was flagged as out of sequence.
        same_action = (bool(last) and last[-1] == res
                       and 0 <= ev.ts - self._last_ts[user] <= REQUEST_GAP_S)   # not across a clock step back
        self._last_ts[user] = ev.ts
        rate_val, rate_reason = self._request_rate(user, ev.ts, uh)
        if len(last) == 2 and not same_action:
            ctx = (last[0], last[1])
            s_val, s_p, s_ready = markov.score(ctx, res)
            s_reason = f"out_of_sequence: P({res}|{ctx[0]},{ctx[1]})={s_p:.4f}"
            pending_ctx = ctx
        # The context deque is not a baseline, it is what the NEXT action is scored
        # against, so it always advances. Only the learned tables are gated below.
        if not same_action:
            last.append(res)

        # --- decision-gated learning ---
        # An actuation this world already considers anomalous must not become part
        # of the baseline it was scored against. Without this an off-hours attack
        # enters the very histogram that judged it and, repeated, teaches the model
        # that 03:00 is ordinary.
        #
        # Three details matter here and each was arrived at by a failing test.
        # First, this runs BEFORE the cold-start return below: put it after, and a
        # histogram that starts empty scores 0.0, never learns, and stays empty
        # forever. Second, each sub-model is gated on ITS OWN verdict rather than
        # the fused one, because gating both on the fusion lets an immature hour
        # histogram suppress learning in the sequence model, which then never
        # reaches min_context and never becomes ready at all. Third, a sub-model
        # that is not ready has no verdict to gate on and therefore always learns.
        # The cut is the same 0.5 the world uses to call an event "off_hours" or
        # "out_of_sequence", so "did not flag it" means here exactly what it means
        # in the reason string.
        if self.ungated or (not h_ready) or h_val >= 0.5:
            hist.learn(ev.hour_of_day)
        if pending_ctx is not None and (self.ungated or (not s_ready) or s_val >= 0.5):
            markov.learn(pending_ctx, res)

        # --- fuse the two behavioural sub-signals (worst-case) ---
        if not h_ready:
            h_val = 1.0
        if not s_ready:
            s_val = 1.0

        def _with_backoff_and_rate(e: Evidence) -> Evidence:
            # The backed-off hour and the request rate are already on the evidence scale (and
            # floored), so they join after calibration, and also while the pair is still cold.
            v, why = min((backoff_val, backoff_reason), (rate_val, rate_reason))
            if v < e.value:
                return Evidence(v, why if v < 0.5 else "in_pattern", ready=True)
            return e

        if not (h_ready or s_ready):
            return _with_backoff_and_rate(
                Evidence(1.0, f"cold_start: {hist.n_days()}/{self.min_days} days", ready=False))

        if h_val <= s_val:
            raw_val, raw_reason = h_val, (h_reason if h_val < 0.5 else "in_pattern")
        else:
            raw_val, raw_reason = s_val, (s_reason if s_val < 0.5 else "seq_ok")

        # --- calibrate the fused score against this entity's own spread ---
        calib = self._calib.setdefault((user, res), _BehaviorCalibration(
            self._calib_min_events, hi_pct=self._calib_hi_pct, lo_tail_pct=self._calib_lo_tail_pct))
        cal_val, cal_ready = calib.calibrate(raw_val)

        if not cal_ready:
            return _with_backoff_and_rate(
                Evidence(1.0, f"behaviour_cold_start: {calib.n}/{calib.min_events} events", ready=False))
        return _with_backoff_and_rate(Evidence(cal_val, raw_reason if cal_val < 0.5 else "in_pattern", ready=True))

    def _request_rate(self, user: str, ts: int, uh: _HourHistogram) -> tuple[float, str]:
        """This user's events in the trailing RATE_WINDOW_S against the peaks of their past
        activity episodes. Events, not requests: the 2 s rule merges rapid requests to one resource
        into a single action, which would hide a burst. An episode ends after a silence longer than
        the window; its peak is folded into the baseline only then, and only if the rate never
        flagged it. Updated per event, a mean follows a ramp one step at a time and never sees it.
        Judged only once the user has been watched for min_days."""
        q = self._req_ts.setdefault(user, deque())
        epi = self._episode.get(user)
        if q and ts < q[-1]:
            # The clock stepped back: keep the window's spacing (see the Device world).
            back = q[-1] - ts
            q = self._req_ts[user] = deque(t - back for t in q)
            if epi is not None:
                epi[2] -= back
        if epi is not None and ts - epi[2] > RATE_WINDOW_S:
            if not epi[1]:
                mean, var = self._rate_stat.get(user, (None, 0.0))
                if mean is None:
                    self._rate_stat[user] = (epi[0], 0.0)
                else:
                    d = epi[0] - mean
                    self._rate_stat[user] = (mean + 0.05 * d, 0.95 * (var + 0.05 * d * d))
            epi = None
        q.append(ts)
        while q and q[0] < ts - RATE_WINDOW_S:
            q.popleft()
        r = float(len(q))
        mean, var = self._rate_stat.get(user, (None, 0.0))
        val, reason = 1.0, ""
        if mean is not None and uh.n_days() >= self.min_days and r > mean:
            z = (r - mean) / max(var ** 0.5, 0.5 * abs(mean), 1.0)
            val = max(BACKOFF_FLOOR, 1.0 - min(1.0, max(0.0, (z - RATE_Z_LO) / (RATE_Z_HI - RATE_Z_LO))))
            reason = f"request_burst: {int(r)} events in {RATE_WINDOW_S}s, usual peak {mean:.1f} for {user}"
        if epi is None:
            epi = [r, val < 0.5, ts]
        else:
            epi = [max(epi[0], r), epi[1] or val < 0.5, ts]
        self._episode[user] = epi
        return val, reason
