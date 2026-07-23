#!/usr/bin/env bash
# start.sh -- launcher for visionpro-proxy (supervised by default)
#
# Runs the proxy in the background, supervised so it auto-restarts if the
# node process exits (a crash no longer leaves ANTHROPIC_BASE_URL pointing
# at a dead port). Writes the supervisor pid to /tmp/visionpro-proxy.pid
# and logs to proxy.log. Re-running kills the previous instance first.
#
# Env:
#   SUPERVISE=1   (default) auto-restart on exit. Set SUPERVISE=0 for a
#                 single unsupervised run (old behaviour).
#   PORT=8787     listen port
#   HOST=127.0.0.1 listen host

set -e

cd "$(dirname "$0")"

if [ ! -f .env ] && [ -f .env.example ]; then
  echo "[start.sh] No .env found; copying .env.example -> .env. Edit it to set VISIONPRO_API_KEY / UPSTREAM_URL."
  cp .env.example .env
fi

if [ ! -f .env ] && [ ! -f "$HOME/.visionpro/config.json" ]; then
  echo "[start.sh] WARN: no .env and no ~/.visionpro/config.json -- VISIONPRO_API_KEY missing."
  echo "[start.sh]       rescue will fail. Set VISIONPRO_API_KEY in .env before relying on this."
fi

PID_FILE=/tmp/visionpro-proxy.pid
LOG=proxy.log

# Kill a previous instance AND any node child it supervised.
if [ -f "$PID_FILE" ]; then
  OLD_PID=$(cat "$PID_FILE" 2>/dev/null || true)
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "[start.sh] killing previous instance pid=$OLD_PID (+ children)"
    pkill -P "$OLD_PID" 2>/dev/null || true   # kill supervised node child
    kill "$OLD_PID" 2>/dev/null || true
    sleep 0.5
  fi
  rm -f "$PID_FILE"
fi

PORT="${PORT:-8787}"
HOST="${HOST:-127.0.0.1}"
SUPERVISE="${SUPERVISE:-1}"

# Supervisor: restart node whenever it exits. The supervisor itself is the pid
# we record, so "stop" (kill <supervisor>) traps TERM/INT, kills the node
# child, and exits -- no orphaned node holding the port.
supervise_loop() {
  trap 'kill "$child" 2>/dev/null; exit 0' TERM INT
  while true; do
    node proxy.js &
    child=$!
    wait "$child" || true
    rc=$?
    echo "[supervisor] proxy exited rc=$rc; restarting in 1s ($(date -Iseconds 2>/dev/null || date))" >&2
    sleep 1
  done
}

if [ "$SUPERVISE" = "1" ]; then
  nohup bash -c "$(declare -f supervise_loop); PORT='$PORT' HOST='$HOST' supervise_loop" >> "$LOG" 2>&1 &
else
  nohup env PORT="$PORT" HOST="$HOST" node proxy.js >> "$LOG" 2>&1 &
fi
PID=$!
echo "$PID" > "$PID_FILE"

mode="(supervised, auto-restart)"
[ "$SUPERVISE" = "1" ] || mode="(unsupervised, one-shot)"
echo "[start.sh] visionpro-proxy started pid=$PID $mode, http://$HOST:$PORT"
echo "[start.sh] logs:   tail -f $LOG"
echo "[start.sh] stop:   kill \$(cat $PID_FILE)   (also kills supervised child)"
echo "[start.sh] health: curl http://$HOST:$PORT/health"