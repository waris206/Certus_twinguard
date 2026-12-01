from backend.utils.mqtt_utils import mqtt_publish

import time
from threading import Timer
from datetime import datetime

# 💾 In-memory sensor and device state buffers
sensor_state = {}
device_state = {}
# When each sensor last reported, and when motion was last seen (time.monotonic()).
# The publisher uses them for staleness and the occupancy hold, both off unless configured.
sensor_seen = {}
last_motion = {"at": None}
# The same moments on the wall clock, sent to the engine with each snapshot so it can tell how old
# each observation is, not only the snapshot (the snapshot is republished every second regardless).
sensor_ts = {}

# 🔁 Publish current state to the CTE every 1 sec
def auto_publish_state():
    # 🔁 Import here to avoid circular import
    from backend.cte.publisher import publish_state
    publish_state(sensor_state, device_state, sensor_seen, last_motion["at"], sensor_ts)

    Timer(1.0, auto_publish_state).start()

# 🟢 Start the real-time automation loop
auto_publish_state()

# ✅ When new sensor data is received via MQTT
def handle_sensor_data(data):
    sensor_state[data.type] = data.value
    sensor_seen[data.type] = time.monotonic()
    sensor_ts[data.type] = time.time()
    if data.type == "motion" and float(data.value) > 0:
        last_motion["at"] = sensor_seen[data.type]
    print(f"[MQTT] 📡 Sensor Data Updated → {data.type}: {data.value}")
    return {"message": f"{data.type} updated in buffer"}

# ✅ When user sends command manually (e.g., from UI/Unity)
def handle_device_command(data):
    device_state[data.device] = data.action
    mqtt_publish("home/device/control", f"{data.device}:{data.action}")
    print(f"[Manual] 💡 {data.device} turned {data.action}")
    return {"message": f"{data.device} turned {data.action}"}

# ✅ API: Fetch latest combined sensor reading
def fetch_latest_readings():
    if not sensor_state:
        return None
    reading = sensor_state.copy()
    reading["timestamp"] = datetime.utcnow().isoformat()
    return reading

# ✅ API: Get current state of all actuators/devices
def fetch_device_status():
    return device_state.copy()
