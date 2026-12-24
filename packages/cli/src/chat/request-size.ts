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

/** The input tokens of the request whose reply was kept; undefined when the provider reported none. */
export function requestTokens(response: MeasuredResponse | undefined): number | undefined {
  return kept(response, "inputTokens");
}

/** The context the next request starts from: that request and its reply. */
export function contextTokensAfter(response: MeasuredResponse): number {
  return (kept(response, "inputTokens") ?? 0) + (kept(response, "outputTokens") ?? 0);
}
