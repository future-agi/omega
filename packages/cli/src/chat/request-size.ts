/**
 * How many tokens one model call held, for the context gauge and the compaction limit. When a reply was thrown away and
 * the request sent once more, `usage` is the sum of both calls, as both are billed, and `metadata.discardedReply` is the
 * part of the first (`@omega/core`, anthropic-schema-failure.ts). That part is not in the conversation.
 */
interface MeasuredResponse {
  readonly usage?: { readonly inputTokens?: number; readonly outputTokens?: number };
  readonly metadata?: unknown;
}

function kept(
  response: MeasuredResponse | undefined,
  field: "inputTokens" | "outputTokens",
): number | undefined {
  const total = response?.usage?.[field];
  const metadata = response?.metadata;
  if (
    typeof total !== "number" ||
    typeof metadata !== "object" ||
    metadata === null ||
    !Object.hasOwn(metadata, "discardedReply")
  )
    return total;
  const discarded = (metadata as { discardedReply?: Record<string, unknown> | null })
    .discardedReply?.[field];
  return typeof discarded === "number" && discarded >= 0 && discarded <= total
    ? total - discarded
    : total;
}

interface ExtendedUsageFields {
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly totalTokens?: number;
  readonly cacheReadInputTokens?: number;
  readonly cachedInputTokens?: number;
  readonly cacheWriteInputTokens?: number;
  readonly cacheCreationInputTokens?: number;
  readonly cacheWriteTokens?: number;
}

function readUsageField(usage: ExtendedUsageFields | undefined, key: keyof ExtendedUsageFields): number | undefined {
  const value = usage?.[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Resolve true total prompt tokens from a provider usage object, handling both:
 * - inclusive providers (where `inputTokens` already includes cached tokens), AND
 * - exclusive/uncached-only providers (Anthropic/Bedrock/proxy responses where `inputTokens` is uncached
 *   only and `cacheReadInputTokens`/`cacheWriteInputTokens` carry the bulk of the prompt), AND
 * - cache-only or `totalTokens - outputTokens` responses where `inputTokens` is absent.
 * Never double-counts inclusive providers.
 */
export function promptTokensFromUsage(usage: ExtendedUsageFields | undefined): number | undefined {
  if (usage === undefined) return undefined;
  const rawIn = readUsageField(usage, "inputTokens");
  const out = readUsageField(usage, "outputTokens");
  const total = readUsageField(usage, "totalTokens");
  const cacheRead = readUsageField(usage, "cacheReadInputTokens") ?? readUsageField(usage, "cachedInputTokens") ?? 0;
  const cacheWrite =
    readUsageField(usage, "cacheWriteInputTokens") ??
    readUsageField(usage, "cacheCreationInputTokens") ??
    readUsageField(usage, "cacheWriteTokens") ??
    0;
  const cached = cacheRead + cacheWrite;

  if (rawIn !== undefined) {
    if (cached > 0) {
      // Exclusive if total explicitly accounts for rawIn + cached + output, OR if rawIn < cached (impossible for subset).
      const exclusiveByTotal = total !== undefined && out !== undefined && total >= rawIn + cached + out;
      if (exclusiveByTotal || rawIn < cached) {
        return rawIn + cached;
      }
    }
    if (total !== undefined && out !== undefined && total - out > rawIn && cached > 0) {
      return total - out;
    }
    return rawIn;
  }
  if (cached > 0) return cached;
  if (total !== undefined) {
    const derived = total - (out ?? 0);
    return derived > 0 ? derived : undefined;
  }
  return undefined;
}

/** The input tokens of the request whose reply was kept; undefined when the provider reported none. */
export function requestTokens(response: MeasuredResponse | undefined): number | undefined {
  if (response === undefined) return undefined;
  const rawUsage = response.usage as ExtendedUsageFields | undefined;
  const prompt = promptTokensFromUsage(rawUsage);
  if (prompt === undefined) return undefined;
  // Subtract discarded retry reply input tokens when present.
  const metadata = response.metadata;
  if (
    typeof metadata === "object" &&
    metadata !== null &&
    Object.hasOwn(metadata, "discardedReply")
  ) {
    const discarded = (metadata as { discardedReply?: Record<string, unknown> | null }).discardedReply?.inputTokens;
    if (typeof discarded === "number" && discarded >= 0 && discarded <= prompt) {
      return prompt - discarded;
    }
  }
  return prompt;
}

/** The context the next request starts from: that request and its reply. */
export function contextTokensAfter(response: MeasuredResponse): number {
  return (requestTokens(response) ?? 0) + (kept(response, "outputTokens") ?? 0);
}
