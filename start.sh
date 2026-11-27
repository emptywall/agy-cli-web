#!/usr/bin/env bash
set -euo pipefail

WEB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PID_FILE="$WEB_DIR/.agy-web.pid"
ENV_FILE="$WEB_DIR/agy-web.env"
LOG_DIR="$WEB_DIR/logs"
LOG_FILE="$LOG_DIR/agy-web.log"
SERVICE_NAME="agy-web.service"
USER_UNIT_PATH="$HOME/.config/systemd/user/$SERVICE_NAME"

# Track explicit caller overrides before applying defaults
EXPLICIT_HOST="${HOST:-}"
EXPLICIT_PORT="${PORT:-}"
EXPLICIT_WORKSPACE="${AGY_WORKSPACE:-}"

HOST="${HOST:-127.0.0.1}"
PORT="${PORT:-3900}"
WORKSPACE="${AGY_WORKSPACE:-/home/ubuntu/antigravity}"
export PATH="$HOME/.local/bin:$PATH"

has_systemd_unit() {
  [[ -f "$USER_UNIT_PATH" ]] && command -v systemctl >/dev/null 2>&1 && systemctl --user status >/dev/null 2>&1
}

sync_env_overrides() {
  if [[ ! -f "$ENV_FILE" ]]; then
    return 0
  fi
  if [[ -n "$EXPLICIT_HOST" ]]; then
    sed -i "s|^HOST=.*|HOST=$EXPLICIT_HOST|" "$ENV_FILE"
  fi
  if [[ -n "$EXPLICIT_PORT" ]]; then
    sed -i "s|^PORT=.*|PORT=$EXPLICIT_PORT|" "$ENV_FILE"
  fi
  if [[ -n "$EXPLICIT_WORKSPACE" ]]; then
    sed -i "s|^AGY_WORKSPACE=.*|AGY_WORKSPACE=$EXPLICIT_WORKSPACE|" "$ENV_FILE"
  fi
}

stop_legacy_pid() {
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      for _ in $(seq 1 20); do
        if ! kill -0 "$pid" 2>/dev/null; then
          break
        fi
        sleep 0.2
      done
    fi
    rm -f "$PID_FILE"
  fi
}

is_running_pid() {
  if [[ -f "$PID_FILE" ]]; then
    local pid
    pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      return 0
    fi
  fi
  return 1
}

cmd="${1:-start}"

if has_systemd_unit; then
  mkdir -p "$LOG_DIR"
  case "$cmd" in
    start)
      sync_env_overrides
      stop_legacy_pid
      systemctl --user start "$SERVICE_NAME"
      sleep 1
      systemctl --user --no-pager status "$SERVICE_NAME" | head -n 12
      cat "$WEB_DIR/access-url.txt" 2>/dev/null || true
      ;;
    stop)
      systemctl --user stop "$SERVICE_NAME"
      stop_legacy_pid
      echo "agy-web stopped (systemd)"
      ;;
    restart)
      sync_env_overrides
      stop_legacy_pid
      systemctl --user restart "$SERVICE_NAME"
      sleep 1
      systemctl --user --no-pager status "$SERVICE_NAME" | head -n 12
      cat "$WEB_DIR/access-url.txt" 2>/dev/null || true
      ;;
    status)
      systemctl --user --no-pager status "$SERVICE_NAME"
      cat "$WEB_DIR/access-url.txt" 2>/dev/null || true
      ;;
    url)
      cat "$WEB_DIR/access-url.txt"
      ;;
    *)
      echo "Usage: $0 {start|stop|restart|status|url}"
      exit 2
      ;;
  esac
  exit 0
fi

case "$cmd" in
  start)
    if is_running_pid; then
      echo "agy-web is already running (PID $(cat "$PID_FILE"))"
      cat "$WEB_DIR/access-url.txt" 2>/dev/null || true
      exit 0
    fi
    mkdir -p "$LOG_DIR"
    if command -v setsid >/dev/null 2>&1; then
      setsid nohup node "$WEB_DIR/server.mjs" --host "$HOST" --port "$PORT" --workspace "$WORKSPACE" \
        >"$LOG_FILE" 2>&1 </dev/null &
    else
      nohup node "$WEB_DIR/server.mjs" --host "$HOST" --port "$PORT" --workspace "$WORKSPACE" \
        >"$LOG_FILE" 2>&1 </dev/null &
    fi
    pid=$!
    echo "$pid" > "$PID_FILE"
    sleep 1
    if kill -0 "$pid" 2>/dev/null; then
      echo "agy-web started (PID $pid)"
      cat "$WEB_DIR/access-url.txt" 2>/dev/null || true
    else
      echo "agy-web failed to start. Log:"
      cat "$LOG_FILE"
      rm -f "$PID_FILE"
      exit 1
    fi
    ;;
  stop)
    stop_legacy_pid
    echo "agy-web stopped"
    ;;
  restart)
    "$0" stop
    "$0" start
    ;;
  status)
    if is_running_pid; then
      echo "agy-web is running (PID $(cat "$PID_FILE"))"
      cat "$WEB_DIR/access-url.txt" 2>/dev/null || true
    else
      echo "agy-web is not running"
      exit 1
    fi
    ;;
  url)
    cat "$WEB_DIR/access-url.txt"
    ;;
  *)
    echo "Usage: $0 {start|stop|restart|status|url}"
    exit 2
    ;;
esac
