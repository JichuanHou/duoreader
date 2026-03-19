#!/bin/zsh

set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
PORT=5173
URL="http://localhost:${PORT}/library"
RUNTIME_DIR="${APP_DIR}/.duoreader"
LOG_FILE="${RUNTIME_DIR}/dev.log"

# Finder-launched apps on macOS often get a minimal PATH, so include common
# Homebrew and system locations explicitly before resolving node/npm.
export PATH="/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/local/sbin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

mkdir -p "$RUNTIME_DIR"
cd "$APP_DIR"

resolve_bin() {
  local name="$1"
  if command -v "$name" >/dev/null 2>&1; then
    command -v "$name"
    return 0
  fi

  local candidates=(
    "/opt/homebrew/bin/${name}"
    "/usr/local/bin/${name}"
    "/usr/bin/${name}"
    "/bin/${name}"
  )

  local candidate=""
  for candidate in "${candidates[@]}"; do
    if [ -x "$candidate" ]; then
      echo "$candidate"
      return 0
    fi
  done

  return 1
}

NODE_BIN="$(resolve_bin node || true)"
NPM_BIN="$(resolve_bin npm || true)"

if [ -z "$NODE_BIN" ] || [ -z "$NPM_BIN" ]; then
  osascript -e 'display alert "DuoReader" message "npm is not installed or not available in PATH." as critical'
  exit 1
fi

if lsof -iTCP:"${PORT}" -sTCP:LISTEN >/dev/null 2>&1; then
  open "$URL"
  exit 0
fi

if [ ! -d "${APP_DIR}/node_modules" ]; then
  "$NPM_BIN" install >"$LOG_FILE" 2>&1 || {
    osascript -e 'display alert "DuoReader" message "Dependency installation failed. Check .duoreader/dev.log for details." as critical'
    exit 1
  }
fi

nohup "$NPM_BIN" run dev -- --host 127.0.0.1 >"$LOG_FILE" 2>&1 &

for _ in {1..30}; do
  if lsof -iTCP:"${PORT}" -sTCP:LISTEN >/dev/null 2>&1; then
    open "$URL"
    exit 0
  fi
  sleep 1
done

osascript -e 'display alert "DuoReader" message "DuoReader did not finish starting in time. Check .duoreader/dev.log for details." as critical'
exit 1
