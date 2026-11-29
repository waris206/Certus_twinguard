"""Check each hold trial against the ESP32's own readings (the bridge log): what the PIR said in the
10 s before and 3 s after the unlock, and the engine's stated reason."""
import json, re, sys
from datetime import datetime

trials_path, log_path, out_path = sys.argv[1:4]
d = json.load(open(trials_path))
readings = []
for line in open(log_path, encoding="utf-8", errors="replace"):
    m = re.match(r"(\S+\+00:00) (\{.*\})", line.strip())
    if m:
        t = datetime.fromisoformat(m.group(1)).timestamp()
        mo = re.search(r"'motion': ([0-9.]+)", m.group(2))
        if mo:
            readings.append((t, float(mo.group(1))))
rows = []
for tr in d["trials"]:
    w = [m for t, m in readings if tr["sent"] - 10 <= t <= tr["sent"] + 3]
    reason = re.search(r"reason=(\S+)", tr["decision"])
    rows.append({"trial": tr["trial"], "answer": tr["answer"], "reached_lock": tr["reached_lock"],
                 "board_readings": len(w), "board_motion_any": any(x > 0 for x in w),
                 "decision": tr["decision"].split(" ")[1] if " " in tr["decision"] else tr["decision"],
                 "reason": reason.group(1) if reason else None})
summary = {"trials": len(rows), "reached_lock": sum(r["reached_lock"] for r in rows),
           "wilson95": d["reached_lock_rate_wilson95"],
           "revoke": sum(r["decision"] == "REVOKE" for r in rows),
           "reasons": sorted({r["reason"] for r in rows if r["reason"]}),
           "board_readings_per_trial_min": min(r["board_readings"] for r in rows),
           "trials_with_board_motion": sum(r["board_motion_any"] for r in rows),
           "board_readings_total": len(readings)}
json.dump({"summary": summary, "trials": rows}, open(out_path, "w"), indent=1)
print(json.dumps(summary, indent=1))
for r in rows:
    if r["board_motion_any"] or r["board_readings"] == 0:
        print("note:", r)
