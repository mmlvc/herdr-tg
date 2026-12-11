#!/usr/bin/env bash
set -euo pipefail

export PATH="$HOME/.local/bin:$PATH"
if [ -d "$HOME/.nvm/versions/node" ]; then
  LATEST_NODE_BIN="$(ls -1d "$HOME"/.nvm/versions/node/v*/bin 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "$LATEST_NODE_BIN" ]; then
    export PATH="${LATEST_NODE_BIN}:$PATH"
  fi
fi

if [ -f "$HOME/.pi/agent/providers.env" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$HOME/.pi/agent/providers.env"
  set +a
fi

if [ -f "$HOME/.herdr-tg/.env" ]; then
  set -a
  # shellcheck disable=SC1091
  source "$HOME/.herdr-tg/.env"
  set +a
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec node "${SCRIPT_DIR}/../dist/index.js" "$@"
