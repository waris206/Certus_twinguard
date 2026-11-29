#!/usr/bin/env python3
"""Certus team status page: what is up, what is down, how to fix it. Read-only.

    python3 infra/status/status.py          live page on http://localhost:19100
    python3 infra/status/status.py --once   the same checks once, in the terminal (exit 1 if something needed is down)

Runs on the host, not in a container, so it can still say so when Docker itself is down.
Standard library only.
"""
import calendar
import json
import re
import subprocess
import sys
import threading
import time
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PORT = 19100
CACHE_S = 4

# In start order: the first red line is the thing to fix. A service needs everything above it.
SERVICES = [
    ("etcd", "Policy store (etcd)", True),
    ("mongo", "Database (MongoDB)", True),
    ("controller", "Console", True),
    ("relay", "Relay", True),
    ("backend", "Digital twin", True),
    ("twin3d", "3D digital twin", True),
    ("cte", "Trust engine", True),
    ("connector", "Gateway", True),
    ("mongo-express", "MongoDB viewer", False),
    ("etcd-workbench", "etcd viewer", False),
]
UP_FIX = "cd infra && docker compose up -d {service}"
ERROR_LINE = re.compile(r"\b(error|panic|panicked|fatal|failed|exception)\b|✗", re.I)
ROUTINE_LINE = re.compile(r'"level":"(info|warn|debug)"|"s":"[IDW]"')   # etcd and MongoDB log levels
SECRET = re.compile(r"eyJ[\w-]+\.[\w-]+\.[\w-]+|\b[0-9a-f]{40,}\b|((?:token|secret|password)\W+)\S+", re.I)


def read_env():
    env = {}
    path = ROOT / "infra" / ".env"
    if path.exists():
        for line in path.read_text().splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                key, value = line.split("=", 1)
                env[key.strip()] = value.strip()
    return env


def sh(*cmd, timeout=8):
    """Returns (ok, stdout+stderr). Never raises: a failed check is a result, not a crash."""
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return r.returncode == 0, r.stdout + r.stderr
    except (OSError, subprocess.TimeoutExpired) as e:
        return False, str(e)


def operator_tls():
    """Secure mode (docs/RUN.md, step 8): the engine answers only home certificates, so the probe
    presents the operator certificate and trusts the home CA. None otherwise."""
    pki = ROOT / "infra" / "pki" / "out"
    if read_env().get("SECT_SECURE") != "1" or not (pki / "operator.crt").exists():
        return None
    import ssl
    ctx = ssl.create_default_context(cafile=str(pki / "ca.crt"))
    ctx.load_cert_chain(str(pki / "operator.crt"), str(pki / "operator.key"))
    return ctx


def http(url, timeout=3, context=None):
    try:
        with urllib.request.urlopen(url, timeout=timeout, context=context) as r:
            return r.status < 500, r.read().decode(errors="replace")
    except Exception as e:
        return False, str(e)


def mask(line):
    return SECRET.sub(lambda m: (m.group(1) or "") + "***", line.strip())[:220]


def containers(project):
    ok, ids = sh("docker", "ps", "-aq", "--filter", f"label=com.docker.compose.project={project}")
    if not ok or not ids.strip():
        return {}
    ok, raw = sh("docker", "inspect", *ids.split())
    if not ok:
        return {}
    return {c["Config"]["Labels"]["com.docker.compose.service"]: c for c in json.loads(raw)}


def recent_errors(cid):
    _, logs = sh("docker", "logs", "--since", "5m", "--tail", "300", cid)
    return [mask(l) for l in logs.splitlines() if ERROR_LINE.search(l) and not ROUTINE_LINE.search(l)][-3:]


def uptime(started):
    try:
        secs = int(time.time() - calendar.timegm(time.strptime(started[:19], "%Y-%m-%dT%H:%M:%S")))
    except ValueError:
        return ""
    if secs < 60:
        return f"{secs}s"
    return f"{secs // 60}m" if secs < 3600 else f"{secs // 3600}h {secs % 3600 // 60}m"


def probe(service, cid, env):
    """A real check beyond 'the container exists'. Returns (healthy, detail)."""
    if service == "etcd":
        ok, out = sh("docker", "exec", cid, "etcdctl", "endpoint", "health")
        return ok, "answers" if ok else mask(out)
    if service == "mongo":
        ok, out = sh("docker", "exec", cid, "mongosh", "--quiet", "--eval", "rs.status().myState")
        return ok and out.strip().endswith("1"), "primary" if ok and out.strip().endswith("1") else "not primary yet"
    if service == "controller":
        ok, _ = http("http://127.0.0.1:3000/api/auth/csrf")
        return ok, "answers on :3000" if ok else "no answer on :3000 (it can take 30 s to start)"
    if service == "relay":
        return True, "running (QUIC has no plain probe; see errors)"
    if service == "backend":
        # Inside the container: from the host this address may be routed into the client's tunnel
        ok, out = sh("docker", "exec", cid, "python", "-c",
                     "import urllib.request as u; print(u.urlopen('http://127.0.0.1:8000/api/sensors', timeout=3).read().decode())")
        return ok, "answers" if ok else "API not answering"
    if service == "twin3d":
        ok, _ = http(f"http://127.0.0.1:{env.get('SECT_TWIN3D_PORT', '8090')}/healthz")
        return ok, "answers" if ok else "no answer on :8090 (it starts after the twin backend)"
    if service == "cte":
        tls = operator_tls()
        scheme = "https" if tls else "http"
        ok, _ = http(f"{scheme}://127.0.0.1:{env.get('SECT_CTE_PORT', '19000')}/health", context=tls)
        return ok, ("answers over mutual TLS" if tls else "answers") if ok else "no answer"
    if service == "connector":
        ok, _ = sh("docker", "exec", cid, "ip", "link", "show", "tun0")
        return ok, "tunnel interface up" if ok else "no tunnel interface: check its tokens and the relay"
    return True, "running"


def service_row(service, label, required, found, env):
    row = {"service": service, "label": label, "required": required, "state": "down", "detail": "not created",
           "uptime": "", "restarts": 0, "errors": [], "fix": UP_FIX.format(service=service)}
    c = found.get(service)
    if not c:
        return row
    st = c["State"]
    row["restarts"] = c.get("RestartCount", 0)
    if st["Status"] != "running":
        row["detail"] = f"{st['Status']}, exit code {st.get('ExitCode')}"
        row["errors"] = recent_errors(c["Id"])
        return row
    row["uptime"] = uptime(st.get("StartedAt", ""))
    ok, row["detail"] = probe(service, c["Id"], env)
    row["errors"] = recent_errors(c["Id"])
    row["state"] = "up" if ok else "starting"
    row["fix"] = "" if ok else f"cd infra && docker compose logs --tail 50 {service}"
    if service == "connector" and not ok:
        row["fix"] = "restart the gateway, then the client (docs/RUN.md, step 5)"
    return row


def client_row(found):
    """The WSL client (host interface secttun) or the client container."""
    row = {"service": "client", "label": "Client", "required": True, "state": "down", "detail": "not running",
           "uptime": "", "restarts": 0, "errors": [], "fix": "start a client (docs/RUN.md, step 5)"}
    ok, _ = sh("ip", "link", "show", "secttun")
    if ok:
        row.update(state="up", detail="WSL client, secttun interface up", fix="")
        return row
    c = found.get("client")
    if c and c["State"]["Status"] == "running":
        row.update(state="up", detail="client container", fix="", uptime=uptime(c["State"].get("StartedAt", "")),
                   restarts=c.get("RestartCount", 0), errors=recent_errors(c["Id"]))
    return row


def activity(found, env):
    """What the system is doing. Each part may be missing while its service is down."""
    info = {}
    if "mongo" in found and found["mongo"]["State"]["Status"] == "running":
        script = ("print(JSON.stringify({devices: db.devices.countDocuments({}), revoked: db.devices.countDocuments({isRevoked: true}),"
                  "connectors: db.connectors.countDocuments({}), resources: db.resources.countDocuments({}),"
                  "audit: db.auditlogs.find().sort({_id:-1}).limit(5).toArray().map(a => ({at: a.createdAt, actor: a.actor, action: a.action, message: a.message}))}))")
        ok, out = sh("docker", "exec", found["mongo"]["Id"], "mongosh", "--quiet", "sect", "--eval", script)
        if ok:
            try:
                info.update(json.loads(out.strip().splitlines()[-1]))
                for a in info.get("audit", []):
                    a["message"] = mask(str(a.get("message", "")))
            except (ValueError, IndexError):
                pass
    if "etcd" in found and found["etcd"]["State"]["Status"] == "running":
        ok, out = sh("docker", "exec", found["etcd"]["Id"], "etcdctl", "get", "/policies/", "--prefix", "--count-only", "--write-out=fields")
        m = re.search(r'"Count"\s*:\s*(\d+)', out)
        if ok and m:
            info["policies"] = int(m.group(1))
    port = env.get("SECT_CTE_PORT", "19000")
    ok, out = http(f"http://127.0.0.1:{port}/debug/decisions")
    if ok:
        try:
            decisions = json.loads(out)
            decisions = decisions.get("decisions", decisions) if isinstance(decisions, dict) else decisions
            if decisions:
                d = decisions[-1]
                info["decision"] = {k: d.get(k) for k in ("decision", "reason")}
        except ValueError:
            pass
    return info


def collect():
    env = read_env()
    links = [("Console", "http://localhost:3000"), ("Trust engine", f"http://localhost:{env.get('SECT_CTE_PORT', '19000')}"),
             ("3D twin", f"http://localhost:{env.get('SECT_TWIN3D_PORT', '8090')}"),
             ("Twin API", f"http://localhost:{env.get('SECT_BACKEND_PORT', '8000')}/api/sensors"),
             ("MongoDB viewer", "http://localhost:8081"), ("etcd viewer", "http://localhost:8002 (host etcd, port 2379)")]
    report = {"time": time.strftime("%H:%M:%S"), "links": links, "docker": True, "activity": {}, "rows": []}
    ok, out = sh("docker", "version", "--format", "{{.Server.Version}}")
    if not ok:
        report["docker"] = False
        report["rows"] = [{"service": "docker", "label": "Docker", "required": True, "state": "down",
                           "detail": "Docker is not running" if "permission" not in out else "No permission to use Docker",
                           "uptime": "", "restarts": 0, "errors": [],
                           "fix": "sudo service docker start   (or: sudo systemctl start docker)"}]
        return report
    found = containers(env.get("COMPOSE_PROJECT_NAME", "certus"))
    if not (ROOT / "infra" / ".env").exists():
        report["hint"] = "This machine is not set up yet: docs/RUN.md, steps 1 to 5"
    rows = [service_row(s, label, req, found, env) for s, label, req in SERVICES]
    rows.insert(7, client_row(found))
    report["rows"] = rows
    report["activity"] = activity(found, env)
    return report


_lock = threading.Lock()
_cache = (0.0, None)


def cached():
    global _cache
    with _lock:
        if time.time() - _cache[0] > CACHE_S:
            _cache = (time.time(), collect())
        return _cache[1]


PAGE = """<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Certus Status</title><style>
:root{color-scheme:light dark;--bg:#f4f5f7;--card:#fff;--ink:#1d2330;--muted:#6b7385;--line:#e2e5ea;--good:#14804a;--warn:#a15c00;--bad:#c62828}
@media(prefers-color-scheme:dark){:root{--bg:#14171c;--card:#1d2127;--ink:#e6e8ec;--muted:#98a0ae;--line:#2d323a;--good:#3fb97f;--warn:#e0a03c;--bad:#ef6a6a}}
*{box-sizing:border-box}body{margin:0;padding:20px 16px;background:var(--bg);color:var(--ink);font:15px/1.45 system-ui,sans-serif}
main{max-width:1000px;margin:auto}h1{font-size:20px;margin:0}h2{font-size:14px;margin:0 0 10px;color:var(--muted);font-weight:600}
header{display:flex;justify-content:space-between;align-items:baseline;gap:12px;margin-bottom:14px;flex-wrap:wrap}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px;margin-bottom:14px}
#banner{font-weight:600}#banner.ok{color:var(--good)}#banner.bad{color:var(--bad)}
.row{display:grid;grid-template-columns:22px 1fr auto;gap:10px;padding:9px 0;border-top:1px solid var(--line)}.row:first-child{border-top:0}
.n{color:var(--muted);text-align:right}.state{font-weight:600}.up{color:var(--good)}.starting{color:var(--warn)}.down{color:var(--bad)}
.detail,.meta{color:var(--muted);font-size:13px}.meta{text-align:right;white-space:nowrap}
code{display:block;margin-top:5px;padding:6px 8px;background:var(--bg);border-radius:6px;font-size:13px;overflow-wrap:anywhere}
.err{color:var(--bad);font-size:12px;margin-top:4px;overflow-wrap:anywhere}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(110px,1fr));gap:10px}.num{font-size:22px;font-weight:600;font-variant-numeric:tabular-nums}
.log{font-size:13px;padding:5px 0;border-top:1px solid var(--line);overflow-wrap:anywhere}.log:first-child{border-top:0}a{color:inherit}
</style></head><body><main>
<header><h1>Certus status</h1><span class="detail" id="time"></span></header>
<div class="card" id="banner"></div>
<div class="card"><h2>Services, in start order. Fix the first red line first.</h2><div id="rows"></div></div>
<div class="card"><h2>What is going on</h2><div class="grid" id="counts"></div><div id="decision" class="detail" style="margin-top:10px"></div></div>
<div class="card"><h2>Latest console events</h2><div id="audit" class="detail">None yet.</div></div>
<div class="card"><h2>Open</h2><div id="links" class="detail"></div></div>
</main><script>
const el=(t,c,x)=>{const e=document.createElement(t);if(c)e.className=c;if(x!=null)e.textContent=x;return e};
function render(r){
  document.getElementById('time').textContent='updated '+r.time;
  const b=document.getElementById('banner'),bad=r.rows.filter(x=>x.required&&x.state!=='up');
  b.className='card '+(bad.length?'bad':'ok');
  b.textContent=r.hint||(bad.length?bad.length+' needed service(s) not up. Start with: '+bad[0].label:'All needed services are up.');
  const rows=document.getElementById('rows');rows.replaceChildren();
  r.rows.forEach((s,i)=>{
    const row=el('div','row');row.append(el('div','n',i+1));
    const mid=el('div');const title=el('div');title.append(el('b',null,s.label+' '),el('span','state '+s.state,s.state));
    mid.append(title,el('div','detail',s.detail));
    if(s.fix&&s.state!=='up')mid.append(el('code',null,s.fix));
    s.errors.forEach(e=>mid.append(el('div','err',e)));
    row.append(mid,el('div','meta',(s.uptime?'up '+s.uptime:'')+(s.restarts?' · '+s.restarts+' restarts':'')));
    rows.append(row);
  });
  const a=r.activity||{},c=document.getElementById('counts');c.replaceChildren();
  [['Policies',a.policies],['Devices',a.devices],['Revoked',a.revoked],['Gateways',a.connectors],['Resources',a.resources]].forEach(([k,v])=>{
    const d=el('div');d.append(el('div','num',v==null?'–':v),el('div','detail',k));c.append(d)});
  const dec=a.decision;document.getElementById('decision').textContent=dec?'Latest engine decision: '+dec.decision+(dec.reason?' ('+dec.reason+')':''):'No engine decision yet.';
  const au=document.getElementById('audit');if(a.audit&&a.audit.length){au.replaceChildren();a.audit.forEach(x=>au.append(el('div','log',(x.at||'').slice(11,19)+'  '+x.actor+'  '+x.action+'  '+x.message)))}
  const l=document.getElementById('links');l.replaceChildren();r.links.forEach(([n,u])=>{const d=el('div');const url=u.split(' ')[0];const k=el('a',null,n);k.href=url;d.append(k,' '+u);l.append(d)});
}
async function tick(){try{render(await (await fetch('/api/status')).json())}catch(e){document.getElementById('banner').textContent='This page lost its server: python3 infra/status/status.py'}}
tick();setInterval(tick,3000);
</script></body></html>"""


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/api/status":
            body, kind = json.dumps(cached()).encode(), "application/json"
        elif self.path == "/":
            body, kind = PAGE.encode(), "text/html; charset=utf-8"
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


def once():
    report = collect()
    colours = {"up": "\033[32m", "starting": "\033[33m", "down": "\033[31m"}
    bad = False
    for i, s in enumerate(report["rows"], 1):
        print(f"{i:>2} {s['label']:<22} {colours[s['state']]}{s['state']:<9}\033[0m {s['detail']}"
              + (f"  [up {s['uptime']}]" if s["uptime"] else ""))
        if s["state"] != "up":
            bad = bad or s["required"]
            print(f"     fix: {s['fix']}")
        for e in s["errors"]:
            print(f"     \033[2m{e}\033[0m")
    a = report["activity"]
    if a:
        print(f"\npolicies {a.get('policies', '-')}  devices {a.get('devices', '-')}  revoked {a.get('revoked', '-')}  "
              f"gateways {a.get('connectors', '-')}  resources {a.get('resources', '-')}")
    if a.get("decision"):
        print(f"latest engine decision: {a['decision'].get('decision')}")
    print()
    for name, url in report["links"]:
        print(f"{name:<16} {url}")
    if report.get("hint"):
        print("\n" + report["hint"])
    return 1 if bad else 0


def check():
    assert mask("token: eyJabc.def.ghi") == "token: ***"
    assert "***" in mask("key " + "a" * 64)
    assert "hunter2" not in mask("password=hunter2")
    assert ERROR_LINE.search("[E2E] ✗ dropped") and not ERROR_LINE.search("all fine")
    assert ROUTINE_LINE.search('{"level":"warn","msg":"failed"}') and not ROUTINE_LINE.search('{"level":"error"}')


if __name__ == "__main__":
    check()
    if "--once" in sys.argv:
        sys.exit(once())
    print(f"Certus status page: http://localhost:{PORT}  (Ctrl+C to stop)")
    try:
        ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
    except KeyboardInterrupt:
        pass
