/**
 * A tool body is ordinary code: it may return nothing, or a value JSON cannot hold. The run records and sends every
 * result as JSON, so such a result is settled here, after the hooks and before the journal and the model. Until now it
 * ended the whole run after the tool had done its work. Internal: not exported from the package index.
 */

import { maskedErrorText } from "./known-value-error-text.js";
import { heldMetadataField } from "./tool-annotation-reads.js";
import type { JsonValue, ToolResult } from "./types.js";

/**
 * The result as given when JSON can write it. A tool that returned nothing gives `null`. A value JSON cannot write (a
 * BigInt, an object that contains itself) is a failed result that says the tool ran, so the model does not call it again,
 * or, for a result a middleware gave in its place, that it did not.
 */
export function jsonToolResult(result: ToolResult): ToolResult {
  if (!result.ok || typeof result.content === "string") return result;
  let text: string | undefined;
  try {
    text = JSON.stringify(result.content);
  } catch (error) {
    const why = reason(error);
    return {
      ...result,
      ok: false,
      content: null,
      error:
        (heldMetadataField(result, "toolExecuted") === false
          ? `Tool ${result.name} did not run, and the result a middleware gave in its place cannot be written as JSON: ${why} In the middleware`
          : `Tool ${result.name} ran to its end, but its result cannot be written as JSON: ${why} Do not call it again for the same work. In the tool`) +
        ", return plain JSON values, for example String(value) for a BigInt.",
    };
  }
  return text === undefined ? { ...result, content: null } : result;
}

/** What a tool's `projectResultForModel` returned, `null` for nothing. Throws for a value JSON cannot write. */
export function jsonProjection(value: JsonValue): JsonValue {
  try {
    return JSON.stringify(value) === undefined ? null : value;
  } catch (error) {
    throw new TypeError(`its value cannot be written as JSON: ${reason(error)}`);
  }
}

function reason(error: unknown): string {
  return maskedErrorText(error).split("\n", 1)[0]!.replace(/\.?$/, ".");
}

/** Whether two values are written as different JSON. A value JSON cannot write differs from every other value. */
export function jsonDiffers(left: unknown, right: unknown): boolean {
  if (left === right) return false;
  try {
    return JSON.stringify(left) !== JSON.stringify(right);
  } catch {
    return true;
  }
}
