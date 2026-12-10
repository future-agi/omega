import { AsyncLocalStorage } from "node:async_hooks";

/**
 * Internal: marks the child run an agent tool starts for its parent's subagent model. Only agent-as-tool sets it,
 * never run metadata or input; the child's first runtime run whose requested model is the scope's model takes it once
 * and records its model selection with source `"subagent"`.
 */
interface SubagentModelScope {
  readonly effective: string;
  taken: boolean;
}

const subagentModelScope = new AsyncLocalStorage<SubagentModelScope>();

/** Runs `work` (the child run of an agent tool) as the subagent child of a run whose subagents use `effective`. */
export function runAsSubagentChild<T>(effective: string, work: () => T): T {
  return subagentModelScope.run({ effective, taken: false }, work);
}

/** `true` once for the subagent child run whose requested model is the scope's model; `false` for every other run. */
export function takeSubagentChildScope(requestedModel: string | undefined): boolean {
  const scope = subagentModelScope.getStore();
  if (scope === undefined || scope.taken || requestedModel === undefined || scope.effective !== requestedModel) return false;
  scope.taken = true;
  return true;
}

interface SubagentModelFailure {
  readonly model: string;
  readonly registration: "child-app" | "tool-providers";
}

// Module-private identity: only agent-as-tool registers an error here, so a tool cannot copy its way past the registry's masking.
const subagentModelRefusals = new WeakMap<object, SubagentModelFailure>();

/** Marks the typed error an agent tool raises when its child lacks the selected model, and returns it. */
export function markSubagentModelRefusal<T extends object>(error: T, failure: SubagentModelFailure): T {
  subagentModelRefusals.set(error, failure);
  return error;
}

/** The missing model and where to register it, only for an error raised by an agent tool for its child. */
export function subagentModelRefusalOf(error: unknown): SubagentModelFailure | undefined {
  return typeof error === "object" && error !== null ? subagentModelRefusals.get(error) : undefined;
}

/** `true` for an error {@link markSubagentModelRefusal} marked that refused `model`; `false` for every other value or model. */
export function isSubagentModelRefusal(error: unknown, model: string | undefined): boolean {
  return model !== undefined && subagentModelRefusalOf(error)?.model === model;
}
