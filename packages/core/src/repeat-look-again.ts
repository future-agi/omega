/**
 * The repeat guard's answer to a repeated call says that nothing changed since the call before. For Omega's own reading
 * tools (the workspace searches, the status tools) only a new look can tell: another program can change a file between
 * two calls. So such a tool runs again, and the short answer is given only when it returned the same. A tool of the
 * host's own that sets `repeatPolicy` is not run again: that is what its author asked for.
 */
import { createHash } from "node:crypto";
import { builtInToolCallName } from "./built-in-tool-identity.js";
import { ownField, ownJsonCopy } from "./own-fields.js";
import type { JsonValue, Message, ToolDefinition } from "./types.js";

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
