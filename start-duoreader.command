#!/bin/zsh

set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
PORT=5173
URL="http://localhost:${PORT}/library"
RUNTIME_DIR="${APP_DIR}/.duoreader"
LOG_FILE="${RUNTIME_DIR}/dev.log"

pause_on_error() {
  echo
  read '?Press Enter to close this window...'
}

close_terminal_window() {
  if [ "${TERM_PROGRAM:-}" != "Apple_Terminal" ]; then
    exit 0
  fi

  osascript <<'APPLESCRIPT' >/dev/null 2>&1 || true
tell application "Terminal"
  if (count of windows) > 0 then
    close front window
  end if
end tell
APPLESCRIPT
  exit 0
}

if ! command -v npm >/dev/null 2>&1; then
  echo "npm is not installed or not available in PATH."
  pause_on_error
  exit 1
fi

mkdir -p "$RUNTIME_DIR"
cd "$APP_DIR"

if lsof -iTCP:"${PORT}" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "DuoReader is already running on ${URL}."
  open "$URL"
  close_terminal_window
fi

if [ ! -d "${APP_DIR}/node_modules" ]; then
  echo "Installing dependencies for the first launch..."
  npm install || {
    echo "Dependency installation failed."
    pause_on_error
    exit 1
  }
fi

echo "Starting DuoReader..."
nohup npm run dev -- --host 127.0.0.1 >"$LOG_FILE" 2>&1 &

for _ in {1..30}; do
  if lsof -iTCP:"${PORT}" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "DuoReader is ready."
    open "$URL"
    close_terminal_window
  fi
  sleep 1
done

echo "DuoReader did not finish starting in time."
echo "Recent log output:"
tail -n 40 "$LOG_FILE" || true
pause_on_error
exit 1
