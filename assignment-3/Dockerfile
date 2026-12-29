FROM python:3.12-slim
WORKDIR /app
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 HF_HOME=/var/lib/digest/embedding-models/hf HF_HUB_DISABLE_TELEMETRY=1
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt fastembed==0.10.0 \
    && groupadd --gid 10001 digest \
    && useradd --uid 10001 --gid 10001 --no-create-home digest \
    && install -d -o digest -g digest /var/lib/digest \
    && touch /var/lib/digest/.keep
COPY digest_engine ./digest_engine
USER digest
CMD ["python", "-m", "digest_engine.telegram_bot"]
