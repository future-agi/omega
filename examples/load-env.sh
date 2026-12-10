#!/usr/bin/env bash

# Load a user-selected dotenv-style file without replacing existing environment values.
omega_load_optional_env_file() {
  [ -n "${OMEGA_ENV_FILE:-}" ] || return 0
  [ -r "$OMEGA_ENV_FILE" ] || { echo "OMEGA_ENV_FILE is not readable: $OMEGA_ENV_FILE" >&2; return 2; }

  local raw key value
  while IFS= read -r raw || [ -n "$raw" ]; do
    [[ "$raw" =~ ^[[:space:]]*([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=(.*)$ ]] || continue
    key="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]}"
    [ -n "${!key+x}" ] && continue
    value="${value#${value%%[![:space:]]*}}"
    value="${value%${value##*[![:space:]]}}"
    if [[ "$value" =~ ^\"(.*)\"$ || "$value" =~ ^\'(.*)\'$ ]]; then value="${BASH_REMATCH[1]}"; fi
    export "$key=$value"
  done < "$OMEGA_ENV_FILE"
}
