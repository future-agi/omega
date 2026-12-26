// A step's calls in the step view (STUDIO-10X §6.6, the owner's "LLM calls (N)"): one concern, pure. The heading that
// lists them, the calls of the one run of the step shown (a step that ran more than once lists every run's), the call
// Try this call opens first, and the model calls Try this call can open (the step's own, in the order they began, whose
// prompt was kept). The tools a try may offer come from the server, with what the turn ran with (`GET .../try`).

import type { StudioNodeCall, StudioRunView, StudioTraceModelCall, StudioTraceTree } from "@omega/studio-protocol/client";
import { isChildCall } from "../calls/trace-rows.js";
import type { NodeStepRecord } from "../node-panel/node-record.js";
import { plural } from "../util/shared-guards.js";


/**
 * "LLM calls (2) · and the 1 tool call they asked for" for an agent step; "Calls (1)" for a tool step. The numbers are
 * the list's own rows, so the heading and the list never disagree. A list that is not read yet, or could not be, has no
 * number: undefined.
 */
export function callsHeading(kind: string | undefined, rows: readonly StudioNodeCall[] | undefined): string {
  if (rows === undefined) return kind === "agent" ? "LLM calls" : "Calls";
  const models = rows.filter((row) => row.kind === "model").length;
  const tools = rows.length - models;
  if (kind !== "agent") return `Calls (${rows.length})`;
  return tools === 0 ? `LLM calls (${models})` : `LLM calls (${models}) · and the ${plural(tools, "tool call")} they asked for`;
}

/**
 * The calls of the run of a step shown (its record), for what it was told and given, what it used and the call Try this
 * call opens first: every call of a node that ran once in the turn; for one that ran more than once, those that began
 * while that run did (from its record's start to its end, as the runner times both). A call whose time says no run is
 * none of them, so what a run was given is then its record's input, never another run's prompt. A tool's step makes one
 * call each time it runs: where there are as many calls as runs, they are paired in order, because quick rounds of a loop
 * can share a millisecond.
 */
export function recordCalls(rows: readonly StudioNodeCall[], view: Pick<StudioRunView, "steps"> | undefined, record: NodeStepRecord): readonly StudioNodeCall[] {
  const runs = view?.steps.filter((step) => step.nodeId === record.nodeId) ?? [];
  if (runs.length <= 1) return rows;
  const nth = runs.indexOf(record);
  if (nth >= 0 && rows.length === runs.length && rows.every((row) => row.kind === "tool" && row.call.source === "node")) return [rows[nth]!];
  const from = Date.parse(record.startedAt);
  const to = Date.parse(record.endedAt);
  return rows.filter((row) => {
    const at = Date.parse(row.at);
    return at >= from && at <= to;
  });
}

/** The call a step's output came from: its last model call whose prompt was kept (Try this call opens it first, §6.6). */
export function outputCall(rows: readonly StudioNodeCall[]): StudioNodeCall | undefined {
  return [...rows].reverse().find((row) => row.kind === "model" && row.call.content !== null);
}

/**
 * Every model call the node's own steps made in this turn whose prompt was kept, in the order they began (each execution
 * of it). A call made inside a child workflow is never one, even when its node in the child's graph has the same id as
 * this step's: its run says so (`childRunId`), not its node.
 */
export function tryableCalls(tree: StudioTraceTree, nodeId: string): readonly StudioTraceModelCall[] {
  const steps = new Set(tree.nodes.flatMap((node) => (node.kind === "step" && node.nodeId === nodeId ? [node.id] : [])));
  return tree.nodes.filter((node): node is StudioTraceModelCall => node.kind === "model" && !isChildCall(node) && node.nodeId === nodeId
    && node.parentId !== null && steps.has(node.parentId) && node.call.content !== null);
}
