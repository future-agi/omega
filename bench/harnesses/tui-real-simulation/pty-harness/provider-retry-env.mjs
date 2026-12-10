export function harnessProviderRetryEnv(backend, env = process.env) {
  if (backend !== "codex") return {};
  const requested = Number(env.TUI_SIM_CODEX_FETCH_RETRIES ?? 0);
  const retries = Number.isFinite(requested)
    ? Math.max(0, Math.min(20, Math.floor(requested)))
    : 0;
  return { OMEGA_CODEX_FETCH_RETRIES: String(retries) };
}
