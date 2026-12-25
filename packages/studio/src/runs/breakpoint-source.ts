// Where an execution attempt gets its breakpoints: one concern. The executor reads breakpoints only through
// a StudioBreakpointSource, so a later debugger (live toggles read at every checkpoint) plugs in here
// without touching execution. Today's source is the run request, stored with the run so Continue keeps it.

import { assertWorkflowBreakpoints, WorkflowBreakpointError, type AgentWorkflow, type WorkflowBreakpoints, type WorkflowBreakpointsSource } from "@omega/core";
import { StudioProtocolError } from "@omega/studio-protocol";
import { bridgeBreakpointFields, bridgeBreakpointNodes, isBridgeWorkflow } from "@omega/studio-adapter-bridge";
import { runRow } from "./run-row.js";
import { isOmegaAgentWorkflow } from "../chat/omega-agent-admission.js";
import type { StudioRunOwner } from "./run-index.js";
import type { StudioRunIndexStore } from "./run-store.js";

export interface StudioBreakpointContext {
  /** The durable run id, once known (a new run learns it from its first event). */
  readonly runId?: string;
  /** Breakpoints the request asked for (a run request, or a Continue that replaces them). */
  readonly requested?: WorkflowBreakpoints;
  /** Breakpoints stored with the run by an earlier attempt. */
  readonly stored?: WorkflowBreakpoints;
  /** The durable run id as the attempt knows it now (a new run's is known from its first event on). */
  readonly currentRunId?: () => string | undefined;
}

export interface StudioBreakpointSource {
  /** The breakpoints one attempt runs with; a function is read at every checkpoint. Undefined: none. */
  forAttempt(context: StudioBreakpointContext): WorkflowBreakpointsSource | undefined;
  /** Remove and return a durable live override, inside the run index's upgrade transaction. */
  takeStored?(runId: string): WorkflowBreakpoints | undefined;
}

/** The request's breakpoints, else the run's stored ones. */
export const requestBreakpointSource: StudioBreakpointSource = {
  forAttempt: ({ requested, stored }) => requested ?? stored
};

/**
 * Where an adapter run can pause, the one rule: a LangGraph bridge entry that describes its native graph pauses at that
 * graph's own nodes (row 42: LangGraph per-run interrupt_before / interrupt_after). Every other adapter envelope (a bridge
 * entry without a described graph, an Omega agent) has a synthetic node for history, not a step Studio can pause.
 */
export function supportsStudioBreakpoints(workflow: AgentWorkflow): boolean {
  if (isBridgeWorkflow(workflow)) return bridgeBreakpointNodes(workflow) !== undefined;
  return !isOmegaAgentWorkflow(workflow);
}

/** Refuses, before storing or admission, breakpoints an adapter run could never pause at (see supportsStudioBreakpoints). */
export function assertAdapterBreakpoints(workflow: AgentWorkflow, breakpoints: WorkflowBreakpoints | undefined): void {
  if (!supportsStudioBreakpoints(workflow)) {
    const nodeId = breakpoints?.before?.[0] ?? breakpoints?.after?.[0];
    if (nodeId !== undefined) {
      throw new StudioProtocolError("breakpoint_unknown_node", `This agent run has no step where Studio can pause at ${nodeId}.`, 422,
        { reason: "breakpoint_unknown_node", nodeId });
    }
    return;
  }
  // A bridge entry's breakpoints name its native graph's nodes, not the one-node envelope Studio runs it in.
  if (isBridgeWorkflow(workflow)) bridgeBreakpointFields(workflow, breakpoints);
}

/**
 * Whether a run's stored breakpoints could not pause it: any on a workflow that supports none, or, on a bridge entry with a
 * described graph, ones the run would now refuse (stored by an older server before names were checked). The live override
 * masks the indexed snapshot, so the breakpoints an attempt would read are the ones checked.
 */
async function staleStoredBreakpoints(
  ctx: { readonly index: StudioRunIndexStore; readonly breakpoints?: StudioBreakpointSource }, workflow: AgentWorkflow, runId: string
): Promise<boolean> {
  if (!supportsStudioBreakpoints(workflow)) return true;
  if (!isBridgeWorkflow(workflow)) return false;
  const indexed = (await runRow(ctx.index, runId))?.breakpoints;
  const source = ctx.breakpoints?.forAttempt({ runId, ...(indexed === undefined ? {} : { stored: indexed }) }) ?? indexed;
  try { bridgeBreakpointFields(workflow, typeof source === "function" ? source() : source); } catch { return true; }
  return false;
}

/** Whether a resume or Continue of a run of this workflow must check its stored breakpoints before claiming it. */
export function mayHoldStaleBreakpoints(workflow: AgentWorkflow): boolean {
  return !supportsStudioBreakpoints(workflow) || isBridgeWorkflow(workflow);
}

/** Stored settings from older servers are not new requests: remove ones that cannot pause the run before claiming, then carry on. */
export async function discardUnsupportedBreakpoints(
  ctx: { readonly index: StudioRunIndexStore; readonly breakpoints?: StudioBreakpointSource }, workflow: AgentWorkflow, runId: string, owner: StudioRunOwner
): Promise<boolean> {
  if (!await staleStoredBreakpoints(ctx, workflow, runId)) return false;
  const nodeIds = await ctx.index.discardBreakpoints(runId, owner, () => ctx.breakpoints?.takeStored?.(runId));
  if (nodeIds.length !== 0) console.warn("studio_breakpoints_dropped", { runId, nodeIds });
  return true;
}

/** Translate core's breakpoint validation errors into a 400 before anything runs. */
export function assertStudioBreakpoints(workflow: AgentWorkflow, breakpoints: WorkflowBreakpoints | undefined): void {
  if (isBridgeWorkflow(workflow)) { assertAdapterBreakpoints(workflow, breakpoints); return; }
  try {
    assertWorkflowBreakpoints(workflow, breakpoints);
  } catch (error) {
    if (!(error instanceof WorkflowBreakpointError)) throw error;
    throw new StudioProtocolError("invalid_breakpoint", error.message, 400, {
      reason: error.code,
      ...(error.nodeId === undefined ? {} : { nodeId: error.nodeId })
    });
  }
}
