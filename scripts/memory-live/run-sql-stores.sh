#!/usr/bin/env bash
# Run the SQL-family memory stores' live tests against real servers in Docker, then remove the
# servers. For each store it runs three things:
#   1. the store's own live suite (packages/memory/src/backends/memory-<store>.docker.test.ts),
#      which runs the shared conformance kit (runMemoryStoreConformance) against a server;
#   2. the docs page's examples against the same server (examples/docs/integrations/memory/m06/
#      <store>.docker.test.ts), which must print exactly the page's output block;
#   3. the page as a reader follows it: the page's own "Set up" command (docs/public-docs/
#      integrations/memory/<store>.md) and its run command, word for word, with the example's
#      default connection. The output must equal the page's output block. When the run command
#      sets a password, the same command without it must fail (for Supabase, whose default URL
#      holds the password, that URL without it), so the check proves the server asked for one.
# A test that skips because the server is missing FAILS here: each suite must pass the number of
# tests it runs against a live server (pgvector 1, Supabase 1, MySQL 9 on 9.x or 10 on 8.4,
# Cassandra 2 and then 1 more with PasswordAuthenticator on), and each docs test runs with
# OMEGA_DOCS_REQUIRE_LIVE=1 and must pass all its tests (pgvector 3, the others 2) with none skipped.
#
#   scripts/memory-live/run-sql-stores.sh                    # pgvector supabase mysql cassandra
#   scripts/memory-live/run-sql-stores.sh pgvector mysql     # a subset
#
# Run from the repository root after `pnpm install && pnpm build`. Needs Docker. No mysql or cqlsh
# is needed on the host. Steps 1 and 2 run psql inside the server's container through `docker exec`.
# Step 3 uses the host's psql, or, when the host has none, a psql in a container on the Docker
# host's network (OMEGA_LIVE_PSQL_IMAGE), where 127.0.0.1:<port> is the published port, as it is
# for a psql on the host.
#
# Step 3 runs the page's `docker run` command with two changes: the container gets this run's name,
# and a memory limit (-m, plus a heap size for Cassandra) so it fits a shared Docker VM. The page's
# host port must be free (pgvector 5432, Supabase 54322, MySQL 3306, Cassandra 9042). Supabase's
# page has no `docker run` command (a reader uses `supabase start` or a hosted project), so the
# runner starts Supabase's Postgres image the way `supabase start` does: port 54322, password postgres.
#
# Environment (all optional):
#   OMEGA_LIVE_CONTAINER_PREFIX  container name prefix (default omega-memory-live)
#   OMEGA_LIVE_MYSQL_IMAGE       default mysql:9 (mysql:8.4 also works) for steps 1 and 2; step 3
#                                runs the image the page names
#   OMEGA_LIVE_PSQL_IMAGE        default postgres:16-alpine, for step 3 when the host has no psql
#   OMEGA_LIVE_KEEP=1            leave the containers running after the run
# Host ports used by steps 1 and 2: 53306 (MySQL) and 59042 (Cassandra), the live suites' defaults.
set -euo pipefail

PREFIX="${OMEGA_LIVE_CONTAINER_PREFIX:-omega-memory-live}"
MYSQL_IMAGE="${OMEGA_LIVE_MYSQL_IMAGE:-mysql:9}"
PSQL_IMAGE="${OMEGA_LIVE_PSQL_IMAGE:-postgres:16-alpine}"
STORES=("$@")
if [ "${#STORES[@]}" -eq 0 ]; then STORES=(pgvector supabase mysql cassandra); fi
STARTED=(); VOLUMES=() # VOLUMES: the anonymous volumes of the containers start() ran
DOCS_TEST="node --import tsx --import ./examples/docs/_shared/preload.ts --test"
DOCS_DIR="examples/docs/integrations/memory/m06"
PAGES_DIR="docs/public-docs/integrations/memory"
SCRATCH="$(mktemp -d)"

cleanup() {
  rm -rf "$SCRATCH"
  if [ "${OMEGA_LIVE_KEEP:-0}" = "1" ]; then return; fi
  for name in "${STARTED[@]+"${STARTED[@]}"}"; do docker rm -f -v "$name" > /dev/null 2>&1 || true; done; remove_volumes
}
trap cleanup EXIT

start() { # start <name> <docker run args...>
  local name="$1"; shift
  docker rm -f "$name" > /dev/null 2>&1 || true
  docker run -d --name "$name" "$@" > /dev/null
  STARTED+=("$name"); VOLUMES+=($(docker inspect -f '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}' "$name"))
}

wait_for() { # wait_for <label> <seconds> <command...>
  local label="$1" seconds="$2"; shift 2
  local deadline=$((SECONDS + seconds))
  until "$@" > /dev/null 2>&1; do
    if [ "$SECONDS" -ge "$deadline" ]; then echo "FAIL: $label did not answer within ${seconds}s" >&2; return 1; fi
    sleep 2
  done
  echo "ready: $label"
}

vitest_live() { # vitest_live <test file> <tests that must pass>
  # Each live suite also holds a "server absent" block that always reports as skipped, so the skip
  # count says nothing. What proves the server answered is how many tests PASSED.
  local file="$1" expected="$2" log status passed
  log="$(mktemp)"
  set +e
  pnpm --filter @omega/memory exec vitest run "$file" 2>&1 | tee "$log"
  status="${PIPESTATUS[0]}"
  set -e
  passed="$(sed -n 's/^ *Tests  *\([0-9][0-9]*\) passed.*/\1/p' "$log" | tail -1)"
  rm -f "$log"
  if [ "$status" -ne 0 ]; then echo "FAIL: $file" >&2; return 1; fi
  if [ "${passed:-0}" -lt "$expected" ]; then
    echo "FAIL: $file passed ${passed:-0} test(s), expected $expected; did the server answer?" >&2
    return 1
  fi
}

docs_live() { # docs_live <test file> <tests that must pass>
  # node:test prints "# pass N" and "# skipped N". With OMEGA_DOCS_REQUIRE_LIVE=1 a missing server
  # fails a live test rather than skipping it; the counts are checked as well.
  local file="$1" expected="$2" log status passed skipped
  log="$(mktemp)"
  set +e
  OMEGA_DOCS_REQUIRE_LIVE=1 $DOCS_TEST "$file" 2>&1 | tee "$log"
  status="${PIPESTATUS[0]}"
  set -e
  passed="$(sed -n 's/^# pass \([0-9][0-9]*\)$/\1/p' "$log" | tail -1)"
  skipped="$(sed -n 's/^# skipped \([0-9][0-9]*\)$/\1/p' "$log" | tail -1)"
  rm -f "$log"
  if [ "$status" -ne 0 ]; then echo "FAIL: $file" >&2; return 1; fi
  if [ -z "$passed" ] || [ -z "$skipped" ]; then echo "FAIL: $file: no \"# pass\" and \"# skipped\" summary" >&2; return 1; fi
  if [ "$passed" -lt "$expected" ] || [ "$skipped" -ne 0 ]; then
    echo "FAIL: $file passed $passed and skipped $skipped test(s); expected $expected passed, 0 skipped" >&2
    return 1
  fi
}

page_commands() { # page_commands <page>: each "Not run by CI" fence of the page as one line
  awk '
    /^```text title="Not run by CI"/ { grab = 1; line = ""; next }
    grab && /^```/ { print line; grab = 0; next }
    grab { sub(/\\$/, ""); line = line $0 }
  ' "$1"
}

port_free() { # port_free <port>: fail when something on this host already listens on it
  if (exec 3<> "/dev/tcp/127.0.0.1/$1") 2> /dev/null; then
    echo "FAIL: host port $1 is in use; the page's command needs it free" >&2
    return 1
  fi
}

host_port_open() { (exec 3<> "/dev/tcp/127.0.0.1/$1") 2> /dev/null; }

psql_on_path() { # psql_on_path: a PATH with a psql on it, the host's or a container's
  if command -v psql > /dev/null 2>&1; then echo "$PATH"; return; fi
  mkdir -p "$SCRATCH/bin"
  cat > "$SCRATCH/bin/psql" << SHIM
#!/usr/bin/env bash
# The store hands psql the URL's password as PGPASSWORD; -e forwards it into the container.
exec docker run --rm -i --network host -e PGPASSWORD $PSQL_IMAGE psql "\$@"
SHIM
  chmod +x "$SCRATCH/bin/psql"
  echo "$SCRATCH/bin:$PATH"
}

page_server() { # page_server <store> <password> <limit flags...>: run the page's `docker run` command
  local store="$1" password="$2"; shift 2
  local page="$PAGES_DIR/$store.md" name="$PREFIX-$store-page" setup word previous="" port=""
  local argv=() command=()
  setup="$(page_commands "$page" | grep '^docker run -d ' | head -1)"
  if [ -z "$setup" ]; then echo "FAIL: $page has no \`docker run -d\` command" >&2; return 1; fi
  echo "page setup: $setup"
  read -r -a argv <<< "${setup//<password>/$password}"
  command=(docker run -d "$@")
  for word in "${argv[@]:3}"; do
    if [ "$previous" = "--name" ]; then word="$name"; fi
    if [ "$previous" = "-p" ]; then port="${word%:*}"; port="${port##*:}"; fi
    command+=("$word")
    previous="$word"
  done
  if [ -z "$port" ]; then echo "FAIL: the command on $page publishes no port" >&2; return 1; fi
  port_free "$port"
  docker rm -f "$name" > /dev/null 2>&1 || true
  "${command[@]}" > /dev/null
  STARTED+=("$name")
  PAGE_PORT="$port"
}

page_run() { # page_run <store> [PATH]: run the page's command, compare with the page's output block
  local store="$1" path="${2:-$PATH}" page="$PAGES_DIR/$store.md" run word output
  local words=() bare=()
  # Run as a reader would, with none of this shell's connection settings leaking in.
  local clean=(env -u DATABASE_URL -u SUPABASE_DATABASE_URL -u MYSQL_PASSWORD -u PGPASSWORD -u PGHOST
    -u PGPORT -u PGUSER -u PGDATABASE "PGPASSFILE=/dev/null" "PATH=$path")
  run="$(page_commands "$page" | grep -E '(^| )node --import ' | head -1)"
  if [ -z "$run" ]; then echo "FAIL: $page has no run command" >&2; return 1; fi
  wait_for "host port $PAGE_PORT" 60 host_port_open "$PAGE_PORT"
  echo "page run: $run"
  read -r -a words <<< "${run//<password>/$PAGE_PASSWORD}"
  for word in "${words[@]}"; do
    if [ "${#bare[@]}" -eq 0 ] && [[ "$word" =~ ^[A-Z_][A-Z0-9_]*= ]]; then continue; fi
    bare+=("$word")
  done
  if [ "${#bare[@]}" -eq 0 ] || [ "${bare[0]}" != "node" ]; then echo "FAIL: the run command on $page does not start node" >&2; return 1; fi
  if ! output="$("${clean[@]}" "${words[@]}")"; then
    echo "FAIL: the page's run command failed against the server its setup command started" >&2
    return 1
  fi
  if ! diff <(printf '%s\n' "$output") "$DOCS_DIR/$store.output.txt"; then
    echo "FAIL: the page's command printed something other than $DOCS_DIR/$store.output.txt" >&2
    return 1
  fi
  echo "page output matches $DOCS_DIR/$store.output.txt"
  if [ "${#bare[@]}" -lt "${#words[@]}" ]; then
    if "${clean[@]}" "${bare[@]}" > /dev/null 2>&1; then
      echo "FAIL: without the page's settings the example still connected, so the check proves nothing" >&2
      return 1
    fi
    echo "page check: without the page's settings the server refused the example, as it should"
  fi
}

run_pgvector() {
  local name="$PREFIX-pgvector"
  start "$name" -m 512m -e POSTGRES_PASSWORD=omega -e POSTGRES_DB=omega_memory pgvector/pgvector:pg16
  wait_for pgvector 90 docker exec "$name" psql -h 127.0.0.1 -U postgres -d omega_memory -c "SELECT 1"
  echo "server: $(docker exec "$name" psql -h 127.0.0.1 -U postgres -d omega_memory -tAc "SELECT 'PostgreSQL ' || current_setting('server_version') || ', pgvector ' || default_version FROM pg_available_extensions WHERE name = 'vector'")"
  OMEGA_TEST_PGVECTOR_PSQL="docker exec -i $name psql -h 127.0.0.1 -U postgres -d omega_memory" \
    vitest_live src/backends/memory-pgvector.docker.test.ts 1
  OMEGA_DOCS_REQUIRE_LIVE=1 OMEGA_DOCS_PGVECTOR_PSQL="docker exec -i $name psql" \
    OMEGA_DOCS_PGVECTOR_URL="postgresql://postgres:omega@127.0.0.1:5432/omega_memory" \
    docs_live "$DOCS_DIR/pgvector.docker.test.ts" 3
  docker rm -f "$name" > /dev/null
  PAGE_PASSWORD="omega-page-$RANDOM"
  page_server pgvector "$PAGE_PASSWORD" -m 512m
  wait_for "pgvector (page setup)" 90 docker exec "$name-page" psql -h 127.0.0.1 -U postgres -c "SELECT 1"
  page_run pgvector "$(psql_on_path)"
}

run_supabase() {
  local name="$PREFIX-supabase"
  start "$name" -m 768m -e POSTGRES_PASSWORD=omega supabase/postgres:17.6.1.160
  wait_for supabase 180 docker exec "$name" psql "postgresql://postgres:omega@127.0.0.1:5432/postgres" -c "SELECT 1"
  echo "server: $(docker exec "$name" psql "postgresql://postgres:omega@127.0.0.1:5432/postgres" -tAc "SELECT 'PostgreSQL ' || current_setting('server_version') || ', pgvector ' || default_version FROM pg_available_extensions WHERE name = 'vector'")"
  OMEGA_TEST_SUPABASE_EXEC="docker exec -i $name psql" \
    vitest_live src/backends/memory-supabase-pgvector.docker.test.ts 1
  OMEGA_DOCS_REQUIRE_LIVE=1 OMEGA_DOCS_SUPABASE_PSQL="docker exec -i $name psql" \
    OMEGA_DOCS_SUPABASE_URL="postgresql://postgres:omega@127.0.0.1:5432/postgres" \
    docs_live "$DOCS_DIR/supabase.docker.test.ts" 2
  docker rm -f "$name" > /dev/null
  # The page's run command with no URL opens `supabase start`'s database: port 54322, password postgres.
  port_free 54322
  start "$name-page" -m 768m -e POSTGRES_PASSWORD=postgres -p 127.0.0.1:54322:5432 supabase/postgres:17.6.1.160
  PAGE_PORT=54322 PAGE_PASSWORD=postgres
  wait_for "supabase (page setup)" 180 docker exec "$name-page" psql "postgresql://postgres:postgres@127.0.0.1:5432/postgres" -c "SELECT 1"
  local path
  path="$(psql_on_path)"
  page_run supabase "$path"
  # The default URL carries the password. The same URL without it must be refused, or the run above
  # proves nothing about the password.
  if env -u PGPASSWORD PATH="$path" PGPASSFILE=/dev/null psql "postgresql://postgres@127.0.0.1:54322/postgres" \
    -X -tAc "SELECT 1" > /dev/null 2>&1; then
    echo "FAIL: supabase/postgres let postgres in without a password" >&2
    return 1
  fi
  echo "page check: without the password the server refused postgres, as it should"
}

run_mysql() {
  local name="$PREFIX-mysql" flags=() native="" expected=9
  # MySQL 9 removed mysql_native_password, so the suite's fallback test skips there by design (9 of
  # 10 pass). MySQL 8.4 ships the plugin off: turn it on and add a user that needs it (10 of 10).
  case "$MYSQL_IMAGE" in
    mysql:8*)
      flags=(--mysql-native-password=ON)
      native="CREATE USER IF NOT EXISTS 'omega_native'@'%' IDENTIFIED WITH mysql_native_password BY 'omega-conformance'; GRANT ALL ON *.* TO 'omega_native'@'%';"
      expected=10
      ;;
  esac
  start "$name" -m 1g -p 127.0.0.1:53306:3306 -e MYSQL_ROOT_PASSWORD=omega-conformance -e MYSQL_DATABASE=omega_memory \
    "$MYSQL_IMAGE" "${flags[@]+"${flags[@]}"}"
  wait_for mysql 180 docker exec "$name" mysql -h 127.0.0.1 -uroot -pomega-conformance -e "SELECT 1"
  docker exec "$name" mysql -h 127.0.0.1 -uroot -pomega-conformance -e \
    "CREATE USER IF NOT EXISTS 'omega'@'%' IDENTIFIED WITH caching_sha2_password BY 'omega-conformance'; GRANT ALL ON *.* TO 'omega'@'%'; $native" 2> /dev/null
  echo "server: MySQL $(docker exec "$name" mysql -h 127.0.0.1 -uroot -pomega-conformance -N -e "SELECT VERSION()" 2> /dev/null)"
  vitest_live src/backends/memory-mysql.docker.test.ts "$expected"
  docs_live "$DOCS_DIR/mysql.docker.test.ts" 2
  docker rm -f "$name" > /dev/null
  PAGE_PASSWORD="omega-page-$RANDOM"
  page_server mysql "$PAGE_PASSWORD" -m 1g
  wait_for "mysql (page setup)" 180 docker exec "$name-page" mysql -h 127.0.0.1 -uroot "-p$PAGE_PASSWORD" -e "SELECT 1"
  page_run mysql
}

run_cassandra() {
  local name="$PREFIX-cassandra"
  start "$name" -m 1536m -e MAX_HEAP_SIZE=768M -e HEAP_NEWSIZE=128M -p 127.0.0.1:59042:9042 cassandra:5
  wait_for cassandra 300 docker exec "$name" cqlsh -e "SELECT release_version FROM system.local"
  echo "server: Cassandra $(docker exec "$name" cqlsh -e "SELECT release_version FROM system.local" | sed -n 's/^ *\([0-9][0-9.]*\) *$/\1/p')"
  vitest_live src/backends/memory-cassandra.docker.test.ts 2
  docs_live "$DOCS_DIR/cassandra.docker.test.ts" 2
  # Then the same node with PasswordAuthenticator on, logged in as the image's default superuser.
  docker exec "$name" sed -i 's/^authenticator:.*/authenticator: PasswordAuthenticator/' /etc/cassandra/cassandra.yaml
  docker restart "$name" > /dev/null
  wait_for "cassandra with PasswordAuthenticator" 300 \
    docker exec "$name" cqlsh -u cassandra -p cassandra -e "SELECT release_version FROM system.local"
  OMEGA_TEST_CASSANDRA_USERNAME=cassandra OMEGA_TEST_CASSANDRA_PASSWORD=cassandra \
    vitest_live src/backends/memory-cassandra.docker.test.ts 1
  docker rm -f "$name" > /dev/null
  PAGE_PASSWORD=""
  page_server cassandra "" -m 1536m -e MAX_HEAP_SIZE=768M -e HEAP_NEWSIZE=128M
  wait_for "cassandra (page setup)" 300 docker exec "$name-page" cqlsh -e "SELECT release_version FROM system.local"
  page_run cassandra
}

remove_volumes() { # `docker rm -f` keeps a container's anonymous volumes (Postgres, MySQL and Cassandra declare one)
  for volume in "${VOLUMES[@]+"${VOLUMES[@]}"}"; do docker volume rm "$volume" > /dev/null 2>&1 || true; done
  VOLUMES=()
}

for store in "${STORES[@]}"; do
  case "$store" in
    pgvector | supabase | mysql | cassandra)
      echo "== $store"
      "run_$store"
      # One server at a time: remove this one before the next starts (the trap covers a failure).
      if [ "${OMEGA_LIVE_KEEP:-0}" != "1" ]; then docker rm -f -v "$PREFIX-$store" "$PREFIX-$store-page" > /dev/null 2>&1 || true; remove_volumes; fi
      ;;
    *) echo "unknown store: $store (pgvector, supabase, mysql or cassandra)" >&2; exit 2 ;;
  esac
done
echo "OK: ${STORES[*]}"
