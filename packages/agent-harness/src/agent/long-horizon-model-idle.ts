// The model-call idle limit the harness and `omega agents` pass when they build a provider themselves (internal; not
// re-exported from the package). Harness runs are long runs on every built-in profile (full, lean, society,
// alpha-parity and the long-horizon profiles), so they allow LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS (900 s, the transport's
// own 15 minutes) of vendor silence instead of the core adapter's 300 s default, so a long thinking turn behind a
// header-holding proxy is not aborted while it still runs upstream. `vertex:` and `vertex-maas:` keep no provider
// idle limit, as before. A caller that injects its own provider keeps that provider's timeoutMs.

import { LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS } from "@omega/core";

/**
 * `{ timeoutMs: 900_000 }` for a vendor model spec on any harness profile (or with no profile, as `omega agents`),
 * else `{}` (the route's own default): `echo`, `vertex:` and `vertex-maas:` specs. The profile id is accepted for the
 * callers' sake; every built-in profile gets the same long-run limit.
 */
export function longHorizonModelIdleOptions(spec: string, _profileId?: string): { timeoutMs?: number } {
  const lower = spec.toLowerCase();
  if (lower === "echo" || lower.startsWith("vertex:") || lower.startsWith("vertex-maas:")) return {};
  return { timeoutMs: LONG_HORIZON_MODEL_IDLE_TIMEOUT_MS };
}
