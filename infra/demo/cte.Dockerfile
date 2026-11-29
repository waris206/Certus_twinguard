# Trust engine service for the demo. Build context: continuous-trust-engine/.
# The engine code is copied unchanged; cte_demo.py adds the decision record and the dashboard.
FROM python:3.12-slim
WORKDIR /app
COPY continuous-trust-engine/requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY continuous-trust-engine/cte ./cte
COPY infra/demo/cte_demo.py infra/demo/dashboard.html ./
EXPOSE 9000
CMD ["uvicorn", "cte_demo:app", "--host", "0.0.0.0", "--port", "9000"]
