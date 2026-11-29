from fastapi import APIRouter, HTTPException
from backend.models.schemas import SensorInput, SignedSensorInput, DeviceCommand
from backend.controller.logic import (
    handle_sensor_data,
    handle_device_command,
    fetch_latest_readings,
    fetch_device_status
)
from backend.sensor_auth import VERIFIER, accept

router = APIRouter()

@router.post("/sensor")
def receive_sensor_data(data: SignedSensorInput):
    # The twin is a resource a resident's session can reach, so this route is a way in for anyone
    # holding a credential. With SENSOR_HMAC_KEY set it takes only readings the bridge signed
    # (backend/sensor_auth.py), checked exactly as on the MQTT path.
    reading = accept(data.model_dump(exclude_none=True))
    if reading is None:
        raise HTTPException(status_code=403, detail="sensor reading not authenticated")
    return handle_sensor_data(SensorInput(**reading))

@router.get("/sensor/auth")
def sensor_auth_stats():
    return VERIFIER.stats()

@router.post("/command")
def send_device_command(data: DeviceCommand):
    return handle_device_command(data)

@router.get("/sensors")
def get_sensors():
    return fetch_latest_readings()

@router.get("/devices")
def get_devices():
    return fetch_device_status()
