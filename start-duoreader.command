#!/bin/zsh
set -euo pipefail
"$(cd "$(dirname "$0")" && pwd)/start-duoreader.sh"
[ "${TERM_PROGRAM:-}" = "Apple_Terminal" ] && osascript -e 'tell application "Terminal" to if (count of windows) > 0 then close front window' >/dev/null 2>&1 || true
