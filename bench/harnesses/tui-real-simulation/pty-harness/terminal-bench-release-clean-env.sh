#!/bin/sh
set -eu

if [ -n "${npm_lifecycle_event-}" ]; then
  printf '%s\n' "Terminal-Bench promotion must invoke terminal-bench-release-clean-env.sh directly; npm aliases are non-promotional." >&2
  exit 2
fi

if [ -n "${OMEGA_RELEASE_ENV-}${OMEGA_RELEASE_NODE-}${OMEGA_RELEASE_GIT-}${OMEGA_RELEASE_PNPM-}${OMEGA_RELEASE_DOCKER-}${OMEGA_RELEASE_DOCKER_BUILDX-}" ]; then
  printf '%s\n' "Terminal-Bench clean entrypoint rejects caller-selected release executables." >&2
  exit 2
fi

# This is the wrapper's trust root. Caller PATH and executable variables are ignored. The gate
# immediately records and rechecks the resolved regular-file identities before every use.
trusted_path=/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin:/usr/local/sbin
PATH=$trusted_path
export PATH

resolve_trusted_tool() {
  tool=$1
  resolved=$(command -v -- "$tool" 2>/dev/null || true)
  case "$resolved" in
    /*) ;;
    *) printf '%s\n' "Terminal-Bench clean entrypoint could not resolve trusted $tool." >&2; exit 2 ;;
  esac
  if [ ! -x "$resolved" ]; then
    printf '%s\n' "Terminal-Bench clean entrypoint requires executable $tool." >&2
    exit 2
  fi
  printf '%s\n' "$resolved"
}

env_bin=$(resolve_trusted_tool env)
node_bin=$(resolve_trusted_tool node)
git_bin=$(resolve_trusted_tool git)
pnpm_bin=$(resolve_trusted_tool pnpm)
docker_bin=$(resolve_trusted_tool docker)
docker_buildx_bin=$(resolve_trusted_tool docker-buildx)

script=$0
case "$script" in
  /*) ;;
  *) script=$PWD/$script ;;
esac
script_dir=${script%/*}
script_dir=$(CDPATH= cd -P -- "$script_dir" && pwd -P)

tool_path=${node_bin%/*}:${git_bin%/*}:${pnpm_bin%/*}:${docker_bin%/*}:${docker_buildx_bin%/*}

exec "$env_bin" -i \
  PATH="$tool_path" \
  LANG=C \
  LC_ALL=C \
  TZ=UTC \
  TERM=xterm-256color \
  OMEGA_TERMINAL_BENCH_RELEASE_CLEAN_ENTRYPOINT=1 \
  "$node_bin" "$script_dir/terminal-bench-release-gate.mjs" "$@"
