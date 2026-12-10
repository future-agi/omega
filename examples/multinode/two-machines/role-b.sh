#!/usr/bin/env bash
# Host B: egress check, wait for A's Postgres on tcp:7419, run node-b on tcp:7419, then obey the control rows A writes.
. "$(dirname "$0")/common.sh"
AIP=$PEER
say "ROLE B start (peer is A)"
egress_denied; EG=$?
for i in $(seq 1 120); do tcp "$AIP" "$PORT" 3 && break; sleep 3; done
tcp "$AIP" "$PORT" 3 && say "PEER-7419 reachable (postgres on A)" || { say "FAIL peer 7419 not reachable"; exit 3; }
psqlbox_up || exit 4
ready=0; for i in $(seq 1 60); do [ "$(pq "$AIP" "select 1" 2>/dev/null)" = 1 ] && { ready=1; break; }; sleep 2; done
[ "$ready" = 1 ] && say "B reaches A's postgres over the network: select 1 ok" || { say "FAIL B cannot query A's postgres"; exit 5; }
for i in $(seq 1 60); do pq "$AIP" "insert into ki102_ctl values ('bip','$MYIP') on conflict (k) do update set v=excluded.v" >/dev/null 2>&1 && break; sleep 2; done
# NOTE: node-b listens on 0.0.0.0 over plain HTTP with a bearer token. Off this lab, put a TLS-terminating proxy in front of it
# (the token and every body cross the network in the clear otherwise).
start_node() {
  OMEGA_NODE_ID=node-b OMEGA_PORT=$PORT OMEGA_BIND_HOST=0.0.0.0 OMEGA_NODE_TOKEN="$(cat "$NODE_TOKEN_FILE")" \
  OMEGA_LEASE_PG="postgres://postgres@$AIP:$PORT/omega" OMEGA_LEASE_PG_PSQL_DOCKER=psqlbox \
  OMEGA_LEASE_TTL_MS=8000 OMEGA_LEASE_RENEW_MS=2000 OMEGA_STATE_DIR="$OUT/state-b" \
  node "$HERE/bundle/node.mjs" > "$OUT/node-b.$1.log" 2>&1 &
  NODE_PID=$!
}
start_node 1
for i in $(seq 1 40); do grep -q OMEGA_NODE_READY "$OUT/node-b.1.log" 2>/dev/null && break; sleep 1; done
grep -q OMEGA_NODE_READY "$OUT/node-b.1.log" && say "node-b READY on 0.0.0.0:$PORT" || { say "FAIL node-b not ready"; tail -3 "$OUT/node-b.1.log" | cut -c1-200 | tee -a "$LOG"; exit 6; }
for i in $(seq 1 60); do pq "$AIP" "insert into ki102_ctl values ('b','up1') on conflict (k) do update set v=excluded.v" >/dev/null 2>&1 && break; sleep 2; done
secrets_check
n=1; last=""
for i in $(seq 1 600); do
  cmd=$(pq "$AIP" "select v from ki102_ctl where k='cmd'" 2>/dev/null)
  if [ "$cmd" != "$last" ] && [ -n "$cmd" ]; then
    last=$cmd
    case "$cmd" in
      kill9) kill -9 $NODE_PID 2>/dev/null; wait $NODE_PID 2>/dev/null; say "node-b killed with SIGKILL (exit $?)"; pq "$AIP" "update ki102_ctl set v='down' where k='b'" >/dev/null ;;
      restart) n=$((n+1)); start_node $n; for j in $(seq 1 40); do grep -q OMEGA_NODE_READY "$OUT/node-b.$n.log" 2>/dev/null && break; sleep 1; done; say "node-b restarted (start $n)"; pq "$AIP" "update ki102_ctl set v='up$n' where k='b'" >/dev/null ;;
      done) say "control: done"; kill -TERM $NODE_PID 2>/dev/null; wait $NODE_PID 2>/dev/null; say "node-b stopped with SIGTERM exit $?"; break ;;
    esac
  fi
  sleep 1
done
secrets_logscan
say "ROLE B end egress_denied_failures=$EG secret_failures=$SECFAIL"
exit $((EG + SECFAIL))
