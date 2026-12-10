import { estimateContextTokens, estimateMessageTokens, estimatePromptOverheadTokens } from "./context-budget.js";
import { ownField } from "./own-fields.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import type { Message } from "./types.js";

/** Options for request-only tool-result clearing, without model calls or a hard context cap. */
export interface ClearToolResultsMiddlewareOptions {
  /** Clear older results when estimated message plus tool-schema tokens exceed this nonnegative safe integer. */
  readonly triggerTokens: number;
  /** Number of newest tool-result messages kept intact, including excluded tools' results. Defaults to 3. */
  readonly keepLastResults?: number;
  /** Tool names whose results stay intact; resolved from the originating assistant call when available. */
  readonly excludeTools?: readonly string[];
  /** Replacement body. Defaults to `[cleared: tool result removed to save context]`. */
  readonly placeholder?: string;
  /**
   * When clearing runs, clear eligible older results oldest first only until at least this many estimated tokens
   * are reclaimed (argument savings from `clearToolInputs` count). A nonnegative safe integer; 0, the default,
   * clears every eligible older result. If fewer tokens are clearable, every eligible result is cleared.
   */
  readonly clearAtLeastTokens?: number;
  /**
   * Also replace the arguments of each cleared result's originating assistant tool call with `{}`, keeping the call's
   * id, name and provider data, on a new assistant message. Defaults to false.
   */
  readonly clearToolInputs?: boolean;
}

/** Metadata key on a result cleared under `clearAtLeastTokens`, recording what it reclaimed so a later pass stops at the same point. */
const CLEARED_KEY = "contextEditing";

/**
 * Clear only older tool-result bodies on a detached message copy of an over-trigger request.
 * Result identities and ordering stay intact; call arguments stay unless `clearToolInputs` is set; the saved
 * transcript is not edited. Multimodal bodies become one text part. Recent and excluded results can still exceed
 * the trigger. No model is called, and applying the middleware repeatedly is idempotent.
 */
export function clearToolResultsMiddleware(options: ClearToolResultsMiddlewareOptions): RuntimeMiddleware {
  const trigger = options.triggerTokens;
  const keep = options.keepLastResults ?? 3;
  if (!Number.isSafeInteger(trigger) || trigger < 0 || !Number.isSafeInteger(keep) || keep < 0) {
    throw new RangeError("triggerTokens and keepLastResults must be nonnegative safe integers");
  }
  const atLeastOption: unknown = ownField(options, "clearAtLeastTokens");
  const clearAtLeast = atLeastOption === undefined ? 0 : atLeastOption;
  if (typeof clearAtLeast !== "number" || !Number.isSafeInteger(clearAtLeast) || clearAtLeast < 0) {
    throw new RangeError("clearAtLeastTokens must be a nonnegative safe integer");
  }
  const inputsOption: unknown = ownField(options, "clearToolInputs");
  const clearInputs = inputsOption === undefined ? false : inputsOption;
  if (typeof clearInputs !== "boolean") throw new TypeError("clearToolInputs must be a boolean");
  const excluded = new Set(options.excludeTools ?? []);
  const placeholder = options.placeholder ?? "[cleared: tool result removed to save context]";
  const stopEarly = clearAtLeast > 0;
  return {
    name: "clear-tool-results",
    beforeModel(request) {
      const tokens = estimateContextTokens(request.messages) + estimatePromptOverheadTokens({ tools: request.tools });
      if (tokens <= trigger) return request;
      // No clone: untouched messages keep their identity (provider secret masking tracks protected parts
      // by identity); only cleared tool results and, with clearToolInputs, their originating assistant
      // messages become new objects. Tool messages are protected by role; a rebuilt assistant message keeps
      // its content array (and so any part-level marks) and only has argument values removed.
      const messages = request.messages;
      const owners = new Map<string, { readonly name: string; readonly index: number }>();
      let resultCount = 0;
      for (const message of messages) {
        if (message.role === "tool") resultCount++;
      }
      const replaced = new Map<number, Message>();
      let resultIndex = 0;
      let reclaimed = 0;
      for (let index = 0; index < messages.length; index++) {
        if (stopEarly && reclaimed >= clearAtLeast) break;
        const message = messages[index]!;
        if (message.role === "assistant") {
          for (const call of message.toolCalls ?? []) owners.set(call.id, { name: call.name, index });
        }
        if (message.role !== "tool") continue;
        const callId = message.toolCallId ?? message.name ?? "";
        const owner = owners.get(callId);
        const toolName = owner?.name ?? message.name;
        const recent = resultIndex++ >= resultCount - keep;
        if (recent || (toolName !== undefined && excluded.has(toolName))) continue;
        if (stopEarly && isPlaceholder(message, placeholder)) {
          // Already cleared: count what an earlier pass recorded (0 when unknown) and leave it as it is.
          reclaimed += recordedReclaim(message);
          continue;
        }
        const cleared: Message = {
          ...message,
          content: typeof message.content === "string" ? placeholder : [{ type: "text" as const, text: placeholder }]
        };
        let delta = estimateMessageTokens(message) - estimateMessageTokens(cleared);
        if (clearInputs && owner !== undefined) {
          const current = replaced.get(owner.index) ?? messages[owner.index]!;
          const rebuilt = withoutCallArguments(current, callId);
          if (rebuilt !== current) {
            delta += estimateMessageTokens(current) - estimateMessageTokens(rebuilt);
            replaced.set(owner.index, rebuilt);
          }
        }
        replaced.set(index, stopEarly
          ? { ...cleared, metadata: { ...message.metadata, [CLEARED_KEY]: { cleared: true, reclaimedTokens: delta } } }
          : cleared);
        reclaimed += delta;
      }
      return { ...request, messages: messages.map((message, index) => replaced.get(index) ?? message) };
    }
  };
}

function isPlaceholder(message: Message, placeholder: string): boolean {
  const content = message.content;
  if (typeof content === "string") return content === placeholder;
  const part = content.length === 1 ? content[0] : undefined;
  return part !== undefined && part.type === "text" && part.text === placeholder;
}

function recordedReclaim(message: Message): number {
  const entry = message.metadata === undefined ? undefined : ownField(message.metadata, CLEARED_KEY);
  if (entry === null || entry === undefined || typeof entry !== "object" || Array.isArray(entry)) return 0;
  const tokens = ownField(entry, "reclaimedTokens");
  return typeof tokens === "number" && Number.isFinite(tokens) ? tokens : 0;
}

/** A new assistant message whose call `callId` has `{}` arguments; the same message when nothing changes. */
function withoutCallArguments(message: Message, callId: string): Message {
  const calls = message.toolCalls;
  if (calls === undefined) return message;
  let changed = false;
  const next = calls.map((call) => {
    if (call.id !== callId || Object.keys(call.arguments).length === 0) return call;
    changed = true;
    return { ...call, arguments: {} };
  });
  return changed ? { ...message, toolCalls: next } : message;
}
