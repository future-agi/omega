# Source this before a --live run, in your own shell (it is not part of the recording). It only checks
# that the environment already holds what one of the two shipped routes reads. It never prints, copies
# or stores a value.
#
#   OpenAI-compatible Chat Completions (gatewayModel() in @omega/core reads these):
#     OMEGA_MODEL_BASE_URL   the endpoint base URL; requests go to <base>/chat/completions
#     OMEGA_MODEL            the model id, for example deepseek/deepseek-v4.1-flash-1017
#     OMEGA_MODEL_API_KEY    the key, sent as a bearer token (leave unset if the endpoint takes none)
#
#   Anthropic Messages (used when OMEGA_MODEL_BASE_URL is unset, or with --provider=anthropic):
#     ANTHROPIC_BASE_URL     the endpoint; requests go to <base>/v1/messages
#     ANTHROPIC_API_KEY      the key; the model is claude-sonnet-5-5
#
# If a key lives under another name, map it by name before sourcing:  export OMEGA_MODEL_API_KEY="$OTHER_NAME"
_rsi_e_fail() { echo "live-env: $1" >&2; return 1; }
if [ -n "${OMEGA_MODEL_BASE_URL:-}" ]; then
  [ -n "${OMEGA_MODEL:-}" ] || { _rsi_e_fail "OMEGA_MODEL_BASE_URL is set but OMEGA_MODEL (the model id) is not"; return 1 2>/dev/null || exit 1; }
  [ -n "${OMEGA_MODEL_API_KEY:-}" ] || echo "live-env: note: OMEGA_MODEL_API_KEY is not set; requests carry no key" >&2
  echo "live-env: ok, route openai-compatible, model ${OMEGA_MODEL} (endpoint and key not shown)"
elif [ -n "${ANTHROPIC_BASE_URL:-}" ]; then
  [ -n "${ANTHROPIC_API_KEY:-}" ] || { _rsi_e_fail "ANTHROPIC_BASE_URL is set but ANTHROPIC_API_KEY is not"; return 1 2>/dev/null || exit 1; }
  echo "live-env: ok, route anthropic, model claude-sonnet-5-5 (endpoint and key not shown)"
else
  _rsi_e_fail "set OMEGA_MODEL_BASE_URL + OMEGA_MODEL (+ OMEGA_MODEL_API_KEY), or ANTHROPIC_BASE_URL + ANTHROPIC_API_KEY"
  return 1 2>/dev/null || exit 1
fi
unset -f _rsi_e_fail
