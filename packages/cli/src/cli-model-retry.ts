/**
 * The retry that the CLI puts around a model provider. It reads no command line: a team's calls take it too
 * (society/society-model-retry.ts), and `omega code-worker` loads those without the flags of `--backend`
 * (backend-provider.ts).
 */
import {
  carryModelProviderDefaults,
  createRetryingModelProvider,
  isRetryingModelProvider,
  modelRetryEnabled,
  type ModelProvider,
  type ModelRetryOptions,
  type namedModelRetries,
  withRefusedRetry,
  withModelMaxRetryAfterFromEnv
} from "@omega/core";
import { hearInnerWaits, ownCopyOf } from "./chat/inner-waits.js";
import { wrapEachDefault } from "./chat/previous-default-model.js";
import { exceptUsedUpPlan, RATE_LIMIT_BACKOFF } from "./chat/retry-policy.js";

/** Wraps a CLI-resolved provider in a single jittered retrying layer (honoring Retry-After on 429) while preserving provider defaults. Without `maxRetries` a rate limit is waited out (RATE_LIMIT_BACKOFF) and anything else is sent again 6 times; with 0 the layer sends nothing again and keeps the runtime's own retry from doing it. `onRetry` also hears the waits of a retry that `provider` keeps inside. */
export function wrapCliModelRetry(
  provider: ModelProvider,
  env: NodeJS.ProcessEnv,
  maxRetries?: number | ReturnType<typeof namedModelRetries>,
  onRetry?: ModelRetryOptions["onRetry"],
): ModelProvider {
  if (provider.id === "echo") return provider;
  if (isRetryingModelProvider(provider))
    return onRetry === undefined
      ? provider
      : wrapEachDefault(provider, (each) => hearInnerWaits(ownCopyOf(each), { onRetry }));
  if (!modelRetryEnabled(env.OMEGA_MODEL_RETRY, true)) return provider;
  return wrapEachDefault(provider, (each) => {
    const wrapped = createRetryingModelProvider(
      each,
      exceptUsedUpPlan(
        withRefusedRetry(
          withModelMaxRetryAfterFromEnv(
            {
              ...(typeof maxRetries === "object" ? maxRetries : { maxRetries: maxRetries ?? 6 }),
              jitter: "full",
              rateLimitBackoff: maxRetries === undefined ? RATE_LIMIT_BACKOFF : { totalMs: 0 },
              ...(onRetry === undefined ? {} : { onRetry }),
            },
            env,
          ),
        ),
      ),
    );
    carryModelProviderDefaults(each, wrapped);
    return onRetry === undefined ? wrapped : hearInnerWaits(wrapped, { onRetry });
  });
}
