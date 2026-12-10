/**
 * A structural fingerprint of a workflow graph, stamped on every checkpoint, so a resume under a different graph is
 * refused instead of silently skipping or re-meaning steps that already finished. The logic lives here, not in
 * workflow.ts, which the docs cite by line number.
 */
import { canonicalJson, sha256Hex } from "./canonical-json.js";
import { ownField } from "./own-fields.js";
import type { JsonObject, JsonValue } from "./types.js";
import type { AgentWorkflow, AgentWorkflowCheckpoint, AgentWorkflowEdge, AgentWorkflowNode } from "./workflow.js";
import { isWorkflowShape, MAX_WORKFLOW_NESTING_DEPTH } from "./workflow-shape.js";

/** The hash of the parts of a graph that decide what a resume runs; `undefined` when the graph is not JSON-like (a cycle, a BigInt). */
export function workflowGraphFingerprint(workflow: AgentWorkflow): string | undefined {
  try {
    return sha256Hex(canonicalJson({ v: 1, ...graphShape(workflow, 0) }));
  } catch {
    return undefined;
  }
}

/** `{}`, or `{ graphFingerprint }` for spreading into a checkpoint or its state. */
export function graphFingerprintField(workflow: AgentWorkflow): { readonly graphFingerprint?: string } {
  const graphFingerprint = workflowGraphFingerprint(workflow);
  return graphFingerprint === undefined ? {} : { graphFingerprint };
}

/** A resume was refused: the graph differs from the one the checkpoint was written under, or the checkpoint has no fingerprint. */
export class WorkflowGraphChangedError extends Error {
  code: "workflow_graph_changed" | "workflow_graph_unfingerprinted";
  checkpointId: string;
  checkpointFingerprint: string | undefined;
  workflowFingerprint: string | undefined;
  // Explicit fields, not constructor parameter properties: this module is loaded from source under Node's strip-only
  // type support, which cannot erase them.
  constructor(
    code: "workflow_graph_changed" | "workflow_graph_unfingerprinted",
    checkpointId: string,
    checkpointFingerprint: string | undefined,
    workflowFingerprint: string | undefined
  ) {
    super(code === "workflow_graph_changed"
      ? "The workflow graph changed since this checkpoint was written. Resume with allowGraphChange: true to run it under the new graph."
      : "This workflow checkpoint has no graph fingerprint. Resume with allowUnfingerprintedCheckpoint: true to accept it unchecked.");
    this.name = "WorkflowGraphChangedError";
    this.code = code;
    this.checkpointId = checkpointId;
    this.checkpointFingerprint = checkpointFingerprint;
    this.workflowFingerprint = workflowFingerprint;
  }
}

/**
 * Refuses a resume of `checkpoint` under a `workflow` whose fingerprint differs from the one it carries. A checkpoint
 * with no own `graphFingerprint` (written before fingerprints) is refused unless `allowUnfingerprinted`, which warns on
 * every such resume. `allowGraphChange` skips the comparison.
 */
export function assertWorkflowGraphUnchanged(
  workflow: AgentWorkflow,
  checkpoint: AgentWorkflowCheckpoint,
  allowGraphChange: boolean,
  allowUnfingerprinted: boolean
): void {
  const stored: unknown = ownField(checkpoint, "graphFingerprint");
  const live = workflowGraphFingerprint(workflow);
  if (stored === undefined) {
    if (!allowUnfingerprinted) throw new WorkflowGraphChangedError("workflow_graph_unfingerprinted", checkpoint.id, undefined, live);
    console.warn("A workflow checkpoint without a graph fingerprint was resumed; changes to the graph since it was written are not checked.");
    return;
  }
  if (allowGraphChange) return;
  if (typeof stored !== "string" || stored !== live) {
    throw new WorkflowGraphChangedError("workflow_graph_changed", checkpoint.id, typeof stored === "string" ? stored : undefined, live);
  }
}

function graphShape(workflow: AgentWorkflow, depth: number): JsonObject {
  const nodes = (ownField(workflow, "nodes") ?? []) as readonly AgentWorkflowNode[];
  const edges = (ownField(workflow, "edges") ?? []) as readonly AgentWorkflowEdge[];
  return {
    id: ownField(workflow, "id") as JsonValue,
    entryNodeIds: ownField(workflow, "entryNodeIds") as JsonValue,
    outputNodeId: ownField(workflow, "outputNodeId") as JsonValue,
    state: ownField(workflow, "state") as JsonValue,
    nodes: nodes.map((node) => ({
      id: ownField(node, "id") as JsonValue,
      kind: ownField(node, "kind") as JsonValue,
      config: nodeConfigShape(ownField(node, "config"), depth),
      handoffs: ownField(node, "handoffs") as JsonValue,
      outputKey: ownField(node, "outputKey") as JsonValue,
      reduce: ownField(node, "reduce") as JsonValue
    })),
    edges: edges.map((edge) => ({
      id: ownField(edge, "id") as JsonValue,
      source: ownField(edge, "source") as JsonValue,
      target: ownField(edge, "target") as JsonValue,
      kind: (ownField(edge, "kind") ?? "next") as JsonValue,
      condition: ownField(edge, "condition") as JsonValue,
      config: ownField(edge, "config") as JsonValue,
      loop: loopShape(ownField(edge, "loop"))
    }))
  };
}

/** A node's config, with an inline child workflow replaced by its own shape (to a bounded depth). */
function nodeConfigShape(config: unknown, depth: number): JsonValue {
  if (config === null || typeof config !== "object" || Array.isArray(config)) return config as JsonValue;
  const child = ownField(config, "workflow");
  if (depth >= MAX_WORKFLOW_NESTING_DEPTH || !isWorkflowShape(child)) return config as JsonValue;
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(config)) copy[key] = key === "workflow" ? graphShape(child as AgentWorkflow, depth + 1) : ownField(config, key);
  return copy as JsonValue;
}

/** A loop edge's settings without `maxPasses`: raising the ceiling is a supported resume. */
function loopShape(loop: unknown): JsonValue {
  if (loop === null || typeof loop !== "object" || Array.isArray(loop)) return loop as JsonValue;
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(loop)) if (key !== "maxPasses") copy[key] = ownField(loop, key);
  return copy as JsonValue;
}

/**
 * `checkpoint` stamped with `workflow`'s fingerprint, for a fork plan that runs an edited graph. A checkpoint without
 * a fingerprint (an older one) is left as it is, and so is one that already carries it: the same object comes back.
 */
export function restampGraphFingerprint(checkpoint: AgentWorkflowCheckpoint, workflow: AgentWorkflow): AgentWorkflowCheckpoint {
  const stored: unknown = ownField(checkpoint, "graphFingerprint");
  if (typeof stored !== "string") return checkpoint;
  const live = workflowGraphFingerprint(workflow);
  return live === undefined || live === stored ? checkpoint : { ...checkpoint, graphFingerprint: live };
}

/**
 * The resume switches are `true` or `false`; anything else is a `TypeError` ("<caller>: <switch> must be true or
 * false.", without the value) before anything runs. `caller` names the entry point, such as `OmegaApp.resumeWorkflow`.
 */
export function assertGraphChangeSwitches(options: object, caller: string): void {
  for (const name of ["allowGraphChange", "allowUnfingerprintedCheckpoint"] as const) {
    const value: unknown = ownField(options, name);
    if (value !== undefined && value !== true && value !== false) throw new TypeError(`${caller}: ${name} must be true or false.`);
  }
}
