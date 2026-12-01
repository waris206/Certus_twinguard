# Digital twin backend with its MQTT broker in the same container (the twin connects to
# localhost:1883). Build context: digital-twin/backend.
# paho-mqtt stays below 2.0: the twin creates mqtt.Client() without a callback API version,
# which 2.x rejects at import time.
FROM python:3.11-slim
RUN apt-get update && apt-get install -y --no-install-recommends mosquitto mosquitto-clients iproute2 \
    && rm -rf /var/lib/apt/lists/*
# The broker is the home's MQTT bus. The 3D twin (172.28.0.11) subscribes over the home network; the
# ESP32 bridge on the laptop pipes its messages in with docker compose exec (docs/RUN.md, step 6).
RUN printf 'listener 1883\nallow_anonymous true\n' > /etc/mosquitto/conf.d/certus.conf
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt "paho-mqtt<2"
COPY . .
EXPOSE 8000
# TWIN_OP_ENDPOINTS (optional, backend/api/op_scope.py): one extra address per operation class, added
# to this container's interface at start (needs cap NET_ADMIN, set in docker-compose.demo.yml).
CMD ["sh", "-c", "for e in $(echo \"$TWIN_OP_ENDPOINTS\" | tr , ' '); do ip addr replace \"${e%%=*}/16\" dev eth0 || echo \"could not add ${e%%=*}\"; done; mosquitto -d -c /etc/mosquitto/mosquitto.conf && sleep 1 && exec uvicorn backend.main:app --host 0.0.0.0 --port 8000"]
