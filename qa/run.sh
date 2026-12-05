#!/usr/bin/env bash
# Fresh-database QA run: boots the server on an empty data dir, runs the API sweep, stops the server.
# Usage: qa/run.sh [sections...]   (needs Node 26 on PATH)
set -u
cd "$(dirname "$0")/.."
PORT="${PORT:-8331}"
fuser -k "$PORT"/tcp >/dev/null 2>&1 || true
rm -rf data
PORT="$PORT" CERTAINTY_LLM=off node src/server/index.ts > "${QA_LOG:-/tmp/certainty-qa-server.log}" 2>&1 &
PID=$!
for i in $(seq 1 40); do curl -sf "localhost:$PORT/healthz" >/dev/null && break; sleep 0.5; done
if [ "${1:-}" = "--ui" ]; then
  BASE="http://localhost:$PORT" /opt/node22/bin/node qa/ui-walk.mjs
else
  BASE="http://localhost:$PORT" node qa/api-sweep.mjs "$@"
fi
CODE=$?
kill "$PID" 2>/dev/null; wait "$PID" 2>/dev/null
exit $CODE
