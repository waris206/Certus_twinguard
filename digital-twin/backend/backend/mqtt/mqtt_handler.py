import paho.mqtt.client as mqtt
import json
import os
import traceback
import time
from backend.models.schemas import SensorInput

# MQTT Configuration
broker = "localhost"
port = 1883

topic_cmd = "home/device/control"
topic_sensor = "home/sensor/data"

# ✅ Callback when MQTT client connects
def on_connect(client, userdata, flags, rc):
    print(f"✅ MQTT connected with result code {rc}")
    client.subscribe([(topic_cmd, 0), (topic_sensor, 0)])

# ✅ Callback when a message is received
def on_message(client, userdata, msg):
    try:
        if msg.topic == topic_cmd:
            payload = msg.payload.decode()
            print(f"[MQTT] ✅ Control Command Received: {payload}")
            # 🔧 Add actuator/device logic here if needed

        elif msg.topic == topic_sensor:
            payload = json.loads(msg.payload.decode())

            # Authenticated readings (backend/sensor_auth.py): with SENSOR_HMAC_KEY set, anything
            # not signed by the sensor bridge is dropped here, before it can reach the twin's state.
            from backend.sensor_auth import accept
            reading = accept(payload)
            if reading is None:
                return

            data = SensorInput(**reading)
            print(f"[MQTT] 📡 Sensor Data Received: {data}")

            # 🔁 Import here to avoid circular import
            from backend.controller.logic import handle_sensor_data
            handle_sensor_data(data)

    except Exception as e:
        print(f"❌ Error in MQTT on_message: {e}")
        traceback.print_exc()

# ✅ MQTT Publish function
def mqtt_publish(topic, message):
    try:
        result = client.publish(topic, message)
        status = result[0]
        if status == 0:
            print(f"[MQTT] 📤 Published to {topic}: {message}")
        else:
            print(f"[MQTT] ❌ Failed to publish to {topic}")
    except Exception as e:
        print(f"❌ MQTT publish error: {e}")

# ✅ Initialize MQTT Client
client = mqtt.Client()
# A broker with allow_anonymous false (infra/mosquitto/): the twin's own account, which may read
# sensor data and publish device commands but not publish sensor data (see the ACL there).
if os.environ.get("MQTT_USERNAME"):
    client.username_pw_set(os.environ["MQTT_USERNAME"], os.environ.get("MQTT_PASSWORD"))
client.on_connect = on_connect
client.on_message = on_message

# ✅ Start MQTT Loop
def start_mqtt():
    try:
        client.connect(broker, port)
        client.loop_start()
        print("🚀 MQTT loop started.")
    except Exception as e:
        print(f"❌ Failed to connect to MQTT broker: {e}")

# ✅ Run this file directly
if __name__ == "__main__":
    start_mqtt()
    try:
        while True:
            time.sleep(1)  # Keep script alive
    except KeyboardInterrupt:
        print("❌ MQTT stopped by user")
        client.loop_stop()
        client.disconnect()
