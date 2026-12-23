/**
 * Claude ties a thinking block to the system prompt, the tools and the messages that came before it. When any of those
 * changed (a tool loaded in the middle of a turn, a shortened history), the block no longer fits, and from Claude 5.6 and
 * Fable 5.2 on the API answers 400. The older models that check it (5.5, Fable 5.1) may answer 400.
 *
 * On Anthropic's own API the request asks for such a block to be left out (`block_binding`, with its beta header). No
 * other route is sent the beta header, because a route that does not know it may refuse the request: there, the refused
 * blocks are remembered and left out, and the failed call is sent again as one of the retries the caller allows.
 * The same goes for a Chat Completions route that hands Claude's thinking on (`reasoning_details`, as OpenRouter does).
 * Source: https://platform.claude.com/docs/en/build-with-claude/preserved-thinking
 */
import { createHash } from "node:crypto";
import { takeModelResend } from "./model-resend-allowance.js";
import { isOneKeyResendForbidden } from "./one-key-gateway-evidence.js";
import type { JsonObject, JsonValue } from "./types.js";

const BINDING_BETA = "thinking-binding-controls-2026-08-01";
const REFUSED_BLOCK = "bound to a different conversation";
/** The most refused blocks remembered per provider; the oldest go first. Far above one conversation: a forgotten block is refused again. */
const REMEMBERED = 100_000;

/** Whether a Claude model checks its thinking blocks against the conversation: Opus, Sonnet and Haiku from 5.5, Fable and Mythos from 5.1. */
export function anthropicBindsThinking(model: string): boolean {
  return /(?:^|[./:])claude-(?:(?:opus|sonnet|haiku)-5-[5-9]|(?:fable|mythos)-5-[1-9])(?![0-9])/.test(
    model,
  );
}

/** What one provider knows about thinking blocks that no longer fit: whether the API may leave them out, and which were refused. */
export class ThinkingBinding {
  private readonly refused = new Set<string>();

  /** `asks`: the route takes the `block_binding` setting. */
  constructor(private asks: boolean) {}

  /** Whether any block was refused so far: until then `withoutRefused` changes nothing. */
  get knowsRefused(): boolean {
    return this.refused.size > 0;
  }

  /** The addition to `thinking: { type: "adaptive" }`. The API refuses it with any other thinking type. */
  setting(): JsonObject {
    return this.asks ? { block_binding: { prefix_mismatch_behavior: "drop_block" } } : {};
  }

  /** The beta header the setting needs, joined to the beta names already there. */
  headers(headers: Record<string, string>, body: JsonObject): Record<string, string> {
    if (!hasSetting(body)) return headers;
    const name =
      Object.keys(headers).find((key) => key.toLowerCase() === "anthropic-beta") ??
      "anthropic-beta";
    const present = (headers[name] ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter((value) => value !== "");
    return { ...headers, [name]: [...new Set([...present, BINDING_BETA])].join(",") };
  }

  /**
   * `messages` without the thinking blocks a route refused; the same array when there are none. A Chat Completions message
   * loses all its thinking when one block of it was refused: Claude takes no gap in the middle.
   */
  withoutRefused<T extends JsonValue>(messages: T[]): T[] {
    if (this.refused.size === 0) return messages;
    return messages.flatMap((message) => {
      const content = isObject(message) ? message.content : undefined;
      if (chatThinking(message).some((block) => this.refused.has(thinkingKey(block) ?? ""))) {
        const { reasoning_details: _refused, ...rest } = message as JsonObject;
        return [rest as unknown as T];
      }
      if (!Array.isArray(content)) return [message];
      const kept = content.filter((block) => !this.refused.has(thinkingKey(block) ?? ""));
      return kept.length === content.length
        ? [message]
        : kept.length === 0
          ? []
          : [{ ...(message as JsonObject), content: kept } as unknown as T];
    });
  }

  /**
   * Reads a 400 answer to `body`. When the API refused a thinking block, every thinking block of that request is left out
   * from now on: the API takes no gap in the middle. When it refused the setting itself, the setting is no longer sent.
   * True when the next request will differ, so sending the call again can help.
   */
  learn(answer: string, body: JsonObject): boolean {
    if (answer.includes(REFUSED_BLOCK)) {
      const keys = (Array.isArray(body.messages) ? body.messages : []).flatMap((message) => {
        const content = isObject(message) ? message.content : undefined;
        return [...(Array.isArray(content) ? content : []), ...chatThinking(message)]
          .map(thinkingKey)
          .filter((key) => key !== undefined);
      });
      // Added again at the end, so the limit below forgets older blocks and never one of this request.
      for (const key of keys) this.refused.delete(key);
      for (const key of keys) this.refused.add(key);
      const limit = Math.max(REMEMBERED, new Set(keys).size);
      for (const key of this.refused)
        if (this.refused.size > limit) this.refused.delete(key);
        else break;
      return keys.length > 0;
    }
    if (!hasSetting(body) || !/block_binding|thinking-binding-controls/.test(answer)) return false;
    this.asks = false;
    return true;
  }
}

/**
 * The fetch a Chat Completions provider sends its calls with. Thinking the route refused is left out, and a call refused
 * for it is sent once more, as one of the retries the caller allows. Every other answer is returned as it came.
 */
export function refusedThinkingFallbackFetch(
  fetchImpl: typeof fetch,
  binding: ThinkingBinding,
): typeof fetch {
  const fallback = async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    if (typeof init?.body !== "string" || !init.body.includes('"reasoning_details"'))
      return fetchImpl(input, init);
    const text = init.body;
    const send = (): Promise<Response> => {
      if (!binding.knowsRefused) return fetchImpl(input, init);
      const body = JSON.parse(text) as JsonObject;
      const messages = binding.withoutRefused(body.messages as JsonValue[]);
      return fetchImpl(
        input,
        messages === body.messages
          ? init
          : { ...init, body: JSON.stringify({ ...body, messages }) },
      );
    };
    const response = await send();
    if (
      response.status !== 400 ||
      typeof response.clone !== "function" ||
      isOneKeyResendForbidden(response)
    )
      return response;
    const answer = await response
      .clone()
      .text()
      .catch(() => "");
    return binding.learn(answer, JSON.parse(text) as JsonObject) && takeModelResend()
      ? send()
      : response;
  };
  return fallback as typeof fetch;
}

/** The thinking a Chat Completions message carries next to its content. */
function chatThinking(message: JsonValue): JsonValue[] {
  return isObject(message) && Array.isArray(message.reasoning_details)
    ? message.reasoning_details
    : [];
}

function hasSetting(body: JsonObject): boolean {
  return isObject(body.thinking) && body.thinking.block_binding !== undefined;
}

/** What names a thinking block: a hash of its signature, which can be many KB, or of the data of a redacted one. Reads the Messages, the Bedrock Converse and the Chat Completions shape. */
function thinkingKey(block: JsonValue): string | undefined {
  if (!isObject(block)) return undefined;
  const converse = isObject(block.reasoningContent) ? block.reasoningContent : undefined;
  const text = isObject(converse?.reasoningText) ? converse.reasoningText : undefined;
  const key =
    block.type === "thinking"
      ? block.signature
      : block.type === "redacted_thinking" || block.type === "reasoning.encrypted"
        ? block.data
        : block.type === "reasoning.text"
          ? block.signature
          : (text?.signature ?? converse?.redactedContent);
  return typeof key === "string" && key !== ""
    ? createHash("sha256").update(key).digest("base64")
    : undefined;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
