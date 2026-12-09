#!/bin/zsh
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
URL="http://localhost:5173/library"
LOG_FILE="${APP_DIR}/.duoreader/dev.log"
export PATH="/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/local/sbin:/usr/bin:/bin:/usr/sbin:/sbin:${PATH:-}"

fail() {
  osascript -e "display alert \"DuoReader\" message \"$1\" as critical"
  exit 1
}

command -v node >/dev/null 2>&1 && command -v npm >/dev/null 2>&1 || fail "npm is not installed or not available in PATH."
mkdir -p "${APP_DIR}/.duoreader"
cd "$APP_DIR"

if lsof -iTCP:5173 -sTCP:LISTEN >/dev/null 2>&1; then
  open "$URL"
  exit 0
fi

[ -d "${APP_DIR}/node_modules" ] || npm install >"$LOG_FILE" 2>&1 || fail "Dependency installation failed. Check .duoreader/dev.log for details."
nohup npm run dev -- --host 127.0.0.1 >"$LOG_FILE" 2>&1 &

for _ in {1..30}; do
  if lsof -iTCP:5173 -sTCP:LISTEN >/dev/null 2>&1; then
    open "$URL"
    exit 0
  fi
  sleep 1
done

fail "DuoReader did not finish starting in time. Check .duoreader/dev.log for details."
