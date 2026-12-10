#!/usr/bin/env bash
# usage: walk-serve.sh <omega-bin.js> <fixtures-dir> <out-dir>   Starts omega serve on each fixture, records stderr/stdout and /health.
set -u
BIN=$1; FIX=$2; OUT=$3; mkdir -p "$OUT"
port=18100
for i in 1 2 3 4 5 6 7 8 9 10 11 12 13; do
  port=$((port+1)); d="$FIX/F$i"
  OMEGA_SERVE_TOKEN=$(node -e 'console.log(require("crypto").randomBytes(32).toString("base64url"))') \
    node "$BIN" serve --project "$d" --port $port --store "$OUT/F$i.sqlite" --no-studio >"$OUT/F$i.stdout" 2>"$OUT/F$i.stderr" &
  pid=$!
  for _ in $(seq 1 60); do curl -s -o /dev/null "http://127.0.0.1:$port/health" && break; sleep 0.5; done
  sleep 3
  curl -s -w '\nHTTP %{http_code}\n' "http://127.0.0.1:$port/health" >"$OUT/F$i.health"
  kill $pid 2>/dev/null; wait $pid 2>/dev/null
done
