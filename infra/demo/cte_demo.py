"""Trust engine service for the live demo: the unchanged engine from cte.service, plus a
read-only record of its decisions and a dashboard page.

create_service_app() accepts the sink that receives every decision. This module passes one
that keeps the last few hundred decisions (ALLOW included, with the per-world evidence) and
then hands each decision to the normal ControllerSink, so enforcement is exactly as in
production. Nothing in cte/ is modified.

    uvicorn cte_demo:app --host 0.0.0.0 --port 9000
    GET /                   dashboard
    GET /debug/decisions    recent decisions, oldest first
    GET /debug/state        the twin snapshot the engine is using right now
"""
import os
from collections import deque
from pathlib import Path

from fastapi.responses import HTMLResponse

from cte.service import ControllerSink, create_service_app

decisions: deque = deque(maxlen=400)
forward = ControllerSink(os.getenv("CTE_CONTROLLER_URL") or None,
                         os.getenv("CTE_SHARED_SECRET") or None)


def record_and_forward(decision) -> None:
    decisions.append(decision.model_dump())
    forward(decision)


app = create_service_app(sink=record_and_forward)
app.state.sink = forward          # /stats reads sent/failed/dropped from the real sink
PAGE = Path(__file__).with_name("dashboard.html")


@app.get("/", response_class=HTMLResponse)
def dashboard():
    return PAGE.read_text(encoding="utf-8")


@app.get("/debug/decisions")
def recent_decisions():
    return list(decisions)


@app.get("/debug/state")
def current_state():
    snap = app.state.feed.current()
    return {"state": snap.model_dump() if snap else None, "age_s": app.state.feed.age_s()}
