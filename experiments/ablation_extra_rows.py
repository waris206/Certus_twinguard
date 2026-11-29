"""Two more rows for the ablation table, in its format (household mean and SD over the 5 seeds; laboratory
day): the single-world override without fusion, recomputed from recorded evidence as decision_study.py
does; and the Environment world's learned evidence without the safety rule, from isolate_physical.py.

    python experiments/ablation_extra_rows.py <out.json>
"""
import json
import statistics
import sys

import decision_study as ds

src = open(__file__.replace("ablation_extra_rows.py", "ablation_per_seed.py")).read()
ns = {}
exec(compile(src.split("res = {")[0], "ablation_per_seed", "exec"), ns)   # seed_metrics, summarise, household, lab

over = {"household": ns["household"](fused=False), "lab": ns["lab"](fused=False)}

ip = open(__file__.replace("ablation_extra_rows.py", "isolate_physical.py")).read().split("VARIANTS =")[0]
ins = {}
exec(compile(ip, "isolate_physical", "exec"), ins)
recs, steps = ins["lab_run"](ds.WORLDS, False)
rule_off = {"lab": ins["judge"](recs, steps)}

out = {"override_only": over, "rule_off": rule_off}
json.dump(out, open(sys.argv[1], "w"), indent=1)
h = over["household"]
print(f"override only: caught {sum(s['caught'] for s in h['per_seed'])}/35 recall {h['recall_mean']:.2f}+-{h['recall_sd']:.2f} "
      f"FPR {h['fpr_mean']:.3f}+-{h['fpr_sd']:.3f} F1 {h['f1_mean']:.2f}+-{h['f1_sd']:.2f}  lab {over['lab']}")
print("rule off lab:", rule_off["lab"])
