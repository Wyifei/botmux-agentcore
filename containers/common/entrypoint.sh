#!/usr/bin/env bash
# Start the native-telemetry collector, wait until it is healthy, then exec the
# service. A collector that fails to start is logged but does not block the
# agent: turns must keep working even when usage export is degraded.
set -uo pipefail

OTELCOL=/usr/local/bin/otelcol-contrib
CONFIG=/app/otel-collector-config.yaml
LOG=/tmp/otel-collector.log

if [ -x "$OTELCOL" ] && [ -f "$CONFIG" ]; then
  "$OTELCOL" --config "$CONFIG" >"$LOG" 2>&1 &
  for _ in $(seq 1 30); do
    if curl -fsS -o /dev/null --max-time 1 http://127.0.0.1:13133; then
      echo "[entrypoint] otel collector healthy"
      break
    fi
    sleep 1
  done
  curl -fsS -o /dev/null --max-time 1 http://127.0.0.1:13133 \
    || { echo "[entrypoint] COLLECTOR_STARTUP_ERROR: see $LOG" >&2; tail -n 20 "$LOG" >&2; }
fi

exec "$@"
