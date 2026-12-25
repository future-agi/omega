/** outside-file-write.ts: the write of a file outside the open folder, once a person said yes to it (outside-file-yes.ts). */
import type { JsonObject, JsonValue, RuntimeMiddleware, ToolResult } from "@omega/core";
import { ownField } from "../own-fields.js";
import { asksAsLane } from "./lane-approval-origin.js";
import { whyNot } from "./outside-file-yes.js";
import { OUTSIDE_FILE, type OutsideFiles } from "./outside-files.js";
import { insideBackgroundLane } from "./reduced-run-stop.js";

/**
 * Runs the write that a person allowed, in place of the file tool. It stands next to the tool, behind the record of
 * /undo. The result has no text of the file: nothing of what was there, and nothing of what is near the change.
 */
export function outsideFileMiddleware(answers: () => OutsideFiles): RuntimeMiddleware {
  return {
    name: "chat-outside-file",
    editsArguments: false,
    async wrapToolExecution(call, next): Promise<ToolResult> {
      const write =
        insideBackgroundLane() || asksAsLane() ? undefined : answers().take(call.id, call);
      if (write === undefined) return await next();
      const result = (ok: boolean, content: Record<string, JsonValue>): ToolResult => ({
        id: call.id,
        name: call.name,
        ok,
        content: { ok, [OUTSIDE_FILE]: true, ...content },
        ...(typeof content["error"] === "string" ? { error: content["error"] } : {}),
      });
      const named = String(ownField(call.arguments as JsonObject, "path"));
      try {
        const { created, added, removed } = write();
        return result(true, {
          path: named,
          change: created ? "new file" : "changed",
          linesAdded: added,
          linesRemoved: removed,
          note: "This file lies outside the open folder, so its text is not shown to you.",
        });
      } catch (error) {
        return result(false, { path: named, error: `Nothing was written: ${whyNot(error)}.` });
      }
    },
  };
}
