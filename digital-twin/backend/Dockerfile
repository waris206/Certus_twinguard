# Smart Home Digital Twin backend (FastAPI) — the protected Resource behind the
# connector. Boots offline: MQTT connect failures are swallowed and the Firebase
# admin cert is loaded from a file (no network at import). `/` returns
# {"status":"Backend is running"} which is enough to prove the tunnel end-to-end.
FROM python:3.11-slim
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY . .
EXPOSE 8000
# WORKDIR holds the `backend/` package; the Firebase cert path is relative to it.
CMD ["uvicorn", "backend.main:app", "--host", "0.0.0.0", "--port", "8000"]
