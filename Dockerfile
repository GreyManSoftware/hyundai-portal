FROM python:3.13-slim-bookworm@sha256:f0fa218d5b06f9b9235024fa061cde2cb141f726de52134471053d2d9b5324a3 AS base
WORKDIR /app
ENV PYTHONUNBUFFERED=1 PYTHONDONTWRITEBYTECODE=1 PORTAL_DATA=/data
COPY requirements.txt ./
RUN pip install --no-cache-dir --only-binary=:all: -r requirements.txt && pip check \
    && install -d -m 0700 -o 10001 -g 10001 /data

FROM base AS sources
COPY portal/*.py ./portal/
COPY web/index.html web/app.css web/app.js web/vehicle.svg ./web/
COPY web/js/*.js ./web/js/

FROM sources AS test
COPY requirements-dev.txt ./
RUN pip install --no-cache-dir --only-binary=:all: -r requirements-dev.txt && pip check
COPY tests/test_portal.py ./tests/
USER 10001:10001
CMD ["python", "-m", "pytest", "-q", "-p", "no:cacheprovider", "tests"]

FROM sources AS app
LABEL org.opencontainers.image.source="https://github.com/GreyManSoftware/hyundai-portal"
USER 10001:10001
VOLUME /data
EXPOSE 8089
HEALTHCHECK --interval=60s --timeout=5s --start-period=30s \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8089/api/health', timeout=4)"
CMD ["uvicorn", "--factory", "portal.main:app", "--host", "0.0.0.0", "--port", "8089", "--no-access-log"]
