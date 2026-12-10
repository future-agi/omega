import type { AgentWorkflowStepResult, AgentWorkflowStreamEvent, JsonObject } from "@omega/core";
import { isJsonObject, isStudioAskOutcome, StudioProtocolError, type StudioRunView } from "@omega/studio-protocol";
import { askedRunLaneEvent } from "../content-lane/content-lane.js";
import { askIdOf, toolFinish } from "../calls/ask-collections.js";
import type { StudioServerState } from "../routes/route.js";
import type { StudioAskedRunRecord } from "./asked-run-store.js";
import type { StudioLoggedEvent } from "./event-log.js";

/** The five run evidence reads use this projection. Mutation, list and checkpoint routes use the run index. */
export async function readAskedRun(state: StudioServerState, id: string): Promise<{
  readonly view: StudioRunView;
  readonly events: StudioLoggedEvent[];
} | undefined> {
  // Workflow ids and legacy runs take the original route without a child-store query.
  if (!id.startsWith("run_")) return undefined;
  const kept = await state.devStore.askedRuns?.read(id);
  if (kept === undefined) return undefined;
  const { run } = kept;
  try { await state.masks?.checkRun(run.parentId, state.reads.registry.active.has(run.parentId)); }
  catch (error) {
    if (error instanceof StudioProtocolError && error.code === "storage_unavailable" && error.status === 409) {
      throw new StudioProtocolError("not_found", `run ${id} was not found`, 404);
    }
    throw error;
  }
  // A peer serving this shared store can use a stricter lane than the writer.
  const events = state.calls.contentLane === "local" ? kept.events : kept.events.flatMap(({ seq, event }) => {
    const laned = askedRunLaneEvent(event as unknown as AgentWorkflowStreamEvent, "off");
    return laned === undefined ? [] : [{ seq, event: laned as unknown as JsonObject }];
  });
  const { agentId, traceId, startedAt } = run;
  const askedBy = { ...run.askedBy };
  if (state.calls.contentLane !== "local") delete askedBy.question;
  const tail = events.at(-1)?.event;
  const ended = (tail?.kind === "workflow.finished" || tail?.kind === "workflow.failed") && typeof tail.timestamp === "string";
  const end = ended ? String(tail.timestamp) : null;
  const metadata = tail !== undefined && Object.hasOwn(tail, "metadata") ? tail.metadata : undefined;
  const reported = isJsonObject(metadata) && Object.hasOwn(metadata, "status") ? metadata.status : undefined;
  const status = !ended ? "running" : reported === "succeeded" || reported === "cancelled" ? reported : "failed";
  const closedStep = ended ? events.at(-2)?.event.step : undefined;
  const step = isJsonObject(closedStep) ? closedStep as unknown as AgentWorkflowStepResult : undefined;
  const link = await state.devStore.records.threads.linkOf(run.parentId);
  return { events, view: {
    id, traceId, workflowId: agentId, status, createdAt: startedAt, startedAt, updatedAt: String(tail?.timestamp ?? startedAt), endedAt: end,
    output: step?.output ?? null, supersteps: step === undefined ? 0 : 1, steps: step === undefined ? [] : [step], checkpoints: [],
    threadId: link?.threadId ?? null, entryId: null, askedBy
  } };
}

/** Attach a canonical workflow ID to a standalone Studio 404 without changing the identity of existing run URLs. */
export async function withAgentRunHint<T>(state: StudioServerState, runId: string, read: () => Promise<T>): Promise<T> {
  // Serve authorizes the requested ID, not the enclosing workflow reached through this lookup.
  if (!Object.hasOwn(state, "identity") || state.identity === undefined || state.identity.mode === "serve") return read();
  try { return await read(); }
  catch (error) {
    if (!(error instanceof StudioProtocolError) || error.code !== "not_found" || error.status !== 404 ||
        !/^run_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\s\S])/i.test(runId) || error.details?.rolledBack === true) throw error;
    let workflowRunId: string | undefined;
    try {
      workflowRunId = await state.devStore.runStore.events.workflowRunOfAgent?.(runId);
      if (workflowRunId === undefined || !workflowRunId.startsWith("workflow_run_")) throw error;
      // The alias can reveal only a workflow this server can read and mask.
      await state.masks?.checkRun(workflowRunId, state.reads.registry.active.has(workflowRunId));
    } catch { throw error; }
    throw new StudioProtocolError("not_found", `Use the enclosing workflow run ${workflowRunId}.`, 404, { workflowRunId });
  }
}

/** Match each missing run ID to the retained child of that finish, not to a reusable model call ID. */
export function keptAskedRunIds(events: readonly StudioLoggedEvent[], children: readonly StudioAskedRunRecord[]): ReadonlyMap<number, string> {
  const ids = new Map<number, string>();
  if (children.length === 0) return ids;
  const byAsk = new Map(children.map((child) => [child.askId, child]));
  const matched = new Map<string, { seq: number; id: string } | undefined>();
  for (const { seq, event } of events) {
    const call = toolFinish(event);
    if (call === undefined || !Object.hasOwn(call, "toolName") || call.toolName !== "ask_agent" ||
      !Object.hasOwn(call, "ok") || call.ok !== true || (Object.hasOwn(call, "ran") && call.ran === false)) continue;
    const callId = Object.hasOwn(call, "callId") ? call.callId : undefined;
    const ask = Object.hasOwn(call, "ask") ? call.ask : undefined;
    if (typeof callId !== "string" || !isStudioAskOutcome(ask) || ask.status === "refused" || ask.status === "not_sent") continue;
    const recorded = askIdOf(call), embedded = askIdOf(Object.hasOwn(call, "result") ? call.result : undefined);
    if (recorded !== undefined && embedded !== undefined && recorded !== embedded) continue;
    const askId = recorded ?? embedded;
    if (askId === undefined) continue;
    const child = byAsk.get(askId);
    if (child?.askedBy.callId !== callId) continue;
    matched.set(askId, !matched.has(askId) && ask.runId === null ? { seq, id: child.id } : undefined);
  }
  for (const match of matched.values()) if (match !== undefined) ids.set(match.seq, match.id);
  return ids;
}
