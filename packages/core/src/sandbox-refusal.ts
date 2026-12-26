import type { ToolResult } from "./types.js";

const refusals = new WeakSet<object>();

/**
 * @internal An error with which the sandbox keeps a call from a path: a rule refused it, nothing was tried. `raised`: the
 * refusal that a tool says in its own words; what the host says about it to the model goes along.
 */
export function sandboxRefusal(message: string, raised?: unknown): Error {
  const error = new Error(message);
  refusals.add(error);
  const forModel =
    raised instanceof Error ? Object.getOwnPropertyDescriptor(raised, "reasonForModel") : undefined;
  if (forModel !== undefined) Object.defineProperty(error, "reasonForModel", forModel);
  return error;
}

/** Stands on the failed result of a refused call. A copy of the result takes a symbol key along, and JSON never holds it. */
const REFUSED = Symbol("omega.sandbox-refusal");
interface Refused {
  /** The error of the result when it was marked. */
  readonly error: string | undefined;
  readonly reasonForModel?: string;
}

/** @internal Marks `result`, which a call ended with that threw `error`, when the sandbox refused that call. */
export function markRefusedResult(result: ToolResult, error: unknown): void {
  if (typeof error !== "object" || error === null || !refusals.has(error)) return;
  const words: unknown = Object.getOwnPropertyDescriptor(error, "reasonForModel")?.value;
  const mark: Refused = {
    error: result.error,
    ...(typeof words === "string" ? { reasonForModel: words } : {}),
  };
  Object.defineProperty(result, REFUSED, { value: mark, enumerable: true });
}

const markOf = (result: ToolResult): Refused | undefined =>
  Object.getOwnPropertyDescriptor(result, REFUSED)?.value as Refused | undefined;

/** @internal Whether the sandbox refused the call that ended with this result. */
export const wasRefusedBySandbox = (result: ToolResult): boolean =>
  !result.ok && markOf(result) !== undefined;

/** @internal The words in which the host says the refusal to the model, while the result still has the error of the refusal. */
export function refusalForModel(result: ToolResult): string | undefined {
  const mark = markOf(result);
  return mark !== undefined && !result.ok && result.error === mark.error
    ? mark.reasonForModel
    : undefined;
}
