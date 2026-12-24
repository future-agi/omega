/**
 * transport-retry-layer — find the retry wrapper a provider factory already put on a provider.
 *
 * The gateway factory and `createProviderFromModel` return a provider wrapped by core's
 * `createRetryingModelProvider`. The live chat puts its own retry wrapper (wired to the HUD) over a
 * reasoning/admission layer that owns `generate` and `stream`, so core cannot replace the inner
 * policy: the two stack, and the inner one retries silently. The controller decorates the provider
 * under that wrapper instead, so one retry layer runs and the HUD names each retry.
 */

import type { ModelProvider, ModelRetryOptions } from "@omega/core";

/** core model-retry.ts `RETRY_INNER`: each retry wrapper's record of the one provider it sends to. */
const RETRY_INNER = Symbol.for("omega.model-retry.inner");

export interface TransportRetryLayer {
  /** The provider the retry wrapper sends to. */
  readonly inner: ModelProvider;
  /** The wrapper's replay-safety rule (e.g. a refused rate limit), to keep on the replacement. */
  readonly isAdditionalReplaySafe?: ModelRetryOptions["isAdditionalReplaySafe"];
}

/**
 * The retry layer when `provider` itself is a core retry wrapper (an own data record, never a getter
 * or an inherited one, so no caller layer above it is dropped); otherwise undefined.
 */
export function ownTransportRetryLayer(provider: ModelProvider): TransportRetryLayer | undefined {
  const value: unknown = Object.getOwnPropertyDescriptor(provider, RETRY_INNER)?.value;
  if (typeof value !== "object" || value === null) return undefined;
  const inner: unknown = Object.getOwnPropertyDescriptor(value, "inner")?.value;
  if (typeof inner !== "object" || inner === null) return undefined;
  const replaySafe: unknown = Object.getOwnPropertyDescriptor(value, "replaySafe")?.value;
  return {
    inner: inner as ModelProvider,
    ...(typeof replaySafe === "function"
      ? {
          isAdditionalReplaySafe: replaySafe as NonNullable<
            ModelRetryOptions["isAdditionalReplaySafe"]
          >,
        }
      : {}),
  };
}
