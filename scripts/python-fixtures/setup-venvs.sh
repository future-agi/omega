#!/usr/bin/env bash
# One venv per Python bridge fixture the docs include, plus the ASGI proof venvs, each installed only from its hash
# lock (--require-hashes --no-deps --only-binary=:all:: no unhashed package, not even a build tool). python3 on PATH is
# the default interpreter (3.12 in CI); LANGGRAPH_FIXTURE_PYTHON overrides it for langgraph-python only. Network is needed here only.
# The langgraph-python venv holds langgraph, langgraph-checkpoint-sqlite and aiosqlite: the bridge live tests (OMEGA_LANGGRAPH_VENV, PYTHON) need all three.
#   setup-venvs.sh <dir> [name...]   # default: every fixture; also "asgi", "asgi-nouvicorn" (empty) for the ASGI tests, and
#   "langgraph-python-postgres" for the bridge's persistence tests: its Postgres lock, and a throwaway Postgres (pgserver.lock)
set -euo pipefail
DIR=${1:?usage: setup-venvs.sh <venv directory> [name...]}
shift
REPO=$(cd "$(dirname "$0")/../.." && pwd -P)
[ "$#" -gt 0 ] || set -- google-adk openai-agents autogen strands langgraph-python
mkdir -p "$DIR"
for name in "$@"; do
  lock="sdks/python/omega_bridge/fixtures/$name/requirements.lock"
  [ "$name" != asgi ] || lock=packages/studio-adapter-bridge/fixtures/asgi/requirements.txt
  python=python3
  case "$name" in langgraph-python*) python=${LANGGRAPH_FIXTURE_PYTHON:-python3} ;; esac
  more=()
  if [ "$name" = langgraph-python-postgres ]; then
    lock=sdks/python/omega_bridge/fixtures/langgraph-python/requirements-postgres.lock
    more=(-r "$REPO/scripts/python-fixtures/pgserver.lock")
  fi
  "$python" -m venv "$DIR/$name"
  [ "$name" != asgi-nouvicorn ] || continue
  "$DIR/$name/bin/python" -I -m pip install --quiet --disable-pip-version-check --require-hashes --no-deps --only-binary=:all: -r "$REPO/$lock" ${more[@]+"${more[@]}"}
done
