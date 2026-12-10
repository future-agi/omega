#!/usr/bin/env bash
# Run the vector, search, key-value, document and graph memory stores' live tests against real servers
# in Docker (and the three embedded native stores against their real packages), one server at a time,
# then remove the servers. The SQL family has its own runner, run-sql-stores.sh. For each store:
#   1. the store's own live suite (packages/memory/src/backends/memory-<store>.docker.test.ts or
#      .optdep.test.ts), which runs the shared conformance kit (runMemoryStoreConformance) against the
#      server. The kit seeds the store and a reference InMemoryMemoryStore with the same records, runs the
#      same queries with every retrieval leg on, and the suite asserts the verdict PASS: byte-identical
#      results. The runner prints "conformance PASS" for each store whose suite passed, and the list at
#      the end is the set of stores this run proved byte-identical against a real server;
#   2. the docs page's examples against the same server (examples/docs/integrations/memory/...), which
#      must print the page's output block. Where the page documents a secured server (an API key, a
#      token, a password), the runner starts one and runs that example too.
# A test that skips because the server is missing FAILS here: each suite must pass the number of tests
# it runs against a live server, and each docs test must pass with none skipped.
#
#   scripts/memory-live/run-vector-graph-stores.sh                     # every store below
#   scripts/memory-live/run-vector-graph-stores.sh qdrant milvus       # a subset
#
# Stores: qdrant chroma weaviate milvus elastic8 elastic9 opensearch2 opensearch3 redis7 redis8 valkey
#         neo4j falkordb memgraph kuzu mongodb pinecone-local faiss lancedb kuzu-local
#
# Run from the repository root after `pnpm install && pnpm build`. Needs Docker for every store but the
# last three. faiss, lancedb and kuzu-local need the optional native packages installed OUTSIDE the
# repository (see each .optdep.test.ts header): faiss-napi@0.10.3, @lancedb/lancedb@0.37.1, kuzu@0.11.3.
#
# Environment (all optional):
#   OMEGA_LIVE_CONTAINER_PREFIX  container name prefix (default omega-memory-live)
#   OMEGA_TEST_OPTDEP_MODULES    where the optional native packages are installed
#                                (default ~/backends-optdep-out/pkgs)
#   OMEGA_LIVE_KEEP=1            leave the containers running after the run
#   OMEGA_LIVE_RMI=1             remove the images this run pulled, after each store (for a small VM disk)
# Host ports (loopback only): 56333-56334 Qdrant, 58010 Chroma, 58080-58081 Weaviate, 59530/59091 Milvus,
# 59200 and 59210 Elasticsearch, 59201 and 59211 OpenSearch, 56379 Redis, 56381 Redis ACL, 56380 Valkey,
# 57484 Neo4j, 56391 FalkorDB, 57694 Memgraph, 58100 Kuzu, 57017-57018 MongoDB, 5081 Pinecone Local.
set -euo pipefail

PREFIX="${OMEGA_LIVE_CONTAINER_PREFIX:-omega-memory-live}"
OPTDEP="${OMEGA_TEST_OPTDEP_MODULES:-$HOME/backends-optdep-out/pkgs}"
STORES=("$@")
if [ "${#STORES[@]}" -eq 0 ]; then
  STORES=(qdrant chroma weaviate milvus elastic8 elastic9 opensearch2 opensearch3 redis7 redis8 valkey
    neo4j falkordb memgraph kuzu mongodb pinecone-local faiss lancedb kuzu-local)
fi
STARTED=()
PULLED=()
CONFORMED=()
DOCS_TEST="node --import tsx --import ./examples/docs/_shared/preload.ts --test"
M="examples/docs/integrations/memory"
SCRATCH="$(mktemp -d)"

remove_containers() {
  if [ "${OMEGA_LIVE_KEEP:-0}" = "1" ]; then return; fi
  for name in "${STARTED[@]+"${STARTED[@]}"}"; do docker rm -f -v "$name" > /dev/null 2>&1 || true; done
  STARTED=()
}

remove_pulled() {
  if [ "${OMEGA_LIVE_RMI:-0}" != "1" ]; then return; fi
  for image in "${PULLED[@]+"${PULLED[@]}"}"; do docker rmi "$image" > /dev/null 2>&1 || true; done
  PULLED=()
}

cleanup() {
  rm -rf "$SCRATCH"
  remove_containers
  remove_pulled
}
trap cleanup EXIT

image() { # image <ref>: pull when absent (three tries: a shared VM can drop a layer mid-pull), and remember it for OMEGA_LIVE_RMI
  local attempt
  if docker image inspect "$1" > /dev/null 2>&1; then return; fi
  for attempt in 1 2 3; do
    if docker pull -q "$1" > /dev/null; then PULLED+=("$1"); return; fi
    echo "pull of $1 failed (attempt $attempt of 3)" >&2
    sleep 10
  done
  echo "FAIL: could not pull $1" >&2
  return 1
}

start() { # start <name> <docker run args...> (the image is the last argument before any command)
  local name="$1"; shift
  docker rm -f -v "$name" > /dev/null 2>&1 || true
  docker run -d --name "$name" "$@" > /dev/null
  STARTED+=("$name")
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

http_ok() { curl -fsS -m 5 "$@" > /dev/null; }
http_status_is() { # http_status_is <status> <curl args...>
  local want="$1"; shift
  [ "$(curl -s -o /dev/null -m 5 -w '%{http_code}' "$@")" = "$want" ]
}
port_open() { (exec 3<> "/dev/tcp/127.0.0.1/$1") 2> /dev/null; }

vitest_live() { # vitest_live <test file> <tests that must pass>
  # Each live suite also holds a "server absent" block that always reports as skipped, so the skip count
  # says nothing. What proves the server answered is how many tests PASSED.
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

conformed() { # conformed <label>: the suite just passed, so its conformance kit returned PASS
  CONFORMED+=("$1")
  echo "conformance PASS (byte-identical to InMemoryMemoryStore against the real server or package): $1"
}

docs_live() { # docs_live <test file> <tests that must pass>
  # node:test prints "# pass N" and "# skipped N". With OMEGA_DOCS_REQUIRE_LIVE=1 a missing server fails
  # a live test rather than skipping it; the counts are checked as well.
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
    echo "FAIL: $file passed $passed and skipped $skipped test(s); expected at least $expected passed, 0 skipped" >&2
    return 1
  fi
  echo "docs: $file pass $passed"
}

run_qdrant() {
  local name="$PREFIX-qdrant" key="omega-qdrant-$RANDOM$RANDOM"
  image qdrant/qdrant:v1.15.1
  start "$name" -m 512m -p 127.0.0.1:56333:6333 qdrant/qdrant:v1.15.1
  wait_for qdrant 90 http_ok http://127.0.0.1:56333/readyz
  echo "server: Qdrant $(curl -s http://127.0.0.1:56333/ | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')"
  vitest_live src/backends/memory-qdrant.docker.test.ts 2
  conformed qdrant
  OMEGA_TEST_QDRANT_URL=http://127.0.0.1:56333 docs_live "$M/m07/qdrant.test.ts" 6
  OMEGA_TEST_QDRANT_URL=http://127.0.0.1:56333 docs_live "$M/m07/options/qdrant-store-options/ann.test.ts" 3
  docker rm -f -v "$name" > /dev/null
  start "$name-keyed" -m 512m -p 127.0.0.1:56334:6333 -e "QDRANT__SERVICE__API_KEY=$key" qdrant/qdrant:v1.15.1
  wait_for "qdrant with an API key" 90 http_status_is 401 http://127.0.0.1:56334/collections
  OMEGA_TEST_QDRANT_SECURED_URL=http://127.0.0.1:56334 OMEGA_TEST_QDRANT_SECURED_KEY="$key" \
    docs_live "$M/m07/options/qdrant-store-options/transport.test.ts" 3
}

run_chroma() {
  local name="$PREFIX-chroma"
  image chromadb/chroma:1.0.15
  start "$name" -m 768m -p 127.0.0.1:58010:8000 chromadb/chroma:1.0.15
  wait_for chroma 90 http_ok http://127.0.0.1:58010/api/v2/heartbeat
  echo "server: Chroma $(curl -s http://127.0.0.1:58010/api/v2/version)"
  OMEGA_TEST_CHROMA_URL=http://127.0.0.1:58010 vitest_live src/backends/memory-chroma.docker.test.ts 2
  conformed chroma
  OMEGA_TEST_CHROMA_URL=http://127.0.0.1:58010 docs_live "$M/m07/chroma.test.ts" 5
  OMEGA_TEST_CHROMA_URL=http://127.0.0.1:58010 docs_live "$M/m07/options/chroma-store-options/ann.test.ts" 2
  # Chroma 1.x has no built-in auth; the transport test puts a bearer-checking proxy in front of it.
  OMEGA_TEST_CHROMA_URL=http://127.0.0.1:58010 docs_live "$M/m07/options/chroma-store-options/transport.test.ts" 3
}

run_weaviate() {
  local name="$PREFIX-weaviate" key="omega-weaviate-$RANDOM$RANDOM"
  local common=(-m 768m --tmpfs /var/lib/weaviate -e PERSISTENCE_DATA_PATH=/var/lib/weaviate -e DEFAULT_VECTORIZER_MODULE=none
    -e CLUSTER_HOSTNAME=node1 -e RAFT_JOIN=node1 -e RAFT_BOOTSTRAP_EXPECT=1)
  image semitechnologies/weaviate:1.27.1
  start "$name" "${common[@]}" -p 127.0.0.1:58080:8080 -e AUTHENTICATION_ANONYMOUS_ACCESS_ENABLED=true semitechnologies/weaviate:1.27.1
  wait_for weaviate 120 http_ok http://127.0.0.1:58080/v1/.well-known/ready
  echo "server: Weaviate $(curl -s http://127.0.0.1:58080/v1/meta | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')"
  vitest_live src/backends/memory-weaviate.docker.test.ts 2
  conformed weaviate
  OMEGA_TEST_WEAVIATE_URL=http://127.0.0.1:58080 docs_live "$M/m07/weaviate.test.ts" 5
  OMEGA_TEST_WEAVIATE_URL=http://127.0.0.1:58080 docs_live "$M/m07/options/weaviate-store-options/ann.test.ts" 2
  docker rm -f -v "$name" > /dev/null
  start "$name-keyed" "${common[@]}" -p 127.0.0.1:58081:8080 -e AUTHENTICATION_ANONYMOUS_ACCESS_ENABLED=false \
    -e AUTHENTICATION_APIKEY_ENABLED=true -e "AUTHENTICATION_APIKEY_ALLOWED_KEYS=$key" -e AUTHENTICATION_APIKEY_USERS=omega \
    semitechnologies/weaviate:1.27.1
  wait_for "weaviate with an API key" 120 http_ok http://127.0.0.1:58081/v1/.well-known/ready
  OMEGA_TEST_WEAVIATE_SECURED_URL=http://127.0.0.1:58081 OMEGA_TEST_WEAVIATE_SECURED_KEY="$key" \
    docs_live "$M/m07/options/weaviate-store-options/transport.test.ts" 3
}

milvus_server() { # milvus_server <name> <authorization true|false>: standalone with embedded etcd, as the page starts it
  local name="$1" auth="$2"
  printf '%s\n' "listen-client-urls: http://0.0.0.0:2379" "advertise-client-urls: http://0.0.0.0:2379" \
    "quota-backend-bytes: 4294967296" "auto-compaction-mode: revision" "auto-compaction-retention: '1000'" > "$SCRATCH/embedEtcd.yaml"
  if [ "$auth" = "true" ]; then
    printf '%s\n' "common:" "  security:" "    authorizationEnabled: true" > "$SCRATCH/user.yaml"
  else
    printf '%s\n' "# Extra config to override default milvus.yaml" > "$SCRATCH/user.yaml"
  fi
  docker rm -f -v "$name" > /dev/null 2>&1 || true
  # docker cp, not a bind mount: a Docker VM (Colima) does not see every host directory.
  docker create --name "$name" -m 2g --security-opt seccomp:unconfined -e ETCD_USE_EMBED=true \
    -e ETCD_DATA_DIR=/var/lib/milvus/etcd -e ETCD_CONFIG_PATH=/milvus/configs/embedEtcd.yaml -e COMMON_STORAGETYPE=local \
    -p 127.0.0.1:59530:19530 -p 127.0.0.1:59091:9091 milvusdb/milvus:v2.5.14 milvus run standalone > /dev/null
  STARTED+=("$name")
  docker cp "$SCRATCH/embedEtcd.yaml" "$name:/milvus/configs/embedEtcd.yaml"
  docker cp "$SCRATCH/user.yaml" "$name:/milvus/configs/user.yaml"
  docker start "$name" > /dev/null
  wait_for "milvus (authorization $auth)" 300 http_ok http://127.0.0.1:59091/healthz
}

run_milvus() {
  local name="$PREFIX-milvus"
  image milvusdb/milvus:v2.5.14
  milvus_server "$name" false
  vitest_live src/backends/memory-milvus.docker.test.ts 3
  conformed milvus
  OMEGA_TEST_MILVUS_URL=http://127.0.0.1:59530 docs_live "$M/m07/milvus.test.ts" 6
  docker rm -f -v "$name" > /dev/null
  milvus_server "$name-token" true
  OMEGA_TEST_MILVUS_SECURED_URL=http://127.0.0.1:59530 OMEGA_TEST_MILVUS_SECURED_TOKEN=root:Milvus \
    docs_live "$M/m07/options/milvus-store-options/transport.test.ts" 3
}

# A shared Docker VM disk is often more than 90% full, where Elasticsearch and OpenSearch refuse to allocate
# shards (every search then fails with no_shard_available_action_exception). The test servers ignore disk use.
NO_DISK_WATERMARK=(-e cluster.routing.allocation.disk.threshold_enabled=false)

run_elastic() { # run_elastic <version>
  local version="$1" name="$PREFIX-elastic${1%%.*}" password="omega-elastic-$RANDOM$RANDOM"
  local ref="docker.elastic.co/elasticsearch/elasticsearch:$version"
  image "$ref"
  start "$name" -m 1500m -p 127.0.0.1:59200:9200 -e discovery.type=single-node "${NO_DISK_WATERMARK[@]}" -e xpack.security.enabled=false \
    -e "ES_JAVA_OPTS=-Xms512m -Xmx512m" "$ref"
  wait_for "elasticsearch $version" 240 http_ok "http://127.0.0.1:59200/_cluster/health?wait_for_status=yellow&timeout=5s"
  echo "server: Elasticsearch $(curl -s http://127.0.0.1:59200/ | sed -n 's/.*"number" *: *"\([^"]*\)".*/\1/p')"
  vitest_live src/backends/memory-elastic.docker.test.ts 3
  conformed "elasticsearch $version"
  OMEGA_TEST_ELASTIC_URL=http://127.0.0.1:59200 docs_live "$M/m06/elasticsearch.test.ts" 3
  OMEGA_TEST_ELASTIC_URL=http://127.0.0.1:59200 docs_live "$M/m06/options/elastic-store-options/ann.test.ts" 3
  docker rm -f -v "$name" > /dev/null
  start "$name-secured" -m 1500m -p 127.0.0.1:59210:9200 -e discovery.type=single-node "${NO_DISK_WATERMARK[@]}" -e xpack.security.enabled=true \
    -e xpack.security.http.ssl.enabled=false -e "ELASTIC_PASSWORD=$password" -e "ES_JAVA_OPTS=-Xms512m -Xmx512m" "$ref"
  wait_for "elasticsearch $version with security on" 240 http_ok -u "elastic:$password" "http://127.0.0.1:59210/_cluster/health?wait_for_status=yellow&timeout=5s"
  OMEGA_TEST_ELASTIC_SECURED_URL=http://127.0.0.1:59210 OMEGA_TEST_ELASTIC_SECURED_PASSWORD="$password" \
    docs_live "$M/m06/options/elastic-store-options/connection.test.ts" 4
}

run_opensearch() { # run_opensearch <version>
  local version="$1" name="$PREFIX-opensearch${1%%.*}" password="Omega-Os-$RANDOM-x9Q!"
  local ref="opensearchproject/opensearch:$version"
  image "$ref"
  start "$name" -m 1500m -p 127.0.0.1:59201:9200 -e discovery.type=single-node "${NO_DISK_WATERMARK[@]}" -e DISABLE_SECURITY_PLUGIN=true \
    -e "OPENSEARCH_JAVA_OPTS=-Xms512m -Xmx512m" "$ref"
  wait_for "opensearch $version" 240 http_ok "http://127.0.0.1:59201/_cluster/health?wait_for_status=yellow&timeout=5s"
  echo "server: OpenSearch $(curl -s http://127.0.0.1:59201/ | sed -n 's/.*"number" *: *"\([^"]*\)".*/\1/p')"
  vitest_live src/backends/memory-opensearch.docker.test.ts 4
  conformed "opensearch $version"
  OMEGA_TEST_OPENSEARCH_URL=http://127.0.0.1:59201 docs_live "$M/m06/opensearch.test.ts" 4
  docker rm -f -v "$name" > /dev/null
  start "$name-secured" -m 1500m -p 127.0.0.1:59211:9200 -e discovery.type=single-node "${NO_DISK_WATERMARK[@]}" \
    -e "OPENSEARCH_INITIAL_ADMIN_PASSWORD=$password" -e plugins.security.ssl.http.enabled=false \
    -e "OPENSEARCH_JAVA_OPTS=-Xms512m -Xmx512m" "$ref"
  wait_for "opensearch $version with security on" 300 http_ok -u "admin:$password" "http://127.0.0.1:59211/_cluster/health?wait_for_status=yellow&timeout=5s"
  OMEGA_TEST_OPENSEARCH_SECURED_URL=http://127.0.0.1:59211 OMEGA_TEST_OPENSEARCH_SECURED_PASSWORD="$password" \
    docs_live "$M/m06/options/open-search-store-options/connection.test.ts" 3
}

run_redis() { # run_redis <image>
  local ref="$1" name="$PREFIX-redis" password="omega-redis-$RANDOM$RANDOM"
  image "$ref"
  start "$name" -m 256m -p 127.0.0.1:56379:6379 "$ref"
  wait_for "redis ($ref)" 60 docker exec "$name" redis-cli ping
  echo "server: Redis $(docker exec "$name" redis-cli INFO server | sed -n 's/^redis_version:\([^[:space:]]*\).*/\1/p')"
  OMEGA_TEST_REDIS_PORT=56379 vitest_live src/backends/memory-redis.docker.test.ts 2
  conformed "redis ($ref)"
  OMEGA_TEST_REDIS_PORT=56379 docs_live "$M/m06/redis.test.ts" 5
  docker rm -f -v "$name" > /dev/null
  start "$name-acl" -m 256m -p 127.0.0.1:56381:6379 "$ref" redis-server --user omega on ">$password" '~*' '&*' '+@all'
  wait_for "redis with an ACL user" 60 docker exec "$name-acl" redis-cli --user omega --pass "$password" ping
  OMEGA_TEST_REDIS_ACL_PORT=56381 OMEGA_TEST_REDIS_ACL_PASSWORD="$password" \
    docs_live "$M/m06/options/redis-store-options/connection.test.ts" 5
}

run_valkey() {
  local name="$PREFIX-valkey"
  image valkey/valkey:8-alpine
  start "$name" -m 128m -p 127.0.0.1:56380:6379 valkey/valkey:8-alpine
  wait_for valkey 60 docker exec "$name" valkey-cli ping
  echo "server: Valkey $(docker exec "$name" valkey-cli INFO server | sed -n 's/^valkey_version:\([^[:space:]]*\).*/\1/p')"
  OMEGA_TEST_VALKEY=127.0.0.1:56380 vitest_live src/backends/memory-valkey.docker.test.ts 2
  conformed valkey
}

neo4j_ready() {
  curl -fsS -m 5 -u neo4j:omegaconformance -H 'content-type: application/json' \
    -d '{"statements":[{"statement":"RETURN 1"}]}' http://127.0.0.1:57484/db/neo4j/tx/commit | grep -q '"errors":\[\]'
}

run_neo4j() {
  local name="$PREFIX-neo4j"
  image neo4j:5.26
  start "$name" -m 1g -p 127.0.0.1:57484:7474 -e NEO4J_AUTH=neo4j/omegaconformance \
    -e NEO4J_server_memory_heap_max__size=512m -e NEO4J_server_memory_pagecache_size=128m neo4j:5.26
  # The HTTP port answers before the neo4j database is online; wait for a query, not the root document.
  wait_for "neo4j (RETURN 1)" 240 neo4j_ready
  vitest_live src/backends/memory-neo4j.docker.test.ts 5
  conformed neo4j
  OMEGA_TEST_NEO4J_URL=http://127.0.0.1:57484 OMEGA_TEST_NEO4J_USER=neo4j OMEGA_TEST_NEO4J_PASSWORD=omegaconformance \
    docs_live "$M/m08/neo4j.docker.test.ts" 2
}

run_falkordb() {
  local name="$PREFIX-falkordb"
  image falkordb/falkordb:v4.22.0
  start "$name" -m 512m -p 127.0.0.1:56391:6379 falkordb/falkordb:v4.22.0
  wait_for falkordb 90 docker exec "$name" redis-cli ping
  vitest_live src/backends/memory-falkordb.docker.test.ts 5
  conformed falkordb
  OMEGA_TEST_FALKORDB_PORT=56391 docs_live "$M/m08/falkordb.docker.test.ts" 2
}

run_memgraph() {
  local name="$PREFIX-memgraph"
  image memgraph/memgraph:3.13.1
  start "$name" -m 768m -p 127.0.0.1:57694:7687 memgraph/memgraph:3.13.1
  wait_for memgraph 120 port_open 57694
  sleep 5 # the Bolt port opens before the server takes queries
  vitest_live src/backends/memory-memgraph.docker.test.ts 6
  conformed memgraph
  OMEGA_TEST_MEMGRAPH_PORT=57694 docs_live "$M/m08/memgraph.docker.test.ts" 2
}

run_kuzu() {
  local name="$PREFIX-kuzu"
  image kuzudb/api-server:0.11.2
  start "$name" -m 768m -p 127.0.0.1:58100:8000 -e KUZU_DIR=/database kuzudb/api-server:0.11.2
  wait_for "kuzu api-server" 90 http_ok http://127.0.0.1:58100/
  vitest_live src/backends/memory-kuzu.docker.test.ts 4
  conformed "kuzu (api-server)"
  OMEGA_TEST_KUZU_URL=http://127.0.0.1:58100 docs_live "$M/m08/kuzu.docker.test.ts" 2
}

run_mongodb() {
  local name="$PREFIX-mongodb"
  image mongo:8
  start "$name" -m 768m -p 127.0.0.1:57017:27017 -e MONGO_INITDB_ROOT_USERNAME=omega \
    -e MONGO_INITDB_ROOT_PASSWORD=omega-conformance mongo:8
  wait_for mongodb 120 docker exec "$name" mongosh -u omega -p omega-conformance --quiet --eval 'db.runCommand({ ping: 1 }).ok'
  echo "server: MongoDB $(docker exec "$name" mongosh -u omega -p omega-conformance --quiet --eval 'db.version()')"
  vitest_live src/backends/memory-mongodb.docker.test.ts 4
  conformed mongodb
  # SCRAM: the page's example with the root user.
  OMEGA_TEST_MONGO_PORT=57017 OMEGA_TEST_MONGO_USERNAME=omega OMEGA_TEST_MONGO_PASSWORD=omega-conformance \
    docs_live "$M/m06/mongodb.docker.test.ts" 2
  docker rm -f -v "$name" > /dev/null
  # The page's own set-up: no login.
  start "$name-noauth" -m 768m -p 127.0.0.1:57018:27017 mongo:8
  wait_for "mongodb (no login)" 120 docker exec "$name-noauth" mongosh --quiet --eval 'db.runCommand({ ping: 1 }).ok'
  OMEGA_TEST_MONGO_PORT=57018 docs_live "$M/m06/mongodb.docker.test.ts" 2
}

run_pinecone_local() {
  local name="$PREFIX-pinecone-local"
  image ghcr.io/pinecone-io/pinecone-index:latest
  start "$name" -m 1g -p 127.0.0.1:5081:5081 -e PORT=5081 -e INDEX_TYPE=serverless -e DIMENSION=32 -e METRIC=cosine \
    ghcr.io/pinecone-io/pinecone-index:latest
  wait_for "pinecone local" 90 http_ok -X POST -H 'content-type: application/json' -d '{}' http://127.0.0.1:5081/describe_index_stats
  OMEGA_TEST_PINECONE_LOCAL_HOST=http://127.0.0.1:5081 vitest_live src/backends/memory-pinecone.docker.test.ts 2
  conformed "pinecone (Pinecone Local emulator)"
}

optdep_present() { # optdep_present <package>
  if [ ! -f "$OPTDEP/node_modules/$1/package.json" ]; then
    echo "FAIL: $1 is not installed under $OPTDEP (see the .optdep.test.ts header)" >&2
    return 1
  fi
}

run_faiss() {
  optdep_present faiss-napi
  OMEGA_TEST_OPTDEP_MODULES="$OPTDEP" vitest_live src/backends/memory-faiss.optdep.test.ts 5
  conformed faiss
  OMEGA_TEST_OPTDEP_MODULES="$OPTDEP" docs_live "$M/m07/options/faiss-store-options/retrieval-legs.test.ts" 5
}

run_lancedb() {
  optdep_present @lancedb/lancedb
  OMEGA_TEST_OPTDEP_MODULES="$OPTDEP" vitest_live src/backends/memory-lancedb.optdep.test.ts 7
  conformed lancedb
  OMEGA_TEST_OPTDEP_MODULES="$OPTDEP" docs_live "$M/m07/options/lance-db-store-options/retrieval-legs.test.ts" 5
}

run_kuzu_local() {
  optdep_present kuzu
  OMEGA_TEST_OPTDEP_MODULES="$OPTDEP" vitest_live src/backends/memory-kuzu-local.optdep.test.ts 7
  conformed "kuzu (embedded)"
  OMEGA_TEST_OPTDEP_MODULES="$OPTDEP" vitest_live src/backends/memory-vector-graph-erasure.optdep.test.ts 9
  OMEGA_TEST_KUZU_MODULES="$OPTDEP" docs_live "$M/m08/kuzu-local.optdep.test.ts" 2
}

for store in "${STORES[@]}"; do
  echo "== $store"
  case "$store" in
    qdrant | chroma | weaviate | milvus | valkey | neo4j | falkordb | memgraph | kuzu | mongodb | faiss | lancedb) "run_$store" ;;
    elastic8) run_elastic 8.15.3 ;;
    elastic9) run_elastic 9.5.3 ;;
    opensearch2) run_opensearch 2.19.0 ;;
    opensearch3) run_opensearch 3.9.0 ;;
    redis7) run_redis redis:7-alpine ;;
    redis8) run_redis redis:8-alpine ;;
    pinecone-local) run_pinecone_local ;;
    kuzu-local) run_kuzu_local ;;
    *) echo "unknown store: $store" >&2; exit 2 ;;
  esac
  # One server at a time: remove this one before the next starts (the trap covers a failure).
  remove_containers
  remove_pulled
done
echo "OK: ${STORES[*]}"
echo "conformance PASS against the real server or package (${#CONFORMED[@]}): ${CONFORMED[*]+"${CONFORMED[*]}"}"
