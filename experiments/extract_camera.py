"""Device-world dataset from the Wi-Fi camera captures (Abdullah, session-1..4.pcapng).

The camera is its own access point, 192.168.1.1; the viewer (laptop) is 192.168.1.20. It streams
RTP over UDP (video and audio) after an RTSP (TCP 554) setup; the viewer sends RTCP reports back.
For the Device world, the camera is the device: each packet it sends is one event, with its real
timestamp and its payload size, which is what the gateway's telemetry carries for a device.

    python3 experiments/extract_camera.py <out dir> session-1.pcapng ... session-4.pcapng

Writes:
  camera_packets.csv   session, ts, src, dst, proto, sport, dport, stream, payload_bytes
                       (every packet to or from the camera; stream = video|audio|rtcp|rtsp|other)
  camera_minutes.csv   session, minute, events, bytes, mean_payload, p95_payload  (camera -> viewer)
  camera_summary.json  per session: duration, packets per stream, sizes, rates
Needs tcpdump (in WSL). Packets are read with -tt (epoch seconds, microseconds) and -nn.
"""
import csv, json, re, statistics, subprocess, sys
from collections import Counter, defaultdict
from pathlib import Path

CAMERA = "192.168.1.1"
LINE = re.compile(r"^(\d+\.\d+) IP (\d+\.\d+\.\d+\.\d+)\.(\d+) > (\d+\.\d+\.\d+\.\d+)\.(\d+): (tcp|UDP|udp)\D*(\d+)")


def stream_of(src, dst, sport, dport, proto, media_ports):
    if proto == "tcp" and (sport == 554 or dport == 554):
        return "rtsp"
    if proto == "udp" and src == CAMERA and dst != CAMERA:
        return media_ports.get(dport, "other")
    if proto == "udp" and dst == CAMERA and sport == dport:
        return "rtcp"
    return "other"


def read(path):
    out = subprocess.run(["tcpdump", "-r", path, "-nn", "-tt", "-q"], capture_output=True, text=True).stdout
    rows = []
    for line in out.splitlines():
        m = LINE.match(line)
        if m and CAMERA in (m.group(2), m.group(4)):
            rows.append((float(m.group(1)), m.group(2), m.group(4), m.group(6).lower(),
                         int(m.group(3)), int(m.group(5)), int(m.group(7))))
    return rows


def main(outdir, paths):
    out = Path(outdir); out.mkdir(parents=True, exist_ok=True)
    summary = {}
    with open(out / "camera_packets.csv", "w", newline="") as fp, open(out / "camera_minutes.csv", "w", newline="") as fm:
        wp, wm = csv.writer(fp), csv.writer(fm)
        wp.writerow(["session", "ts", "src", "dst", "proto", "sport", "dport", "stream", "payload_bytes"])
        wm.writerow(["session", "minute", "events", "bytes", "mean_payload", "p95_payload"])
        for path in paths:
            sess = Path(path).stem
            rows = read(path)
            # The two RTP flows from the camera: the larger-payload one is video, the other audio.
            flows = defaultdict(list)
            for t, s, d, p, sp, dp, n in rows:
                if p == "udp" and s == CAMERA:
                    flows[dp].append(n)
            ranked = sorted(flows, key=lambda k: len(flows[k]), reverse=True)[:2]
            ranked.sort(key=lambda k: statistics.mean(flows[k]), reverse=True)
            media = {ranked[0]: "video"} | ({ranked[1]: "audio"} if len(ranked) > 1 else {})
            per_min = defaultdict(list)
            counts = Counter()
            t0 = rows[0][0] if rows else 0
            for t, s, d, p, sp, dp, n in rows:
                st = stream_of(s, d, sp, dp, p, media)
                counts[st] += 1
                wp.writerow([sess, f"{t:.6f}", s, d, p, sp, dp, st, n])
                if s == CAMERA:
                    per_min[int((t - t0) // 60)].append(n)
            for minute in sorted(per_min):
                v = sorted(per_min[minute])
                wm.writerow([sess, minute, len(v), sum(v), round(statistics.mean(v), 1), v[int(0.95 * (len(v) - 1))]])
            sent = [n for t, s, d, p, sp, dp, n in rows if s == CAMERA]
            dur = (rows[-1][0] - t0) if rows else 0
            summary[sess] = {
                "start_utc_epoch": t0, "duration_min": round(dur / 60, 1), "packets_by_stream": dict(counts),
                "camera_packets": len(sent), "camera_events_per_min": round(len(sent) / (dur / 60), 1) if dur else None,
                "camera_payload_mean": round(statistics.mean(sent), 1) if sent else None,
                "camera_payload_p95": sorted(sent)[int(0.95 * (len(sent) - 1))] if sent else None,
                "media_ports": {str(k): v for k, v in media.items()},
            }
            print(f"{sess}: {len(rows)} camera packets, {summary[sess]['duration_min']} min, {dict(counts)}")
    (out / "camera_summary.json").write_text(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2:])
