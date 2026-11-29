from typing import Optional

from pydantic import BaseModel

class SensorInput(BaseModel):
    type: str
    value: float
    timestamp: str

class SignedSensorInput(SensorInput):
    """A reading as the sensor bridge sends it, with its signature (backend/sensor_auth.py)."""
    board: Optional[str] = None
    ctr: Optional[int] = None
    mac: Optional[str] = None

class DeviceCommand(BaseModel):
    device: str
    action: str
