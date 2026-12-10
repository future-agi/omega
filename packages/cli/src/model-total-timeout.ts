/**
 * model-total-timeout.ts — the wall-clock limit (`totalTimeoutMs`) the CLI, the chat and the code worker give each model
 * call of a provider they build. Core's providers have none unless the option or `OMEGA_MODEL_TOTAL_TIMEOUT_MS` sets one.
 */

/** The `totalTimeoutMs` the CLI's model calls get when neither the caller nor the environment sets one: 10 minutes. */
export const DEFAULT_CLIENT_MODEL_TOTAL_TIMEOUT_MS = 600_000;

/**
 * The `totalTimeoutMs` to pass to a provider the CLI builds: the caller's value, else `OMEGA_MODEL_TOTAL_TIMEOUT_MS` in
 * `env`, else {@link DEFAULT_CLIENT_MODEL_TOTAL_TIMEOUT_MS}, raised to the call's idle limit (`idleTimeoutMs`) when that
 * is longer, so the default does not cut a silence the idle limit allows. 0 or less turns the limit off. When the limit
 * passes, the call fails with the `TimeoutError` that names `totalTimeoutMs`, and the retry wrapper's rules decide
 * whether it is sent again.
 */
export function clientModelTotalTimeoutMs(explicit?: number, env?: Readonly<Record<string, string | undefined>>, idleTimeoutMs?: number): number {
  if (typeof explicit === "number" && !Number.isNaN(explicit)) return explicit;
  const raw = (env ?? process.env).OMEGA_MODEL_TOTAL_TIMEOUT_MS?.trim();
  const fromEnv = raw === undefined || raw === "" ? undefined : Number(raw);
  if (fromEnv !== undefined && !Number.isNaN(fromEnv)) return fromEnv;
  return typeof idleTimeoutMs === "number" && Number.isFinite(idleTimeoutMs) && idleTimeoutMs > DEFAULT_CLIENT_MODEL_TOTAL_TIMEOUT_MS
    ? idleTimeoutMs
    : DEFAULT_CLIENT_MODEL_TOTAL_TIMEOUT_MS;
}
