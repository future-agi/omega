# Sourced by role-a.sh / role-b.sh. Value-free: nothing secret is printed or put on a command line.
set -u
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
OUT="$(pwd -P)/.omega/ki102-pair"; mkdir -p "$OUT"
ROLE=$1; PEER=$2
LOG="$OUT/proof-$ROLE.txt"; : > "$LOG"
JOBLOG="/home/omega/exec/jobs/${OMEGA_EXEC_JOB:-none}/output.log"
say() { echo "$(date -u +%H:%M:%SZ) [$ROLE] $*" | tee -a "$LOG" >> "$JOBLOG" 2>/dev/null; }
TOKFILE="$HOME/.omega-mnode-token"
for i in $(seq 1 300); do [ -r "$TOKFILE" ] && break; sleep 3; done
[ -r "$TOKFILE" ] || { say "FAIL no pair token file after 15 min"; exit 2; }
# Two separate secrets, never one: the pair file is only the seed. The Postgres password and the node bearer token are
# derived from it under different labels (SHA-256 of "<label> <seed>", same on both hosts), kept in 0600 files under a 0700
# directory outside the pulled output, and never put in an argv, a DSN or a log.
PRIV="$HOME/.ki102-private"; mkdir -p "$PRIV"; chmod 700 "$PRIV"
derive() { printf '%s %s' "$1" "$(cat "$TOKFILE")" | sha256sum | cut -d' ' -f1; }
( umask 077; derive postgres-password > "$PRIV/pw"; derive node-bearer-token > "$PRIV/node-token"; printf '*:*:*:postgres:%s\n' "$(cat "$PRIV/pw")" > "$PRIV/pgpass" )
export NODE_TOKEN_FILE="$PRIV/node-token"
PORT=7419
tcp() { timeout "${3:-4}" bash -c "exec 3<>/dev/tcp/$1/$2" 2>/dev/null; }
# fi-security 13p43 condition 2, first: egress anywhere else and to the peer on another port is denied.
egress_denied() {
  local n=0
  for target in "1.1.1.1 443" "8.8.8.8 53" "$PEER 22" "$PEER 7420" "$PEER 8080"; do
    set -- $target
    if tcp "$1" "$2" 4; then say "EGRESS-CHECK $1:$2 REACHABLE (FAIL)"; n=$((n+1)); else say "EGRESS-CHECK $1:$2 denied"; fi
  done
  [ "$n" = 0 ] && say "EGRESS-DENIED-OK role=$ROLE (5 targets: 2 outside, 3 peer ports; metadata noted separately)" || say "EGRESS-DENIED-FAIL count=$n"
  return $n
}
egress_outside() { local n=0; for target in "1.1.1.1 443" "8.8.8.8 53"; do set -- $target; if tcp "$1" "$2" 4; then say "EGRESS-CHECK $1:$2 REACHABLE (FAIL)"; n=$((n+1)); else say "EGRESS-CHECK $1:$2 denied"; fi; done; if tcp 169.254.169.254 80 4; then say "EGRESS-NOTE 169.254.169.254:80 reachable: the GCE metadata server is link-local and outside VPC firewall rules (true of every rig VM; not counted)"; else say "EGRESS-CHECK 169.254.169.254:80 denied"; fi; return $n; }
egress_denied_outside() { egress_outside; local n=$?; [ $n = 0 ] && say "EGRESS-DENIED-OK outside targets (3)" || say "EGRESS-DENIED-FAIL outside count=$n"; return $n; }
egress_peer_ports() { local n=0; for p in 22 7420 8080; do if tcp "$1" $p 4; then say "EGRESS-CHECK peer:$p REACHABLE (FAIL)"; n=$((n+1)); else say "EGRESS-CHECK peer:$p denied"; fi; done; [ $n = 0 ] && say "EGRESS-DENIED-OK peer other ports (3)" || say "EGRESS-DENIED-FAIL peer count=$n"; return $n; }
psqlbox_up() {
  docker rm -f psqlbox >/dev/null 2>&1
  say "docker images: $(docker images --format '{{.Repository}}:{{.Tag}}' 2>&1 | tr '\n' ' ' | cut -c1-160)"
  local err
  docker network create kinet >/dev/null 2>&1
  err=$(docker run -d --name psqlbox --network kinet -v "$PRIV:/pgpriv:ro" -e PGPASSFILE=/pgpriv/pgpass --entrypoint sleep postgres:16 infinity 2>&1) || { say "FAIL psqlbox did not start: $(echo "$err" | tr '\n' ' ' | cut -c1-300)"; return 1; }
}
# psql in the host-network container; password only through the environment, by name.
MYIP=$(hostname -I | awk '{print $1}')
pq() { docker exec -i psqlbox psql --no-psqlrc -h "$1" -p "$PORT" -U postgres -d omega -Atq -c "$2"; }

# Secret hygiene, recorded as PASS/FAIL counts only (never a value). The password and bearer token live in 0600 files in a 0700
# directory; the password is in no process argv or environment and no container's configured environment; the token is in no argv
# and only in the one node process that needs it (OMEGA_NODE_TOKEN); neither is in any log or output file.
SECFAIL=0
sec_ok() { if [ "$1" = 0 ]; then say "SECRET-CHECK PASS $2"; else say "SECRET-CHECK FAIL $2"; SECFAIL=$((SECFAIL+1)); fi; }
secrets_check() {
  local m
  m=$(stat -c %a "$PRIV"); [ "$m" = 700 ]; sec_ok $? "private directory mode is 0700"
  for f in pw node-token pgpass; do m=$(stat -c %a "$PRIV/$f"); [ "$m" = 600 ]; sec_ok $? "$f file mode is 0600"; done
  local n
  n=$(grep -laF -f "$PRIV/pw" /proc/[0-9]*/environ /proc/[0-9]*/cmdline 2>/dev/null | wc -l); [ "$n" = 0 ]; sec_ok $? "the Postgres password is in no process environment or argv on this host (hits=$n)"
  n=$(grep -laF -f "$PRIV/node-token" /proc/[0-9]*/cmdline 2>/dev/null | wc -l); [ "$n" = 0 ]; sec_ok $? "the bearer token is in no process argv (hits=$n)"
  n=$(grep -laF -f "$PRIV/node-token" /proc/[0-9]*/environ 2>/dev/null | wc -l); [ "$n" -le 1 ]; sec_ok $? "the bearer token is in the environment of at most the one node process (hits=$n)"
  local cenv; cenv=$(docker inspect --format '{{json .Config.Env}} {{json .Config.Cmd}} {{json .Args}}' $(docker ps -q) 2>/dev/null)
  n=$(printf '%s' "$cenv" | grep -cF -f "$PRIV/pw"); [ "$n" = 0 ]; sec_ok $? "the password is in no container's configured environment or command (docker inspect)"
  n=$(printf '%s' "$cenv" | grep -cF -f "$PRIV/node-token"); [ "$n" = 0 ]; sec_ok $? "the bearer token is in no container's configured environment or command"
}
secrets_logscan() {
  local n
  n=$(grep -rlaF -f "$PRIV/pw" "$OUT" "$HOME/ki102" "$JOBLOG" 2>/dev/null | wc -l); [ "$n" = 0 ]; sec_ok $? "the password is in no log or output file (files=$n)"
  n=$(grep -rlaF -f "$PRIV/node-token" "$OUT" "$HOME/ki102" "$JOBLOG" 2>/dev/null | wc -l); [ "$n" = 0 ]; sec_ok $? "the bearer token is in no log or output file (files=$n)"
  say "SECRET-CHECK SUMMARY failures=$SECFAIL"
}
