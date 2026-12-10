/**
 * The edit a fork makes and the decisions it keeps: one concern, pure. A patch is RFC 6902 `replace`, `add` or `remove`
 * with a JSON Pointer INSIDE one node's output (`path: ""` replaces the whole output). The run input a fork or replay
 * resumes with is the parent's input with every control bag removed, then only the decisions of approval, wait and
 * handoff gates that finished at or before the fork's checkpoint put back: a decision made later in the parent is never
 * inherited, so that gate asks again.
 */
import type { AgentWorkflow, AgentWorkflowNode, AgentWorkflowRunInput } from "./workflow.js";
import type { ContentPart, JsonObject, JsonValue } from "./types.js";
import { ownField } from "./own-fields.js";

/** One add, replace or remove operation addressed inside a completed node's JSON output. */
export interface WorkflowForkPatchOperation {
  /** The node whose output the operation edits. */
  readonly nodeId: string;
  readonly op: "replace" | "add" | "remove";
  /** A JSON Pointer inside the node's output; `""` is the whole output (only `replace`). */
  readonly path: string;
  /** The new value for `replace` and `add`. */
  readonly value?: JsonValue;
}

/** One reducer contribution to a declared shared channel, not a replacement of its aggregate. */
export interface WorkflowForkStatePatchOperation {
  readonly channel: string;
  readonly update: JsonValue;
}

/** Additive patch envelope; the legacy node-operation array remains supported unchanged. */
export interface WorkflowForkPatch {
  readonly nodes?: readonly WorkflowForkPatchOperation[];
  /** Applied in list order; repeated channels contribute more than once. */
  readonly state?: readonly WorkflowForkStatePatchOperation[];
}

/** A decision a fork or replay keeps (its gate finished at or before the checkpoint) or drops (it will ask again). */
export interface WorkflowForkDecision {
  /** The gate's node; null for a key no node of the workflow names. */
  readonly nodeId: string | null;
  readonly bag: "workflowApprovals" | "workflowResumes";
  readonly key: string;
}

/** The metadata keys that carry decisions or a claim; a fork's input never copies them from the parent. */
export const WORKFLOW_FORK_CONTROL_KEYS = ["workflowApprovals", "workflowResumes", "workflowRunClaim"] as const;

/** Applies the operations to a copy of `output`; returns undefined when a pointer does not resolve. */
export function applyWorkflowOutputPatch(
  output: JsonValue | ContentPart[] | undefined, ops: readonly WorkflowForkPatchOperation[]
): { readonly value: JsonValue } | { readonly invalid: WorkflowForkPatchOperation } {
  let value = JSON.parse(JSON.stringify(output ?? null)) as JsonValue;
  for (const op of ops) {
    const next = applyOne(value, op);
    if (next === undefined) return { invalid: op };
    value = next.value;
  }
  return { value };
}

function applyOne(root: JsonValue, op: WorkflowForkPatchOperation): { readonly value: JsonValue } | undefined {
  const path = ownField(op, "path"), kind = ownField(op, "op"), value = ownField(op, "value");
  if (path === "") return kind === "replace" && value !== undefined ? { value: clone(value) } : undefined;
  if (typeof path !== "string" || (kind !== "replace" && kind !== "add" && kind !== "remove")) return undefined;
  const tokens = pointerTokens(path);
  if (tokens === undefined) return undefined;
  let parent: JsonValue = root;
  for (const token of tokens.slice(0, -1)) {
    const child = childOf(parent, token);
    if (child === undefined) return undefined;
    parent = child;
  }
  const last = tokens.at(-1)!;
  if (Array.isArray(parent)) {
    const index = last === "-" && kind === "add" ? parent.length : arrayIndex(last);
    if (index === undefined || index > parent.length || (kind !== "add" && index >= parent.length)) return undefined;
    if (kind === "remove") parent.splice(index, 1);
    else if (value === undefined) return undefined;
    else if (kind === "add") parent.splice(index, 0, clone(value));
    else parent[index] = clone(value);
    return { value: root };
  }
  if (!isObject(parent)) return undefined;
  const present = Object.hasOwn(parent, last);
  if (kind === "remove") {
    if (!present) return undefined;
    delete parent[last];
    return { value: root };
  }
  if (value === undefined || (kind === "replace" && !present)) return undefined;
  parent[last] = clone(value);
  return { value: root };
}

/** Whether a JSON Pointer names `__proto__` anywhere: assigning it would set an object's prototype, not add a field. */
export function workflowPointerIsReserved(path: string): boolean {
  return path.startsWith("/") && path.slice(1).split("/").some((token) => token.replace(/~1/g, "/").replace(/~0/g, "~") === "__proto__");
}

// `__proto__` is refused (no output can hold it as a field). Other names are own properties only: `constructor` or
// `toString` resolve when the output has that field (`Object.hasOwn`), and `add` creates it as a plain field.
function pointerTokens(path: string): string[] | undefined {
  if (!path.startsWith("/") || workflowPointerIsReserved(path)) return undefined;
  return path.slice(1).split("/").map((token) => token.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function childOf(value: JsonValue, token: string): JsonValue | undefined {
  if (Array.isArray(value)) {
    const index = arrayIndex(token);
    return index === undefined ? undefined : value[index];
  }
  return isObject(value) && Object.hasOwn(value, token) ? value[token] : undefined;
}

function arrayIndex(token: string): number | undefined {
  return /^(0|[1-9][0-9]*)$/.test(token) ? Number(token) : undefined;
}

/**
 * The run input a fork or replay resumes with: the parent's, with its control bags removed and only the decisions of
 * gates in `finished` (nodes completed at or before the checkpoint) put back. Every other decision is dropped; it is
 * listed when its gate will run again (a decision for a child of a finished `workflow` step is not needed and not listed).
 */
export function rebuildWorkflowForkInput(
  workflow: AgentWorkflow, parent: AgentWorkflowRunInput, finished: ReadonlySet<string>
): { readonly input: AgentWorkflowRunInput; readonly inherited: WorkflowForkDecision[]; readonly dropped: WorkflowForkDecision[] } {
  const { signal: _signal, ...rest } = parent;
  const parentMetadata = ownField(parent, "metadata");
  const metadata: JsonObject = { ...(parentMetadata ?? {}) };
  for (const key of WORKFLOW_FORK_CONTROL_KEYS) delete metadata[key];
  const inherited: WorkflowForkDecision[] = [];
  const dropped: WorkflowForkDecision[] = [];
  const kept: Record<"workflowApprovals" | "workflowResumes", JsonObject> = { workflowApprovals: {}, workflowResumes: {} };
  for (const bag of ["workflowApprovals", "workflowResumes"] as const) {
    const decisions = parentMetadata === undefined ? undefined : ownField(parentMetadata, bag);
    if (!isObject(decisions)) continue;
    for (const [key, value] of Object.entries(decisions)) {
      const nodeId = gateOf(workflow, bag, key);
      const scope = key.includes("/") ? key.slice(0, key.indexOf("/")) : undefined;
      if (nodeId !== null && finished.has(nodeId) && scope === undefined) {
        kept[bag][key] = value;
        inherited.push({ nodeId, bag, key });
      } else if (!(scope !== undefined && finished.has(scope))) {
        dropped.push({ nodeId: nodeId ?? (scope !== undefined && nodeById(workflow, scope) !== undefined ? scope : null), bag, key });
      }
    }
  }
  for (const bag of ["workflowApprovals", "workflowResumes"] as const) if (Object.keys(kept[bag]).length > 0) metadata[bag] = kept[bag];
  const input: AgentWorkflowRunInput = { ...rest, ...(Object.keys(metadata).length > 0 || parentMetadata !== undefined ? { metadata } : {}) };
  return { input, inherited, dropped };
}

/** The node a decision key answers: an approval's `approvalId` (or id), a wait's `resumeKey` (or id), a handoff edge's target. */
function gateOf(workflow: AgentWorkflow, bag: "workflowApprovals" | "workflowResumes", key: string): string | null {
  if (bag === "workflowApprovals" && key.startsWith("handoff:")) {
    return workflow.edges.find((edge) => `handoff:${edge.id}` === key)?.target ?? null;
  }
  const kind = bag === "workflowApprovals" ? "approval" : "wait";
  const configKey = bag === "workflowApprovals" ? "approvalId" : "resumeKey";
  const node = workflow.nodes.find((item) => item.kind === kind && (item.id === key || configText(item, configKey) === key));
  return node?.id ?? null;
}

function nodeById(workflow: AgentWorkflow, id: string): AgentWorkflowNode | undefined {
  return workflow.nodes.find((node) => node.id === id);
}

function configText(node: AgentWorkflowNode, key: string): string | undefined {
  const config = ownField(node, "config");
  const value = config === undefined ? undefined : ownField(config, key);
  return typeof value === "string" ? value : undefined;
}

function clone(value: JsonValue): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
