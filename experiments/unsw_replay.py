"""The Device world on real IoT captures with a real clock: the UNSW IoT attack traces (Hamza et al.,
ACM SOSR 2019, https://iotanalytics.unsw.edu.au/attack-data.html).

Why this dataset beside N-BaIoT: N-BaIoT has no timestamps, so we replayed it at one row per second
and its 3,000-row attacks became 50-minute attacks, longer than the engine's 15-minute release. Here
every packet keeps its capture time, normal traffic runs for whole days, and every attack is a
10-minute episode with an annotated start and end (ARP spoofing, TCP SYN, UDP, ping of death, Smurf,
SSDP and SYN reflection, each at 1, 10 and 100 packets per second, from the LAN or the Internet).

The devices are the attacks' victims, not bots, so two views of each device are replayed:
  out  packets the device sends (N-BaIoT's view: the device is the actor)
  in   packets sent to the device (the gateway's view in Certus: traffic towards a resource), all
       senders together as one stream keyed by the device
Each view runs one engine on one forward timeline: the normal day first (its first half learns,
its second half is the normal-day false-alarm test), then the attack day, in capture order. The
engine's clock is the capture clock, so this is what a live feed of these packets would give; we
also time each packet's processing to show the engine keeps up with the capture rate.

Configurations: "engine" = payload size and rate (the deployed Device world); "s4" = plus the four
flow statistics of compare_models.SMALL_SETS["s4"], computed from the packets by the gateway's own
extractor (cte/evidence/flowstats.py). Each with the release on (900 s), off, or "fresh" (the release
restarts the trackers at the current level, CTE_DEVICE_FRESH_RELEASE). Several attack days given as
--attack-day 18-10-23,18-10-24 run as one forward timeline.

    python experiments/unsw_replay.py extract --pcap DAY.pcap --out DIR      # once per capture
    python experiments/unsw_replay.py run --packets DIR --normal-day 18-10-19 --attack-day 18-10-24
           --annotations DIR --out DIR [--devices mac,...] [--views out,in] [--configs ...]
"""
from __future__ import annotations

import argparse
import csv
import json
import mmap
import socket
import struct
import sys
import time
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from compare_models import SMALL_SETS  # noqa: E402

DEVICES = {  # MAC: name (attackinfo.xlsx, October 2018 period)
    "00:17:88:2b:9a:25": "hue_bridge", "44:65:0d:56:cc:d3": "amazon_echo",
    "f4:f5:d8:8f:0a:3c": "chromecast", "74:c6:3b:29:d7:1d": "ihome", "d0:73:d5:01:83:08": "lifx",
    "ec:1a:59:83:28:11": "wemo_motion", "ec:1a:59:79:f4:89": "wemo_switch",
    "00:16:6c:ab:6b:88": "samsung_camera", "50:c7:bf:00:56:39": "tplink_plug",
    "70:ee:50:18:34:43": "netatmo_camera",
}
STEP_UP = 0.25          # the engine's single-signal step-up line (Device evidence)
FLAG = 1.0 - STEP_UP    # score = 1 - Device evidence; above FLAG = flagged
RELEASE_S = 900


# ---------- stage 1: pcap -> per-device packet arrays ----------

def _frames(buf):
    """Yield (time s, wire length, offset, captured length) for every Ethernet frame of a classic
    pcap or a pcapng file (Enhanced Packet Blocks; per-interface timestamp resolution)."""
    magic = bytes(buf[:4])
    if magic != b"\x0a\x0d\x0d\x0a":
        if magic in (b"\xd4\xc3\xb2\xa1", b"\x4d\x3c\xb2\xa1"):
            end = "<"
        elif magic in (b"\xa1\xb2\xc3\xd4", b"\xa1\xb2\x3c\x4d"):
            end = ">"
        else:
            sys.exit(f"not a pcap or pcapng file (magic {magic.hex()})")
        div = 1e9 if magic in (b"\x4d\x3c\xb2\xa1", b"\xa1\xb2\x3c\x4d") else 1e6
        rec = struct.Struct(end + "IIII")
        pos, size = 24, len(buf)
        while pos + 16 <= size:
            sec, frac, incl, orig = rec.unpack_from(buf, pos)
            yield sec + frac / div, orig, pos + 16, incl
            pos += 16 + incl
        return
    pos, size, end, res = 0, len(buf), "<", []
    while pos + 12 <= size:
        btype = struct.unpack_from(end + "I", buf, pos)[0]
        if btype == 0x0A0D0D0A:                              # section header: byte order
            end = "<" if bytes(buf[pos + 8:pos + 12]) == b"\x4d\x3c\x2b\x1a" else ">"
            res = []
        blen = struct.unpack_from(end + "I", buf, pos + 4)[0]
        if blen < 12:
            break
        if btype == 1:                                        # interface: timestamp resolution
            div, o = 1e6, pos + 16
            while o + 4 <= pos + blen - 4:
                code, olen = struct.unpack_from(end + "HH", buf, o)
                if code == 0:
                    break
                if code == 9:
                    r = buf[o + 4]
                    div = 2.0 ** (r & 0x7F) if r & 0x80 else 10.0 ** r
                o += 4 + ((olen + 3) & ~3)
            res.append(div)
        elif btype == 6:                                      # enhanced packet
            iface, hi, lo, incl, orig = struct.unpack_from(end + "IIIII", buf, pos + 8)
            div = res[iface] if iface < len(res) else 1e6
            yield ((hi << 32) | lo) / div, orig, pos + 28, incl
        pos += blen


def extract(pcap: Path, out: Path) -> None:
    """One pass over a capture; keeps the packets each known device sends or receives."""
    macs = {bytes.fromhex(m.replace(":", "")): m for m in DEVICES}
    rows = {m: [] for m in DEVICES}   # (t, length, direction, peer ip, sport, dport)
    with open(pcap, "rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as buf:
        n = 0
        u16 = struct.Struct("!H").unpack_from
        for t, orig, p, incl in _frames(buf):
            n += 1
            if incl < 14:
                continue
            dst, src = buf[p:p + 6], buf[p + 6:p + 12]
            if dst in macs:
                mac, direction = macs[dst], 1
            elif src in macs:
                mac, direction = macs[src], 0
            else:
                continue
            etype, q = u16(buf, p + 12)[0], p + 14
            if etype == 0x8100 and incl >= 18:
                etype, q = u16(buf, p + 16)[0], p + 18
            peer, sport, dport = 0, -1, -1
            if etype == 0x0800 and incl >= q - p + 20:
                ihl = (buf[q] & 0x0F) * 4
                peer = int.from_bytes(buf[q + 12:q + 16] if direction else buf[q + 16:q + 20], "big")
                proto = buf[q + 9]
                if proto in (6, 17) and incl >= q - p + ihl + 4:
                    sport, dport = u16(buf, q + ihl)[0], u16(buf, q + ihl + 2)[0]
            rows[mac].append((t, orig, direction, peer, sport, dport))
    out.mkdir(parents=True, exist_ok=True)
    day = pcap.stem.split("_")[-1]
    for mac, r in rows.items():
        if not r:
            continue
        a = np.array(r, dtype=np.float64)
        np.savez_compressed(out / f"{day}_{mac.replace(':', '')}.npz", t=a[:, 0], size=a[:, 1].astype(np.int32),
                            direction=a[:, 2].astype(np.int8), peer=a[:, 3].astype(np.uint32),
                            sport=a[:, 4].astype(np.int32), dport=a[:, 5].astype(np.int32))
        print(f"{day} {DEVICES[mac]:15s} {len(r):>9,} packets  {a[0, 0]:.0f}..{a[-1, 0]:.0f}")
    print(f"{pcap.name}: {n:,} packets read")


# ---------- stage 2: replay through the engine ----------

class Replay:
    """The real engine, Device world only, fed one packet at a time on the capture clock."""

    def __init__(self, engine_dir: Path, actor: str, config: str, release: str):
        sys.path.insert(0, str(engine_dir))
        from cte.contracts import TelemetryEvent
        from cte.engine import CTEngine
        from cte.evidence.device import DeviceEvidence
        from cte.evidence.flowstats import FlowStats
        from cte.event_tuple import UniversalEventTuple
        self._ev, self._tuple, self.actor = TelemetryEvent, UniversalEventTuple, actor
        self.cols = SMALL_SETS["s4"] if config == "s4" else None
        self.flowstats = FlowStats() if self.cols else None
        # release: "on" (the default engine), "off", or "fresh" (the release restarts the trackers at the
        # current level, CTE_DEVICE_FRESH_RELEASE; off by default in the engine)
        self.engine = CTEngine([DeviceEvidence(min_events=60, adapt_after_s=None if release == "off" else RELEASE_S,
                                               fresh_release=release == "fresh")])

    def step(self, t: float, size: int, peer: int, sport: int, dport: int) -> float:
        dst = socket.inet_ntoa(struct.pack("!I", peer))
        feats = None
        if self.flowstats is not None:
            f = self.flowstats.update(t, float(size), dst, None if sport < 0 else sport, None if dport < 0 else dport)
            feats = {c: f[c] for c in self.cols}
        ev = self._ev(ts=int(t), ts_ms=int(t * 1000), sender_device_id=self.actor, user_id="unsw-user",
                      resource_id="unsw-resource", dst_ip=dst, msg_type=1, payload_bytes=max(0, int(size)),
                      policy_status="ALLOW", flow_features=feats,
                      src_port=None if sport < 0 else sport, dst_port=None if dport < 0 else dport)
        return 1.0 - self.engine.process(self._tuple.from_telemetry(ev)).evidence.device


def load(packets: Path, day: str, mac: str, view: str):
    f = packets / f"{day}_{mac.replace(':', '')}.npz"
    if not f.exists():
        return None
    d = np.load(f)
    keep = d["direction"] == (0 if view == "out" else 1)
    order = np.argsort(d["t"][keep], kind="stable")
    return {k: d[k][keep][order] for k in ("t", "size", "peer", "sport", "dport")}


def annotations(folder: Path, mac: str):
    f = folder / f"{mac.replace(':', '')}.csv"
    if not f.exists():
        return []
    out = []
    for r in csv.reader(open(f)):
        if len(r) >= 4 and r[0].strip().isdigit():
            out.append((int(r[0]), int(r[1]), r[-1].strip()))
    return out


def auc_score(neg: np.ndarray, pos: np.ndarray) -> float:
    """ROC AUC as the Mann-Whitney statistic, ties counted half (equals sklearn's roc_auc_score)."""
    x = np.r_[neg, pos]
    _, inv, counts = np.unique(x, return_inverse=True, return_counts=True)
    ranks = (np.cumsum(counts) - (counts - 1) / 2.0)[inv]          # average rank of each value
    return float((ranks[len(neg):].sum() - len(pos) * (len(pos) + 1) / 2.0) / (len(neg) * len(pos)))


def episodes_flagged(seg_flag, seg_t):
    """Number of separate flagged runs (a run ends after 60 s without a flag)."""
    runs, last = 0, None
    for t in seg_t[seg_flag]:
        if last is None or t - last > 60:
            runs += 1
        last = t
    return runs


def run_view(args, mac, view, config, release):
    normal = load(args.packets, args.normal_day, mac, view)
    days = [d for d in (load(args.packets, day, mac, view) for day in args.attack_day.split(",")) if d is not None]
    # several attack days run as one forward timeline, in the order given
    attack = {k: np.concatenate([d[k] for d in days]) for k in days[0]} if days else None
    if normal is None or attack is None or len(normal["t"]) < 200 or len(attack["t"]) < 10:
        return None
    eps = [e for e in annotations(args.annotations, mac) if attack["t"][0] <= e[0] <= attack["t"][-1]]
    if not eps:
        return None
    m = Replay(args.engine_dir, f"unsw-{view}-{mac}", config, release)
    timings = []

    def score(d):
        s = np.empty(len(d["t"]))
        for i in range(len(d["t"])):
            t0 = time.perf_counter()
            s[i] = m.step(float(d["t"][i]), int(d["size"][i]), int(d["peer"][i]), int(d["sport"][i]), int(d["dport"][i]))
            timings.append(time.perf_counter() - t0)
        return s

    s_normal = score(normal)
    s_attack = score(attack)
    half_t = normal["t"][0] + (normal["t"][-1] - normal["t"][0]) / 2
    test = normal["t"] >= half_t
    nd_flag = s_normal[test] > FLAG
    in_ep = np.zeros(len(attack["t"]), bool)
    for s, e, _ in eps:
        in_ep |= (attack["t"] >= s) & (attack["t"] <= e)
    # the attack day's normal packets: outside every episode of this device
    a_norm = s_attack[~in_ep]
    per_ep = []
    for s, e, label in eps:
        sel = (attack["t"] >= s) & (attack["t"] <= e)
        sc, tt = s_attack[sel], attack["t"][sel]
        flagged = sc > FLAG
        first = float(tt[flagged][0] - s) if flagged.any() else None
        auc = auc_score(a_norm, sc) if len(sc) and len(a_norm) else None
        per_ep.append({"label": label, "start": s, "packets": int(len(sc)), "auc": auc,
                       "flagged": bool(flagged.any()), "seconds_to_flag": first,
                       "share_flagged": float(flagged.mean()) if len(sc) else None})
    hours = (normal["t"][-1] - half_t) / 3600
    ms = np.array(timings) * 1000
    span = (normal["t"][-1] - normal["t"][0]) + (attack["t"][-1] - attack["t"][0])
    return {
        "device": DEVICES[mac], "mac": mac, "view": view, "config": config, "release": release,
        "normal_day_packets": int(len(normal["t"])), "attack_day_packets": int(len(attack["t"])),
        "normal_day_fpr": float(nd_flag.mean()) if len(nd_flag) else None,
        "normal_day_alarms_per_day": episodes_flagged(nd_flag, normal["t"][test]) * 24 / hours if hours > 0 else None,
        "attack_day_normal_fpr": float((a_norm > FLAG).mean()) if len(a_norm) else None,
        "episodes": per_ep,
        "infer_ms_median": float(np.median(ms)), "infer_ms_p99": float(np.quantile(ms, 0.99)),
        "capture_packets_per_s": float(len(timings) / span) if span > 0 else None,
        "engine_packets_per_s": float(1000 / np.mean(ms)),
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    e = sub.add_parser("extract")
    e.add_argument("--pcap", type=Path, required=True)
    e.add_argument("--out", type=Path, required=True)
    r = sub.add_parser("run")
    r.add_argument("--packets", type=Path, required=True)
    r.add_argument("--annotations", type=Path, required=True)
    r.add_argument("--normal-day", required=True)
    r.add_argument("--attack-day", required=True, help="one day, or several (comma-separated, in time order)")
    r.add_argument("--out", type=Path, required=True)
    r.add_argument("--devices", default=",".join(DEVICES))
    r.add_argument("--views", default="out,in")
    r.add_argument("--configs", default="engine,s4")
    r.add_argument("--release", default="on,off", help="on, off and/or fresh")
    r.add_argument("--engine-dir", type=Path, default=HERE.parent / "continuous-trust-engine")
    args = ap.parse_args()
    if args.cmd == "extract":
        extract(args.pcap, args.out)
        return
    args.out.mkdir(parents=True, exist_ok=True)
    results = []
    for mac in args.devices.split(","):
        for view in args.views.split(","):
            for config in args.configs.split(","):
                for rel in args.release.split(","):
                    t0 = time.time()
                    res = run_view(args, mac.lower(), view, config, rel)
                    if res is None:
                        continue
                    results.append(res)
                    ep = res["episodes"]
                    aucs = [x["auc"] for x in ep if x["auc"] is not None]
                    print(f"{res['device']:12s} {view:3s} {config:6s} release={rel:3s} "
                          f"AUC {np.mean(aucs):.3f}  caught {sum(x['flagged'] for x in ep)}/{len(ep)}  "
                          f"normal-day FPR {res['normal_day_fpr']:.4f} ({res['normal_day_alarms_per_day']:.1f}/day)  "
                          f"[{time.time() - t0:.0f}s]", flush=True)
    (args.out / "unsw_replay.json").write_text(json.dumps(results, indent=1))


if __name__ == "__main__":
    main()
