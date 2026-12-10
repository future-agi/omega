/**
 * A hard cap on how many model calls a run may make, for runs on a real model that bill per call: the
 * wrapper refuses call `maxCalls + 1` before it reaches the provider, and can log each call's usage to
 * a JSONL file.
 */
// The separating persistence import is kept at EOF to preserve citation lines.
import { basename, dirname, resolve } from "node:path";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "../types.js";
import { retryPhysicalMaps } from "../model-provider-physical-map.js";

/** Options for {@link withCallBudget}. */
export interface CallBudgetOptions {
  /**
   * The calls allowed; call `maxCalls + 1` throws before it reaches the provider.
   *
   * @default 2
   */
  readonly maxCalls?: number;
  /**
   * Names the run in the refusal and in the spend log.
   *
   * @default the folder name of the entry script (`process.argv[1]`), such as `01-first-agent`
   */
  readonly label?: string;
  /**
   * A JSONL file that gets one line per call: `{ at, label, model, calls, usage }`, plus `error` when the
   * call failed.
   *
   * @default process.env.OMEGA_LIVE_SPEND_LOG, read at call time (no log when it is unset)
   */
  readonly spendLog?: string;
  /**
   * Keep the provider's `stream()` (when it has one) so a streaming surface, such as a chat page, still
   * streams. Each iterator counts once; usage comes from `model.stream.completed`. Wrap the physical
   * provider before `createRetryingModelProvider` so each attempt counts. The reverse order throws at
   * construction. Without streaming, `generate()` counts logical calls, including any internal retries.
   *
   * @default false
   */
  readonly stream?: boolean;
}

/** A provider behind {@link withCallBudget}. */
export interface CallBudgetedModel extends ModelProvider {
  /** Calls made so far, the refused one excluded. */
  readonly calls: number;
  /** Token usage summed over the calls made so far. */
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number; readonly totalTokens: number };
}

/**
 * Wrap a provider so it refuses call number `maxCalls + 1`, and log each call's usage.
 *
 * The wrapper inherits everything from `provider` (id, supports, billing, capabilities, limits) but hides
 * `stream()` (unless `stream: true`), so the runtime makes plain `generate()` calls and each one is counted exactly once. With a
 * spend log, every call appends `{ at, label, model, calls, usage }` to it, where `calls` is the running
 * count and `usage` is that call's usage (`null` if the call failed, with the error message in `error`).
 */
export function withCallBudget(provider: ModelProvider, options: CallBudgetOptions = {}): CallBudgetedModel {
  const maxCalls = options.maxCalls ?? 2;
  const label = options.label ?? entryScriptLabel();
  let calls = 0;
  const total = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const log = (usage: ModelResponse["usage"] | null, error?: unknown) => {
    const file = options.spendLog ?? process.env.OMEGA_LIVE_SPEND_LOG;
    if (!file) return;
    const line = { at: new Date().toISOString(), label, model: provider.id, calls, usage: usage ?? null };
    const entry = error ? { ...line, error: String((error as { message?: unknown }).message ?? error) } : line;
    try {
      appendJsonlSync(file, entry);
    } catch (logError) {
      // A broken log must not discard a response the vendor already billed, or mask the call's own error.
      try { process.stderr.write(`[withCallBudget] could not write the spend log ${file}: ${(logError as unknown as Error).message}\n`); } catch { /* Logging must not mask the call result. */ }
    }
  };
  const refuseOver = () => {
    if (calls >= maxCalls) {
      throw new Error(`Live call budget: "${label}" may make at most ${maxCalls} model call(s); refusing call ${calls + 1}.`);
    }
  };
  const add = (usage: ModelResponse["usage"] | undefined) => {
    for (const key of Object.keys(total) as (keyof typeof total)[]) total[key] += usage?.[key] ?? 0;
    // A vendor may leave totalTokens out (legal); count input + output so the wrapper's total is not 0.
    if (usage?.totalTokens === undefined) total.totalTokens += (usage?.inputTokens ?? 0) + (usage?.outputTokens ?? 0);
  };
  const budgeted = Object.create(provider) as CallBudgetedModel;
  Object.defineProperties(budgeted, {
    stream: { value: undefined, configurable: true },
    calls: { get: () => calls },
    usage: { get: () => ({ ...total }) },
    generate: {
      value: async (request: ModelRequest): Promise<ModelResponse> => {
        refuseOver();
        calls += 1;
        let response: ModelResponse;
        try {
          response = await provider.generate(request);
        } catch (error) {
          log(null, error);
          throw error;
        }
        add(response.usage);
        log(response.usage);
        return response;
      }
    }
  });
  if (options.stream === true && provider.stream !== undefined) {
    if (isRetryingModelProvider(provider)) {
      throw new TypeError("Wrap the physical provider with withCallBudget(..., { stream: true }) first, then pass it to createRetryingModelProvider.");
    }
    const inner = provider.stream.bind(provider);
    Object.defineProperty(budgeted, "stream", {
      value: async function* (request: ModelRequest): AsyncIterable<ModelStreamEvent> {
        refuseOver();
        calls += 1;
        let usage: ModelResponse["usage"] | null = null;
        let failed = false;
        let failure: unknown;
        try {
          for await (const event of inner(request)) {
            if (event.kind === "model.stream.completed" && event.response?.usage) usage = event.response.usage;
            if (event.kind === "model.stream.failed") {
              failed = true;
              failure = event.error ?? "stream failed";
            }
            yield event;
          }
        } catch (error) {
          failed = true;
          failure = error;
          throw error;
        } finally {
          // One physical call gets one spend row, including failure events and consumer cancellation.
          if (failed) log(null, failure);
          else {
            add(usage ?? undefined);
            log(usage);
          }
        }
      }
    });
  }
  return budgeted;
}

/** Build the live factories' cap without changing the route's configured retry policy. */
export function withLiveCallBudget(
  provider: ModelProvider,
  options: CallBudgetOptions,
  decorate: (provider: ModelProvider) => ModelProvider = (model) => model
): CallBudgetedModel {
  const remap = options.stream === true && provider.stream !== undefined ? retryPhysicalMaps.get(provider) : undefined;
  if (!remap) return withCallBudget(decorate(provider), options);

  // The retry mapper installs its single child synchronously, preserving the configured policy.
  let counted!: CallBudgetedModel;
  const retrying = remap(physical => counted = withCallBudget(decorate(physical), options));
  return Object.defineProperties(retrying, {
    calls: { get: () => counted.calls },
    usage: { get: () => counted.usage }
  }) as CallBudgetedModel;
}

/** The folder name of the script being run, such as `01-first-agent`, or `unknown`. */
function entryScriptLabel(): string {
  const script = process.argv[1];
  return script ? basename(dirname(resolve(script))) : "unknown";
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { appendJsonlSync } from "../harness-os/runtime/persistence.js";
import { isRetryingModelProvider } from "../model-retry.js";
