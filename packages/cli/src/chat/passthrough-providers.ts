/**
 * Providers that PROXY other vendors' models rather than serving a fixed set of their own.
 *
 * For these the catalog is advisory, never a gate. OpenRouter fronts hundreds of models and adds
 * them continuously; any pinned models.dev snapshot lags reality by construction. Measured: the
 * snapshot in `~/.omega/models-dev.json` carries 353 openrouter entries and still misses live
 * `:free` variants, so a strict check rejected model ids that route perfectly well. A wrong id here
 * costs one honest upstream 404 from the proxy; a false rejection makes real models unreachable and
 * is the worse failure. Keep this list to genuine proxies — a fixed-catalog vendor belongs nowhere
 * near it, because for those the catalog check is what turns a typo into a legible error.
 */
const PASSTHROUGH_PROVIDERS: ReadonlySet<string> = new Set(["openrouter"]);

export function isPassthroughProvider(providerId: string): boolean {
  return PASSTHROUGH_PROVIDERS.has(providerId.trim().toLowerCase());
}
