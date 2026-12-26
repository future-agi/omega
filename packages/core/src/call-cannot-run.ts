/**
 * A call that cannot work whatever anybody answers. A yes that does nothing is worse than no question, so such a call is not
 * asked about: it ends with the tool's own error at once. A host's gate says so with the posture below, and a tool of Omega's
 * own can say it by the arguments alone.
 */
import { declaredField } from "./declared-field.js";
import type { JsonObject, ToolApprovalDecision, ToolDefinition } from "./types.js";

/** The posture of such a decision: its reason is the tool's own error. */
export const CALL_ERROR = "call-error";

export function isCallError(decision: ToolApprovalDecision): boolean {
  const metadata = declaredField(decision, "metadata");
  return metadata != null && declaredField(metadata, "posture") === CALL_ERROR;
}

/** What such a call ends with: an error that the tool throws, or a value with the error in it that the tool returns. */
export interface CannotRun {
  readonly error: string;
  readonly returned?: JsonObject;
}
/** What a call with these arguments ends with when it cannot work, or undefined when it may. */
export type LookAtArguments = (args: JsonObject) => CannotRun | undefined;

// It stands on the tool's own `execute`, under a symbol key, and not on the tool: a host that puts an `execute` of its own
// around the tool decides itself what it runs, so its calls are asked about.
const LOOK: unique symbol = Symbol("omega.lookAtArguments");

/** Lets `execute` of a tool of Omega's own say what a call ends with, before anybody is asked about it. */
export function lookBeforeAsking(execute: ToolDefinition["execute"], look: LookAtArguments): void {
  Object.defineProperty(execute, LOOK, { value: look });
}

function lookOf(tool: ToolDefinition | undefined): LookAtArguments | undefined {
  const execute: unknown = tool === undefined ? undefined : declaredField(tool, "execute");
  return typeof execute === "function" && Object.hasOwn(execute, LOOK)
    ? (execute as unknown as { readonly [LOOK]: LookAtArguments })[LOOK]
    : undefined;
}

/** `wrapped`, whose `execute` runs the one of `tool`: what the tool says about a call holds for it as well. */
export function withLookOf(tool: ToolDefinition, wrapped: ToolDefinition): ToolDefinition {
  const look = lookOf(tool);
  if (look !== undefined) lookBeforeAsking(wrapped.execute, look);
  return wrapped;
}

/** The refusal of a call before anybody is asked, or undefined when it has to be asked about. */
export function refusedByArguments(
  tool: ToolDefinition | undefined,
  args: JsonObject,
): ToolApprovalDecision | undefined {
  try {
    const cannot = lookOf(tool)?.(args);
    if (cannot === undefined) return undefined;
    const { error, returned } = cannot;
    return {
      approved: false,
      reason: error,
      metadata: { posture: CALL_ERROR, ...(returned === undefined ? {} : { returned }) },
    };
  } catch {
    return undefined; // What cannot be said for certain is asked about.
  }
}
