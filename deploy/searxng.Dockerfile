# SearXNG runtime with a supported Alpine base so the final image has a
# verifiable OS package inventory. The application source and entrypoint
# remain pinned to the exact official image digest used by the deployment.
ARG SUBJECT_AGENT_SEARXNG_IMAGE=searxng/searxng@sha256:d0aaeb14880e6e92bde1518fcc7261e995783367d63d95203383607bef9c6516
ARG SUBJECT_AGENT_PYTHON_IMAGE=mirror.gcr.io/library/python@sha256:2e740b2c28a426e74f11396c05e38afb3191acced75045b8d62df573c1dc8ce8
FROM ${SUBJECT_AGENT_SEARXNG_IMAGE} AS upstream

FROM ${SUBJECT_AGENT_PYTHON_IMAGE}

ENV PYTHONDONTWRITEBYTECODE=1 \
  PYTHONUNBUFFERED=1 \
  PYTHONPATH=/usr/local/searxng \
  __SEARXNG_CONFIG_PATH=/etc/searxng \
  __SEARXNG_DATA_PATH=/var/cache/searxng \
  __SEARXNG_VERSION=2026.7.26-b060c780d \
  GRANIAN_PROCESS_NAME=searxng \
  GRANIAN_INTERFACE=wsgi \
  GRANIAN_HOST=:: \
  GRANIAN_PORT=8080 \
  GRANIAN_WEBSOCKETS=false \
  GRANIAN_BLOCKING_THREADS=4 \
  GRANIAN_WORKERS_KILL_TIMEOUT=30s \
  GRANIAN_BLOCKING_THREADS_IDLE_TIMEOUT=5m

RUN apk add --no-cache ca-certificates \
  && addgroup -S -g 977 searxng \
  && adduser -S -D -H -u 977 -G searxng -s /sbin/nologin searxng \
  && mkdir -p /usr/local/searxng /etc/searxng /var/cache/searxng

WORKDIR /usr/local/searxng
COPY --from=upstream --chown=searxng:searxng /usr/local/searxng/searx ./searx
COPY --from=upstream --chown=root:root /usr/local/searxng/entrypoint.sh ./entrypoint.sh
COPY --from=upstream --chown=searxng:searxng /usr/local/searxng/settings.template.yml ./settings.template.yml
COPY deploy/searxng-requirements.txt /tmp/searxng-requirements.txt

# pip/setuptools/wheel are build-time tooling only. Leaving their bundled
# copies in the runtime image makes the scanner report stale vendored packages
# that SearXNG never imports.
RUN python -m venv --copies /usr/local/searxng/.venv \
  && /usr/local/searxng/.venv/bin/python -m pip install --no-cache-dir --disable-pip-version-check -r /tmp/searxng-requirements.txt \
  && rm -f /tmp/searxng-requirements.txt \
  && rm -rf \
    /usr/local/lib/python3.14/ensurepip \
    /usr/local/lib/python3.14/site-packages/pip* \
    /usr/local/searxng/.venv/bin/pip* \
    /usr/local/searxng/.venv/lib/python3.14/site-packages/pip* \
    /usr/local/searxng/.venv/lib/python3.14/site-packages/setuptools* \
    /usr/local/searxng/.venv/lib/python3.14/site-packages/wheel* \
    /usr/local/bin/pip* \
  && chown -R searxng:searxng /usr/local/searxng /var/cache/searxng \
  && chmod 0755 /usr/local/searxng/entrypoint.sh

VOLUME ["/etc/searxng", "/var/cache/searxng"]
EXPOSE 8080
ENTRYPOINT ["/usr/local/searxng/entrypoint.sh"]
