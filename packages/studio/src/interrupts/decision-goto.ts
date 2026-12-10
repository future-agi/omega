// A native workflow run's goto (a LangGraph `Command(goto=...)` on a thread whose entry is a native workflow): nodes the run
// that carries on runs beside what the waiting step runs (the waiting node resumes with its answer, or waits again when the
// command has no answer), as LangGraph adds a goto's targets. It is a server-side option of a decision,
// not part of the interrupt resolve body: only a thread run command (runs/run-command.ts) sets it. A target is a top-level
// node, or a Send `{ node, input }`, which runs `node` once with `input` as its own input, as a node's own Send does: it is
// a send instance of a declared edge into `node` (core's workflowWithSendInstances is the rule).

import { createHash } from "node:crypto";
import { createId, workflowWithSendInstances, type AgentWorkflow, type AgentWorkflowCheckpoint, type JsonObject, type JsonValue } from "@omega/core";
import { isJsonObject, StudioProtocolError, type StudioLangGraphSend } from "@omega/studio-protocol";
import type { StudioPlannedFork } from "../fork/fork-plan.js";

/** One goto target as a command carries it: a node name, or a Send. */
type StudioLangGraphGoto = string | StudioLangGraphSend;

/** One checked goto target: a node, or a Send of `input` to `node` along a declared edge from `source`. */
export type StudioNativeGotoTarget =
  | { readonly node: string }
  | { readonly node: string; readonly send: { readonly source: string; readonly input: JsonValue } };

/** A checked goto: the targets, in the order the command named them. */
export interface StudioNativeGoto { readonly targets: readonly StudioNativeGotoTarget[] }

/**
 * Checks `goto` against `workflow` (its top-level nodes and declared edges): 409 invalid_run naming the node when the graph
 * has no such node, or (a Send) no declared edge reaches it or its input is not a state value.
 */
export function checkNativeGoto(workflow: AgentWorkflow, goto: StudioLangGraphGoto | readonly StudioLangGraphGoto[]): StudioNativeGoto {
  const refuse = (nodeId: string, why: string): never => {
    throw new StudioProtocolError("invalid_run", `command.goto names ${JSON.stringify(nodeId)}, ${why}`, 409, { field: "command.goto", nodeId });
  };
  const nodeIds = new Set(workflow.nodes.map((node) => node.id));
  const targets = (Array.isArray(goto) ? goto : [goto]) as readonly StudioLangGraphGoto[];
  return { targets: targets.map((target): StudioNativeGotoTarget => {
    const node = typeof target === "string" ? target : target.node;
    if (!nodeIds.has(node)) refuse(node, "a node this workflow does not have");
    if (typeof target === "string") return { node };
    const source = workflow.edges.find((edge) => edge.target === node)?.source;
    if (source === undefined) return refuse(node, "and a Send needs a declared edge into that node");
    try { workflowWithSendInstances(workflow, { "send:command-goto-check": { node, source, input: target.input } }); }
    catch { refuse(node, "and the Send's input is not a value this workflow's state can hold"); }
    return { node, send: { source, input: target.input } };
  }) };
}

/**
 * The plan, with the goto's targets added: the same checkpoint under a new id whose next nodes are the ones it would have run
 * (the waiting node among them) and then the goto's, each Send a new send instance, as LangGraph's `Command(goto=...)` adds
 * targets to the step that resumes the waiting node. No matched edge is dropped, so the waiting node's successors still run.
 */
export function plannedWithGoto(planned: StudioPlannedFork, goto: StudioNativeGoto): StudioPlannedFork {
  const base = planned.core.checkpoint;
  const id = createId("workflow_checkpoint");
  const saved = base.state.sendInstances;
  const instances: Record<string, JsonValue> = { ...(isJsonObject(saved) ? saved : {}) };
  const added: string[] = [];
  for (const [index, target] of goto.targets.entries()) {
    if (!("send" in target)) { added.push(target.node); continue; }
    // Unique per command: the new checkpoint's id is.
    let instanceId = `send:${sha256Hex(JSON.stringify(["command.goto", id, index, target.node]))}`;
    for (let collision = 1; Object.hasOwn(instances, instanceId); collision += 1) {
      instanceId = `send:${sha256Hex(JSON.stringify(["command.goto", id, index, target.node, collision]))}`;
    }
    instances[instanceId] = { node: target.node, source: target.send.source, input: target.send.input };
    added.push(instanceId);
  }
  const nextNodeIds = [...new Set([...base.nextNodeIds, ...added])];
  const sends = saved !== undefined || added.some((nodeId) => Object.hasOwn(instances, nodeId));
  // The plain nodes the goto adds are extra tasks of the resume step: core (workflow.ts, `state.gotoRuns`) lets them keep the trigger
  // they would run on and lets their taken edges run nodes that already ran, as LangGraph does. A Send is its own instance.
  const gotoRuns = [...new Set(added.filter((nodeId) => !Object.hasOwn(instances, nodeId) && !base.nextNodeIds.includes(nodeId)))];
  const checkpoint: AgentWorkflowCheckpoint = {
    ...base, id, createdAt: new Date().toISOString(), nextNodeIds,
    state: { ...withoutGotoRuns(base.state), ...(sends ? { sendInstances: instances as JsonObject } : {}), ...(gotoRuns.length === 0 ? {} : { gotoRuns }) }
  };
  const previousCheckpoints = [...planned.core.previousCheckpoints.slice(0, -1), checkpoint];
  return {
    ...planned,
    core: { ...planned.core, checkpoint, previousCheckpoints, frontier: nextNodeIds },
    plan: { ...planned.plan, frontier: nextNodeIds }
  };
}

// The base checkpoint may itself be a goto's: its list names the nodes that goto added, not this one's.
function withoutGotoRuns(state: JsonObject): JsonObject {
  if (!Object.hasOwn(state, "gotoRuns")) return state;
  const { gotoRuns: _stale, ...rest } = state;
  return rest;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
