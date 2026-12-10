// A tool that must pause the run in the middle of its own call (an upstream server asked a question only a person can
// answer) throws a ToolSuspension. With a durable tool journal, the runtime settles the call's journal claim as failed with
// `metadata.toolSuspension` = the tool's state, checkpoints the pending tool turn as an approval suspension does, and
// rethrows `reason` out of `run()`. When the run resumes, that call runs again with the state as `context.suspended`, so the
// tool continues its call instead of starting it over. The registry never retries it or turns it into a tool error.
import type { JsonObject } from "./types.js";

/** Thrown by a tool body to pause the run durably in the middle of its call; see this module's header. */
export class ToolSuspension extends Error {
  /**
   * @param state What the tool needs to continue its call; journaled, and handed back as `context.suspended`.
   * @param reason The error `run()` throws in its place (a managed run's approval suspension).
   */
  constructor(readonly state: JsonObject, readonly reason: Error) {
    super(reason.message);
    this.name = "ToolSuspension";
  }
}

/** Whether a thrown value is a {@link ToolSuspension}. */
export function isToolSuspension(value: unknown): value is ToolSuspension {
  return value instanceof ToolSuspension;
}

const SUSPENDABLE = Symbol.for("omega.tool.suspendable");

/**
 * Declares that a tool may pause the run with a {@link ToolSuspension}. Only such a tool's suspension is journaled and
 * resumed; any other tool's ToolSuspension is an ordinary failure, and a journal record cannot make it resume past its
 * approval. Returns the same tool, marked.
 */
export function suspendableTool<T extends object>(tool: T): T {
  Object.defineProperty(tool, SUSPENDABLE, { value: true, enumerable: true });
  return tool;
}

/** Whether a tool declared with {@link suspendableTool} that it may pause the run. */
export function isSuspendableTool(tool: object | undefined): boolean {
  return tool !== undefined && Object.hasOwn(tool, SUSPENDABLE) && (tool as Record<symbol, unknown>)[SUSPENDABLE] === true;
}
