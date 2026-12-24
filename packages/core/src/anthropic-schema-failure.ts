/**
 * Anthropic's `stop_reason: "schema_enforcement_failed"`: the request asked for a fixed format (strict tools, or
 * `output_config.format`) and the reply did not keep to it. The status is 200 and the reply can hold whole-looking text
 * and tool calls, but none of it may be used. Sending the request again can succeed.
 */
import type { ModelUsage } from "./types.js";

export const ANTHROPIC_SCHEMA_FAILURE = "schema_enforcement_failed";

/** The error of a call whose reply kept missing its format. No retry layer sends it again: the resend was already made. */
export function anthropicSchemaFailure(providerId: string, content?: unknown): Error {
  const tools = ranAtAnthropic(content)
    ? "None of your own tools ran, but a tool that runs at the provider did (a remote MCP server, code execution, web search or web fetch): check what it did before you try again."
    : "No tool in it ran. Try again.";
  return Object.assign(
    new Error(
      `Claude's reply did not match the format it was asked for (${providerId}, ${ANTHROPIC_SCHEMA_FAILURE}). Nothing in that reply was used. ${tools}`,
    ),
    { code: ANTHROPIC_SCHEMA_FAILURE },
  );
}

/** Whether a reply holds a tool call that Anthropic ran itself. A search of the tool list does nothing outside the request, so it does not count. */
export function ranAtAnthropic(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.some(
      (block: { type?: unknown; name?: unknown } | null) =>
        block?.type === "mcp_tool_use" ||
        (block?.type === "server_tool_use" && !String(block.name).startsWith("tool_search_tool_")),
    )
  );
}

/** Response fields for a reply that came after a discarded one: the usage of both, as both are billed, and the discarded part. */
export function withDiscardedReply(
  usage: ModelUsage | undefined,
  discarded: ModelUsage | undefined,
): {
  readonly usage?: ModelUsage;
  readonly metadata?: {
    readonly discardedReply: {
      readonly reason: string;
      readonly inputTokens: number;
      readonly outputTokens: number;
    };
  };
} {
  if (discarded === undefined) return {};
  const total = sumModelUsage([usage, discarded]);
  return {
    ...(total !== undefined ? { usage: total } : {}),
    metadata: {
      discardedReply: {
        reason: ANTHROPIC_SCHEMA_FAILURE,
        inputTokens: discarded.inputTokens ?? 0,
        outputTokens: discarded.outputTokens ?? 0,
      },
    },
  };
}

/** The input tokens of the reply that was kept: what the request itself held, without a discarded reply's share. */
export function requestInputTokens(response: {
  readonly usage?: ModelUsage;
  readonly metadata?: unknown;
}): number | undefined {
  const total = response.usage?.inputTokens;
  const metadata = response.metadata;
  if (
    total === undefined ||
    typeof metadata !== "object" ||
    metadata === null ||
    !Object.hasOwn(metadata, "discardedReply")
  )
    return total;
  const discarded = (metadata as { discardedReply?: { inputTokens?: unknown } }).discardedReply
    ?.inputTokens;
  return typeof discarded === "number" && discarded >= 0 && discarded < total
    ? total - discarded
    : total;
}

import { sumModelUsage } from "./openai-responses-mcp.js";
