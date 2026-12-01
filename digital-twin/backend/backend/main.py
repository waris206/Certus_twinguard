from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from backend.api import op_scope
from backend.api.routes import router
from backend.mqtt.mqtt_handler import start_mqtt

app = FastAPI(title="Smart Home Digital Twin")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.middleware("http")
async def operation_scope(request: Request, call_next):
    # The address this connection arrived on picks the operation class (backend/api/op_scope.py).
    denied = op_scope.check_request(op_scope.local_ip(request), request.method, request.url.path)
    if denied:
        return JSONResponse(status_code=denied[0], content={"detail": denied[1]})
    return await call_next(request)

app.include_router(router, prefix="/api")

@app.get("/")
def root():
    return {"status": "Backend is running"}

start_mqtt()
