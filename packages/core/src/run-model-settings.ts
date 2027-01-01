import { ownField } from "./own-fields.js";

/**
 * Model settings for one run, sent on every main-loop model request of that run. Each value wins over
 * the agent spec's own (`AgentSpec.temperature`). Omit a field to keep today's request for it. Memory
 * selection and the executed-spec verifier keep their own settings, and a remote agent's peer gets none.
 */
export interface OmegaRunModelSettings {
  /** Sampling temperature: a finite number from 0 to 2. */
  readonly temperature?: number;
  /**
   * Nucleus sampling probability: a finite number greater than 0 and at most 1. Sent as
   * `ModelRequest.topP`, which Chat Completions and Anthropic Messages transports serialize.
   */
  readonly topP?: number;
  /**
   * Generated-token ceiling per request: a positive safe integer. A hard spend budget's per-call
   * allowance still applies, and the lower of the two is sent.
   */
  readonly maxOutputTokens?: number;
  /**
   * Native reasoning effort (a non-empty provider value such as `"low"` or `"high"`). The run's
   * `initialReasoningEffort` replaces it on the first request, and a turn the runtime sends with
   * thinking suppressed still sends `""`.
   */
  readonly reasoningEffort?: string;
  /** Maximum extra milliseconds for a stream with active reasoning. Does not extend an idle limit or run deadline. */
  readonly thinkingGraceMs?: number;
  /** Restrict explicit prompt-cache hints for a one-shot run. Automatic provider caching may still apply. */
  readonly promptCacheMode?: "system-only" | "off";
  /** Lifetime for keyed sessions on Anthropic's API. Defaults to five minutes; the first choice sticks across runs on this runtime. Explicit provider settings win. */
  readonly promptCacheTtl?: "5m" | "1h";
  /** Scheduling hint after a measured cache hit or write. The runtime makes no refresh calls. */
  readonly onPromptCacheKeepAlive?: (hint: { ttl: "5m" | "1h"; refreshAfterMs: number; prefixTokens: number }) => void;
}

/**
 * The caller's run model settings, read as own fields and checked before any model call. `undefined`
 * when the option is absent. Throws a TypeError naming the bad field.
 */
export function runModelSettings(value: unknown): CheckedRunModelSettings | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("modelSettings must be an object.");
  }
  const temperature = ownField(value, "temperature");
  const topP = ownField(value, "topP");
  const maxOutputTokens = ownField(value, "maxOutputTokens");
  const reasoningEffort = ownField(value, "reasoningEffort");
  if (temperature !== undefined && (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    throw new TypeError("modelSettings.temperature must be a finite number from 0 to 2.");
  }
  if (topP !== undefined && (typeof topP !== "number" || !Number.isFinite(topP) || topP <= 0 || topP > 1)) {
    throw new TypeError("modelSettings.topP must be a finite number greater than 0 and at most 1.");
  }
  if (maxOutputTokens !== undefined && (typeof maxOutputTokens !== "number" || !Number.isSafeInteger(maxOutputTokens) || maxOutputTokens <= 0)) {
    throw new TypeError("modelSettings.maxOutputTokens must be a positive safe integer.");
  }
  if (reasoningEffort !== undefined && (typeof reasoningEffort !== "string" || reasoningEffort.length === 0)) {
    throw new TypeError("modelSettings.reasoningEffort must be a non-empty string.");
  }
  const thinkingGraceMs = ownField(value, "thinkingGraceMs");
  if (thinkingGraceMs !== undefined && (typeof thinkingGraceMs !== "number" || !Number.isSafeInteger(thinkingGraceMs) || thinkingGraceMs < 0)) {
    throw new TypeError("modelSettings.thinkingGraceMs must be a non-negative safe integer.");
  }
  const promptCacheMode = ownField(value, "promptCacheMode");
  if (promptCacheMode !== undefined && promptCacheMode !== "system-only" && promptCacheMode !== "off") {
    throw new TypeError('modelSettings.promptCacheMode must be "system-only" or "off".');
  }
  const promptCacheTtl = ownField(value, "promptCacheTtl");
  if (promptCacheTtl !== undefined && promptCacheTtl !== "5m" && promptCacheTtl !== "1h") {
    throw new TypeError('modelSettings.promptCacheTtl must be "5m" or "1h".');
  }
  const onPromptCacheKeepAlive = ownField(value, "onPromptCacheKeepAlive");
  if (onPromptCacheKeepAlive !== undefined && typeof onPromptCacheKeepAlive !== "function") {
    throw new TypeError("modelSettings.onPromptCacheKeepAlive must be a function.");
  }
  // Every key is the copy's own, so an unset one reads `undefined` and never what Object.prototype holds.
  return {
    thinkingGraceMs, promptCacheMode, promptCacheTtl,
    onPromptCacheKeepAlive: onPromptCacheKeepAlive as OmegaRunModelSettings["onPromptCacheKeepAlive"],
    temperature: temperature as number | undefined,
    topP: topP as number | undefined,
    maxOutputTokens: maxOutputTokens as number | undefined,
    reasoningEffort: reasoningEffort as string | undefined
  };
}

/** A checked copy of {@link OmegaRunModelSettings} with every key its own (`undefined` when unset). */
export type CheckedRunModelSettings = { readonly [K in keyof OmegaRunModelSettings]-?: OmegaRunModelSettings[K] | undefined };

/** The lower of two optional output-token caps; `undefined` when neither is set. */
export function lowerOutputTokenCap(first: number | undefined, second: number | undefined): number | undefined {
  return first === undefined ? second : second === undefined ? first : Math.min(first, second);
}
