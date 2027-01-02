/**
 * What a cached prefix is worth to a run at its provider's prices: whether pruning old tool results pays back, and how long
 * to keep the prefix alive while tools run. Keep-alive is off unless the run asks for it: each read is a billed request.
 */
import { modelContextWindow } from "../model-context-window.js";
import { modelListPrice } from "../model-list-prices.js";
import { ownField } from "../own-fields.js";
import { cacheWrite1hRate } from "../spend-budget.js";
import type { ModelProvider, ModelRequest, ModelUsage } from "../types.js";
import {
  boundedBeats,
  type CacheKeepAlive,
  type CacheRates,
  keepAliveBeatLimit,
  startCacheKeepAlive,
} from "./cache-ttl-policy.js";
import { decideCompaction, expectedRemainingRequests } from "./compaction-controller.js";

/** What pruning old tool results would do to a request, in tokens. */
export interface PrunePlan {
  readonly usedTokens: number;
  readonly rewrittenTokens: number;
  readonly droppedTokens: number;
}

/** The provider's cache prices for the lifetime it writes with, or undefined when no list price is known for its route. */
export function cacheRatesOf(provider: ModelProvider): CacheRates | undefined {
  const { route } = provider;
  const price =
    modelListPrice(provider.id) ??
    (route === undefined ? undefined : modelListPrice(`${route.providerId}:${route.modelId}`));
  if (price === undefined) return undefined;
  const { inputPerMillionUsd: input } = price;
  const write =
    provider.cacheWriteTtl === "1h"
      ? cacheWrite1hRate(price)
      : (price.cacheWritePerMillionUsd ?? input);
  return { read: price.cacheReadPerMillionUsd ?? input, write };
}

/**
 * Decides whether a run may prune old tool results now: when that pays back over the requests the run probably still
 * makes, or when the window needs the room. A route without a known price keeps the pruner's own threshold.
 */
export function pruneGate(
  provider: ModelProvider,
  requestsSoFar: number,
  turnsLeft: number | undefined,
): (plan: PrunePlan) => boolean {
  return (plan) => {
    const rates = cacheRatesOf(provider);
    if (rates === undefined) return true;
    const decision = decideCompaction({
      windowTokens: modelContextWindow(provider).tokens,
      replyTokens: provider.limits?.outputTokens?.value,
      usedTokens: plan.usedTokens,
      expectedRequests: expectedRemainingRequests(requestsSoFar, turnsLeft),
      eviction: { ...plan, rates },
    });
    return decision.action !== "wait";
  };
}

/** `OmegaRuntimeRunOptions.promptCacheKeepAlive` as an object. */
export interface PromptCacheKeepAliveOptions {
  /** Milliseconds from the start of the last request to the next read, below five minutes. @default 270000 */
  readonly intervalMs?: number;
  /** Lowers the limit of reads for one turn's tools: 12, and never more than cost as much as the write they avoid. */
  readonly maxBeats?: number;
}

/** The last request a run sent, and when. */
export interface SentRequest {
  readonly request: ModelRequest;
  readonly startedAtMs: number;
}

export interface ToolSpanKeepAliveInput {
  readonly option: boolean | PromptCacheKeepAliveOptions | undefined;
  readonly provider: ModelProvider | undefined;
  readonly sent: SentRequest | undefined;
  /** A hard spend budget reserves every request before it goes out; a keep-alive read is not one of them. */
  readonly isHardBudgeted: boolean;
  readonly signal: AbortSignal | undefined;
  readonly onUsage: (usage: ModelUsage) => void;
}

/** Starts it, or returns undefined when the run did not ask, the route cannot, or its entries live an hour anyway. */
export function keepCacheAliveForTools(input: ToolSpanKeepAliveInput): CacheKeepAlive | undefined {
  const { option, provider, sent, signal } = input;
  if (option === undefined || option === false || sent === undefined) return undefined;
  if (input.isHardBudgeted || provider?.cacheWriteTtl !== "5m") return undefined;
  const refresh = provider.refreshPromptCache?.bind(provider);
  if (refresh === undefined) return undefined;
  const intervalMs = option === true ? undefined : ownField(option, "intervalMs");
  const asked = option === true ? undefined : ownField(option, "maxBeats");
  return startCacheKeepAlive({
    ...(intervalMs === undefined ? {} : { intervalMs }),
    // Bounded after the caller's value is read, so that no value lifts what the price allows.
    maxBeats: boundedBeats(asked, keepAliveBeatLimit(cacheRatesOf(provider))),
    lastRequestStartedAtMs: sent.startedAtMs,
    signal,
    refresh: async (beat) => {
      const usage = await refresh({ ...sent.request, signal: beat });
      if (usage === undefined) return false;
      input.onUsage(usage);
      // A read that had to write found no entry to keep alive.
      return (usage.cacheReadInputTokens ?? 0) > 0;
    },
  });
}
