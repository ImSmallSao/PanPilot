FROM python:3.12-slim AS cli
WORKDIR /build
COPY fetch_cli.py .
RUN python fetch_cli.py && ./BaiduPCS-Go -v

FROM python:3.12-slim
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PANPILOT_DATA=/data PANPILOT_FILES=/files PANPILOT_HOST=0.0.0.0 HOME=/data
RUN apt-get update && apt-get install -y --no-install-recommends tzdata ca-certificates && rm -r /var/lib/apt/lists/*
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY --from=cli /build/BaiduPCS-Go .
COPY app.py index.html LICENSE NOTICE ./
COPY static/ static/
USER 1000:1000
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s CMD ["python","-c","import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=3)"]
CMD ["python", "app.py"]
