import { AsyncLocalStorage } from "node:async_hooks";
import type { JsonValue } from "./types.js";

/**
 * `workflowInterrupt()`: a pause inside the tool a workflow tool step runs, as LangGraph's `interrupt()` pauses a node.
 * The step ends waiting (a `wait` with `interrupt: true`); a resume that answers its `resumeKey` in
 * `metadata.workflowResumes` runs the tool again from the top, and the same call returns the answer.
 */

/** Stable codes for a `workflowInterrupt()` call that cannot pause. */
export type WorkflowInterruptErrorCode = "outside_tool_step" | "interrupts_off";

const messages: Record<WorkflowInterruptErrorCode, string> = {
  outside_tool_step: "workflowInterrupt() runs only inside a tool that a workflow tool step calls; call it from that tool, or use waitStep() for a pause between steps.",
  interrupts_off: "workflowInterrupt() is turned off for this tool step (config.interrupts is false). Remove interrupts: false from this step's config to let it pause."
};

/** Thrown by `workflowInterrupt()` when the call cannot pause; a non-JSON payload throws a TypeError instead. */
export class WorkflowInterruptError extends Error {
  /** Why the call cannot pause. */
  readonly code: WorkflowInterruptErrorCode;
  /** The tool step whose `interrupts: false` refused the call. */
  readonly nodeId?: string;

  constructor(code: WorkflowInterruptErrorCode, nodeId?: string) {
    super(nodeId === undefined ? messages[code] : `${messages[code]} Step: ${nodeId}.`);
    this.name = "WorkflowInterruptError";
    this.code = code;
    if (nodeId !== undefined) this.nodeId = nodeId;
  }
}

/** The control-flow signal a pausing call throws; the workflow runner turns it into a waiting step. */
class WorkflowInterruptSignal extends Error {
  /** The claim id of the journal record the tool step's pause wrote, when it ran under a tool journal. */
  journalClaimId?: string;
  constructor(readonly resumeKey: string, readonly payload: JsonValue, readonly index: number, readonly answered: Record<string, JsonValue>) {
    super(`Workflow step paused at ${resumeKey}.`);
    this.name = "WorkflowInterruptSignal";
  }
}

interface InterruptScope {
  readonly nodeId: string;
  readonly keyPrefix: string;
  readonly enabled: boolean;
  readonly answer: (resumeKey: string) => JsonValue | undefined;
  next: number;
  /** The answers this execution's earlier calls returned, by resume key: the waiting step keeps them. */
  readonly answered: Record<string, JsonValue>;
  /** The first pause of this execution: the step waits even when the tool caught the signal. */
  paused?: WorkflowInterruptSignal;
}

const scopes = new AsyncLocalStorage<InterruptScope>();

/**
 * Pause the workflow tool step that runs this tool and ask for a value. The payload (JSON) is what the run's waiting
 * step shows as `input`. On the resume that answers it, the tool runs again and this call returns the answer. Calls
 * are numbered in the order they run: `<step id>:interrupt:0`, `:1`, and so on. In a loop the step id carries the pass of
 * each loop holding the step, outermost first: `<step id>#pass2:interrupt:0`, or `<step id>#pass1.2:interrupt:0` in nested loops.
 */
export function workflowInterrupt<Answer extends JsonValue = JsonValue>(payload: JsonValue): Answer {
  const scope = scopes.getStore();
  if (scope === undefined) throw new WorkflowInterruptError("outside_tool_step");
  if (!scope.enabled) throw new WorkflowInterruptError("interrupts_off", scope.nodeId);
  const problem = jsonProblem(payload, "$", 0);
  if (problem !== undefined) {
    throw new TypeError(`workflowInterrupt() takes a JSON payload (objects, arrays, strings, numbers, booleans or null); ${problem} Convert it first, for example a Date with toISOString().`);
  }
  const index = scope.next;
  scope.next += 1;
  const resumeKey = `${scope.keyPrefix}:interrupt:${index}`;
  const answer = scope.answer(resumeKey);
  if (answer !== undefined) {
    scope.answered[resumeKey] = answer;
    return answer as Answer;
  }
  const signal = new WorkflowInterruptSignal(resumeKey, structuredClone(payload), index, { ...scope.answered });
  scope.paused ??= signal;
  throw signal;
}

/** Whether `error` is the signal of a pausing `workflowInterrupt()` call: code that catches errors rethrows it. */
export function isWorkflowInterrupt(error: unknown): boolean {
  return error instanceof WorkflowInterruptSignal;
}

/** Records on a pausing signal the claim id of the journal record that holds its pause. */
export function setWorkflowInterruptClaim(error: unknown, claimId: string): void {
  if (error instanceof WorkflowInterruptSignal) error.journalClaimId = claimId;
}

/** The pause a tool step's error carries, if it is one. */
export function workflowInterruptOf(error: unknown): {
  readonly resumeKey: string; readonly payload: JsonValue; readonly index: number; readonly answered: Record<string, JsonValue>;
  readonly journalClaimId?: string
} | undefined {
  return error instanceof WorkflowInterruptSignal
    ? {
      resumeKey: error.resumeKey, payload: error.payload, index: error.index, answered: error.answered,
      ...(error.journalClaimId === undefined ? {} : { journalClaimId: error.journalClaimId })
    } : undefined;
}

/**
 * Runs one execution of a tool step with its own call counter. A pause rethrows its signal after the tool settles,
 * also when the tool registry turned the throw into a failed result or the tool caught it.
 */
export async function runWithWorkflowInterrupts<T>(
  scope: { readonly nodeId: string; readonly keyPrefix: string; readonly enabled: boolean; readonly answer: (resumeKey: string) => JsonValue | undefined },
  run: () => Promise<T>
): Promise<T> {
  const active: InterruptScope = { ...scope, next: 0, answered: {} };
  let result: T;
  try {
    result = await scopes.run(active, run);
  } catch (error) {
    throw active.paused ?? error;
  }
  if (active.paused !== undefined) throw active.paused;
  return result;
}

/** The first value that is not plain JSON, as "<path> is a <type>.", or undefined when the whole value is. */
function jsonProblem(value: unknown, path: string, depth: number): string | undefined {
  if (depth > 64) return `${path} is nested deeper than 64 levels.`;
  if (value === null || typeof value === "string" || typeof value === "boolean") return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? undefined : `${path} is ${String(value)}, which JSON cannot hold.`;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = jsonProblem(value[index], `${path}[${index}]`, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (typeof value !== "object") return `${path} is ${value === undefined ? "undefined" : `a ${typeof value}`}.`;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    const name = typeof (value as { constructor?: { name?: unknown } }).constructor?.name === "string" ? (value as { constructor: { name: string } }).constructor.name : "class instance";
    return `${path} is a ${name}.`;
  }
  for (const key of Object.keys(value)) {
    const found = jsonProblem((value as Record<string, unknown>)[key], /^[A-Za-z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`, depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
}
