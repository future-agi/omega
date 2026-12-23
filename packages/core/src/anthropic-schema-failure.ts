/**
 * Anthropic's `stop_reason: "schema_enforcement_failed"`: the request asked for a fixed format (strict tools, or
 * `output_config.format`) and the reply did not keep to it. The status is 200 and the reply can hold whole-looking text
 * and tool calls, but none of it may be used. Sending the request again can succeed.
 */
import type { ModelUsage } from "./types.js";

export const ANTHROPIC_SCHEMA_FAILURE = "schema_enforcement_failed";

/** The error of a call whose reply kept missing its format. No retry layer sends it again: the resend was already made. */
export function anthropicSchemaFailure(providerId: string): Error {
  return Object.assign(
    new Error(`Claude's reply did not match the format it was asked for (${providerId}, ${ANTHROPIC_SCHEMA_FAILURE}). Nothing in that reply was used and no tool in it ran. Try again.`),
    { code: ANTHROPIC_SCHEMA_FAILURE }
  );
}

/** Response fields for a reply that came after a discarded one: the usage of both, as both are billed, and the discarded part. */
export function withDiscardedReply(
  usage: ModelUsage | undefined,
  discarded: ModelUsage | undefined
): { readonly usage?: ModelUsage; readonly metadata?: { readonly discardedReply: { readonly reason: string; readonly inputTokens: number } } } {
  if (discarded === undefined) return {};
  const total = sumModelUsage([usage, discarded]);
  return {
    ...(total !== undefined ? { usage: total } : {}),
    metadata: { discardedReply: { reason: ANTHROPIC_SCHEMA_FAILURE, inputTokens: discarded.inputTokens ?? 0 } }
  };
}

/** The input tokens of the reply that was kept: what the request itself held, without a discarded reply's share. */
export function requestInputTokens(response: { readonly usage?: ModelUsage; readonly metadata?: unknown }): number | undefined {
  const total = response.usage?.inputTokens;
  const metadata = response.metadata;
  if (total === undefined || typeof metadata !== "object" || metadata === null || !Object.hasOwn(metadata, "discardedReply")) return total;
  const discarded = (metadata as { discardedReply?: { inputTokens?: unknown } }).discardedReply?.inputTokens;
  return typeof discarded === "number" && discarded >= 0 && discarded < total ? total - discarded : total;
}

import { sumModelUsage } from "./openai-responses-mcp.js";
