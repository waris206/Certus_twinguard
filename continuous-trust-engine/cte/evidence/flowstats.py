"""Damped-window traffic statistics, computed live from the packets the gateway reports.

The same statistics as N-BaIoT's features, which come from Kitsune's feature extractor (Mirsky et
al., NDSS 2018; Meidan et al., IEEE Pervasive Computing 2018), restricted to the ones the gateway
can compute. It sees one direction of each stream (what a remote client sends into the home), so
the two-stream statistics (magnitude, radius, covariance, correlation) are left out, and the
host statistics (H) equal the source statistics (MI) because one device is one address. That
leaves 60 features: four streams x three statistics x five time scales.

    MI_dir   packets from this device                      weight, mean size, size variance
    HH       this device to one destination address        weight, mean size, size variance
    HH_jit   the same channel, inter-arrival times          weight, mean gap, gap variance
    HpHp     this device's port to a destination port      weight, mean size, size variance

Names follow N-BaIoT's columns, so a model can be checked against the dataset. Like Kitsune, the
third statistic of HH and HpHp is the variance although N-BaIoT's header calls it std.

Kitsune's incremental statistic (AfterImage.incStat), per stream and per decay factor lambda:
    on a packet at time t (seconds), if t > t_last:  f = 2^(-lambda (t - t_last)); w, LS, SS *= f
    then  w += 1, LS += v, SS += v^2;  mean = LS / w,  variance = |SS / w - mean^2|
w starts at 1e-20. For jitter, v is t - t_last of that channel (0 for its first packet).
"""

from __future__ import annotations

from collections import OrderedDict

LAMBDAS = (5, 3, 1, 0.1, 0.01)   # N-BaIoT's L5 ... L0.01; half-lives from 0.2 s to 100 s
MAX_SOCKETS = 256                # per device; the least recently used socket stream is dropped
# Each stream group and the name N-BaIoT gives its third statistic (always the variance, see above)
GROUPS = (("MI_dir", "variance"), ("HH", "std"), ("HH_jit", "variance"), ("HpHp", "std"))


def _label(lam: float) -> str:
    return f"L{lam:g}"


class _IncStat:
    __slots__ = ("lam", "w", "ls", "ss", "last")

    def __init__(self, lam: float, t: float):
        self.lam, self.w, self.ls, self.ss, self.last = lam, 1e-20, 0.0, 0.0, t

    def insert(self, v: float, t: float) -> None:
        if t > self.last:
            f = 2.0 ** (-self.lam * (t - self.last))
            self.w *= f
            self.ls *= f
            self.ss *= f
            self.last = t
        self.w += 1.0
        self.ls += v
        self.ss += v * v

    def stats(self) -> tuple[float, float, float]:
        mean = self.ls / self.w
        return self.w, mean, abs(self.ss / self.w - mean * mean)


class _Stream:
    """One stream at every time scale. `diff`: insert the gap since this stream's last packet."""

    def __init__(self, t: float, diff: bool = False):
        self.diff, self.t_prev = diff, t
        self.stats = [_IncStat(lam, t) for lam in LAMBDAS]

    def update(self, v: float, t: float) -> list[tuple[float, float, float]]:
        if self.diff:
            v = t - self.t_prev if t > self.t_prev else 0.0
            self.t_prev = max(self.t_prev, t)
        for s in self.stats:
            s.insert(v, t)
        return [s.stats() for s in self.stats]


def feature_names() -> list[str]:
    names = []
    for group, third in GROUPS:
        for lam in LAMBDAS:
            names += [f"{group}_{_label(lam)}_weight", f"{group}_{_label(lam)}_mean", f"{group}_{_label(lam)}_{third}"]
    return names


class FlowStats:
    """The four streams of one device. update() takes one packet and returns its 60 features."""

    def __init__(self):
        self.source: _Stream | None = None
        self.channels: dict[str, _Stream] = {}
        self.jitter: dict[str, _Stream] = {}
        self.sockets: OrderedDict[tuple, _Stream] = OrderedDict()

    def update(self, t: float, size: float, dst: str, src_port: int | None, dst_port: int | None) -> dict:
        if self.source is None:
            self.source = _Stream(t)
        ch = self.channels.setdefault(dst, _Stream(t))
        jit = self.jitter.setdefault(dst, _Stream(t, diff=True))
        key = (src_port, dst, dst_port)
        sock = self.sockets.get(key)
        if sock is None:
            sock = self.sockets[key] = _Stream(t)
            if len(self.sockets) > MAX_SOCKETS:
                self.sockets.popitem(last=False)
        else:
            self.sockets.move_to_end(key)
        out = {}
        streams = (self.source.update(size, t), ch.update(size, t), jit.update(0.0, t), sock.update(size, t))
        for (group, third), stats in zip(GROUPS, streams):
            for lam, (w, mean, var) in zip(LAMBDAS, stats):
                lab = _label(lam)
                out[f"{group}_{lab}_weight"], out[f"{group}_{lab}_mean"], out[f"{group}_{lab}_{third}"] = w, mean, var
        return out
