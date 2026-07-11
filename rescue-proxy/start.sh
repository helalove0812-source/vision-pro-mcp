#!/usr/bin/env bash
# start.sh -- one-shot launcher for visionpro-proxy
#
# Runs the proxy in the background and writes its pid to /tmp/visionpro-proxy.pid
# and logs to proxy.log. Re-running kills the previous instance first.

set -e

cd "$(dirname "$0")"

if [ ! -f .env ] && [ -f .env.example ]; then
  echo "[start.sh] No .env found; copying .env.example -> .env. Edit it to set VISIONPRO_API_KEY."
  cp .env.example .env
fi

# If visionpro mcp config exists, the proxy will already pick up API key from
# ~/.visionpro/config.json. Nothing to do.
if [ ! -f .env ] && [ ! -f "$HOME/.visionpro/config.json" ]; then
  echo "[start.sh] WARN: no .env and no ~/.visionpro/config.json -- VISIONPRO_API_KEY missing."
  echo "[start.sh]       rescue will fail. Set VISIONPRO_API_KEY in .env before relying on this."
fi

PID_FILE=/tmp/visionpro-proxy.pid
if [ -f "$PID_FILE" ]; then
  OLD_PID=$(cat "$PID_FILE")
  if kill -0 "$OLD_PID" 2>/dev/null; then
    echo "[start.sh] killing previous instance pid=$OLD_PID"
    kill "$OLD_PID" || true
    sleep 0.3
  fi
  rm -f "$PID_FILE"
fi

PORT="${PORT:-8787}"
HOST="${HOST:-127.0.0.1}"

nohup env PORT="$PORT" HOST="$HOST" node proxy.js > proxy.log 2>&1 &
PID=$!
echo "$PID" > "$PID_FILE"
echo "[start.sh] visionpro-proxy started pid=$PID, http://$HOST:$PORT"
echo "[start.sh] logs:   tail -f proxy.log"
echo "[start.sh] stop:   kill \$(cat $PID_FILE)"
echo "[start.sh] health: curl http://$HOST:$PORT/health"
