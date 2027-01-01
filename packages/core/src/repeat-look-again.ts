/**
 * The repeat guard's answer to a repeated call says that nothing changed since the call before. For Omega's own reading
 * tools (the workspace searches, the status tools) only a new look can tell: another program can change a file between
 * two calls. So such a tool runs again, and the short answer is given only when it returned the same. A tool of the
 * host's own that sets `repeatPolicy` is not run again: that is what its author asked for.
 */
import { createHash } from "node:crypto";
import { builtInToolCallName } from "./built-in-tool-identity.js";
import { ownField, ownJsonCopy } from "./own-fields.js";
import { isOrUndetermined, toolAnnotation } from "./tool-annotation-reads.js";
import type { JsonValue, Message, ToolCall, ToolDefinition } from "./types.js";

/** Whether a repeated call `name` of `tool` runs again before it is answered: it is one of Omega's own tools. */
export function looksAgainOnRepeat(tool: ToolDefinition | undefined, name: string): boolean {
  return (
    tool !== undefined &&
    builtInToolCallName({ toolName: name, annotations: ownField(tool, "annotations") }) !==
      undefined
  );
}

/**
 * A digest of what a tool returned, the same for two results that say the same: how long the call took (`elapsedMs`)
 * and the order of the found `paths` do not count. A parallel search finds the same files in another order each time.
 */
export function repeatedContentDigest(content: JsonValue): string {
  const same = (key: string, value: unknown): unknown =>
    key === "elapsedMs"
      ? undefined
      : key === "paths" && Array.isArray(value)
        ? Array.from(value).sort() // the copy below has no iterator to spread
        : value;
  return createHash("sha256")
    .update(JSON.stringify(ownJsonCopy(content), same) ?? "")
    .digest("base64");
}

/**
 * Whether the model can still read what the call `callId` returned: `sent`, the messages of the last request that went
 * out, hold that result with its `text`. A long run's request leaves out the oldest results, and a compaction or a
 * fresh start takes them away; the short answer sends the model back to the result, so without it the new one is given
 * in full. The text is compared, too, because some models use the same call ids again.
 */
export function modelStillHasResult(
  sent: readonly Message[],
  callId: string,
  text: Message["content"] | undefined,
): boolean {
  return sent.some(
    (message) =>
      message.role === "tool" &&
      ownField(message, "toolCallId") === callId &&
      message.content === text,
  );
}

/** What {@link repeatPolicyNeedsOrder} asks about the calls of a turn. */
export interface TurnCallReads {
  readonly toolNamed: (name: string) => ToolDefinition | undefined;
  /** The same for two calls that are exact repeats. */
  readonly keyOf: (call: ToolCall) => string;
  /** Whether the tool lets this call join a batch. */
  readonly isConcurrencySafe: (tool: ToolDefinition | undefined, call: ToolCall) => boolean;
}

/** For the calls of one turn: which repeat an earlier one exactly, and whether one may change state in a batch. */
const turnOrders = new WeakMap<
  readonly ToolCall[],
  { readonly repeats: ReadonlySet<ToolCall>; readonly hasBatchedChange: boolean }
>();

/**
 * Whether a call must wait for its siblings because of its tool's `repeatPolicy`. Every call of such a tool runs alone,
 * except for Omega's own tools that look again on a repeat: their reads do not see each other, so only an exact repeat
 * waits for the call it repeats. They stay in order too beside a call that may change state in the same batch: the
 * result would be kept as if it were read after the change.
 */
export function repeatPolicyNeedsOrder(
  tool: ToolDefinition | undefined,
  call: ToolCall,
  turnCalls: readonly ToolCall[],
  { toolNamed, keyOf, isConcurrencySafe }: TurnCallReads,
): boolean {
  if (!isOrUndetermined(toolAnnotation(tool, "repeatPolicy"), "reuse-until-mutation")) return false;
  if (!looksAgainOnRepeat(tool, call.name) || toolAnnotation(tool, "readOnly") !== true)
    return true;
  let order = turnOrders.get(turnCalls);
  if (order === undefined) {
    const seen = new Set<string>();
    const repeats = new Set<ToolCall>();
    let hasBatchedChange = false;
    for (const sibling of turnCalls) {
      const key = keyOf(sibling);
      if (seen.has(key)) repeats.add(sibling);
      seen.add(key);
      const siblingTool = toolNamed(sibling.name);
      hasBatchedChange ||=
        toolAnnotation(siblingTool, "readOnly") !== true && isConcurrencySafe(siblingTool, sibling);
    }
    order = { repeats, hasBatchedChange };
    turnOrders.set(turnCalls, order);
  }
  return order.hasBatchedChange || order.repeats.has(call);
}
