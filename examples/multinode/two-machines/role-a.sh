#!/usr/bin/env bash
# Host A: egress check, Postgres (lease store) on tcp:7419, node-a (loopback) + router, then drive the proof with client.mjs.
. "$(dirname "$0")/common.sh"
say "ROLE A start (peer is B)"
PEER=none; egress_denied_outside; EG=$?
docker rm -f pg >/dev/null 2>&1
docker network create kinet >/dev/null 2>&1
err=$(docker run -d --name pg --network kinet -p $PORT:5432 -v "$PRIV:/pgpriv:ro" -e POSTGRES_PASSWORD_FILE=/pgpriv/pw -e POSTGRES_DB=omega postgres:16 2>&1) || { say "FAIL postgres did not start: $(echo "$err" | tail -2 | tr '\n' ' ' | cut -c1-240)"; exit 3; }
for i in $(seq 1 60); do docker exec pg pg_isready -U postgres -d omega >/dev/null 2>&1 && break; sleep 2; done
sleep 5
psqlbox_up || exit 4
pq "$MYIP" "create table if not exists ki102_ctl (k text primary key, v text); delete from ki102_ctl" >/dev/null 2>&1 && say "postgres up on tcp:$PORT, control table made" || { say "FAIL postgres not usable"; exit 5; }
OMEGA_NODE_ID=node-a OMEGA_PORT=8081 OMEGA_NODE_TOKEN="$(cat "$NODE_TOKEN_FILE")" OMEGA_LEASE_PG="postgres://postgres@$MYIP:$PORT/omega" OMEGA_LEASE_PG_PSQL_DOCKER=psqlbox \
  OMEGA_LEASE_TTL_MS=8000 OMEGA_LEASE_RENEW_MS=2000 OMEGA_STATE_DIR="$OUT/state-a" node "$HERE/bundle/node.mjs" > "$OUT/node-a.log" 2>&1 &
APID=$!
for i in $(seq 1 40); do grep -q OMEGA_NODE_READY "$OUT/node-a.log" 2>/dev/null && break; sleep 1; done
grep -q OMEGA_NODE_READY "$OUT/node-a.log" && say "node-a READY on 127.0.0.1:8081" || { say "FAIL node-a not ready"; exit 6; }
# B reports its own internal address into the control table (reached over the network on tcp:7419).
BIP=""
for i in $(seq 1 200); do BIP=$(pq "$MYIP" "select v from ki102_ctl where k='bip'" 2>/dev/null); [ -n "$BIP" ] && break; sleep 3; done
[ -n "$BIP" ] && say "peer B reported in over the network (its address is not recorded here)" || { say "FAIL peer B never reported in"; exit 7; }
echo "$BIP" > "$OUT/b-ip.private"
egress_peer_ports "$BIP"; EG2=$?
EG=$((EG+EG2))
OMEGA_ROUTER_NODES="node-a=http://127.0.0.1:8081,node-b=http://$BIP:$PORT" OMEGA_ROUTER_PORT=8080 node "$HERE/bundle/router.mjs" > "$OUT/router.log" 2>&1 &
RPID=$!
sleep 2
secrets_check
export PEER_B_URL="http://$BIP:$PORT" NODE_A_URL="http://127.0.0.1:8081" ROUTER_URL="http://127.0.0.1:8080" PG_HOST=$MYIP PEER_IP="$BIP"
export CTL_CMD_SCRIPT="$HERE/ctl.sh"
node "$HERE/client.mjs" "$NODE_TOKEN_FILE" "$HERE" "$OUT" 2>&1 | while IFS= read -r line; do say "$line"; done
CRC=${PIPESTATUS[0]}
say "client exit $CRC"
kill -TERM $RPID 2>/dev/null; wait $RPID 2>/dev/null; say "router stopped exit $?"
kill -TERM $APID 2>/dev/null; wait $APID 2>/dev/null; say "node-a stopped with SIGTERM exit $?"
secrets_logscan
docker rm -f pg psqlbox >/dev/null 2>&1
say "ROLE A end egress_denied_failures=$EG client_exit=$CRC secret_failures=$SECFAIL"
exit $(( EG + CRC + SECFAIL ))
