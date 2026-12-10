// Steer a running agent turn (POST /studio/v1/runs/{runId}/steer): one concern. The run is an indexed run or an asked
// (child) run. The message goes to the worker that executes the run's agent (core steerRun), which folds it in at the
// agent's next tool boundary; the answer says what happened to it. A run that has settled answers 200 not_delivered with the
// command that sends the message again; a run this server does not execute answers 409 run_not_steerable.

import { steerRun, type RunSteerOutcome } from "@omega/core";
import {
  parseStudioRunSteerRequest, STUDIO_LOCAL_ACTOR, StudioProtocolError, studioSteerDeliveredReceipt, studioSteerNotDeliveredReceipt,
  studioSteerQueuedReceipt, studioSteerResendCommand, type StudioRunSteerResult, type StudioRunView
} from "@omega/studio-protocol";
import { parseJsonBody, readBody } from "../http/body.js";
import { studioReceiptActor } from "../receipts/receipt-actor.js";
import type { StudioRouteContext, StudioServerState } from "../routes/route.js";
import { readRunInspectionView, readRunView } from "../threads/run-views.js";
import { readAskedRun } from "./read-asked-run.js";

/** How long a steer waits to be folded in; past it the answer is `queued` and the message still lands at the next step. */
export const STEER_WAIT_MS = 60_000;
const TERMINAL = new Set(["succeeded", "failed", "cancelled"]);
/** A Studio model call id starts with its agent's run id (calls/model-calls.ts): the agent run an active run is executing. */
const MODEL_CALL_RUN = /^model_(run_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})_/;

interface Target {
  /** The agent runs the message may go to, newest first. */
  readonly agentRuns: readonly string[];
  readonly agent: { readonly id: string; readonly name: string };
  /** Whether a run that is executing here owns the agent runs. */
  readonly executing: boolean;
}

const notSteerable = (message: string, details?: Record<string, unknown>): StudioProtocolError =>
  new StudioProtocolError("run_not_steerable", message, 409, details as never);

/** The agent run an active run is executing, newest first, from the model calls its log has recorded. */
function liveAgentRuns(events: readonly { readonly kind?: unknown; readonly metadata?: unknown }[]): string[] {
  const found: string[] = [];
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    if (event.kind !== "studio.model.called") continue;
    const metadata = event.metadata as { modelCall?: { callId?: unknown } } | undefined;
    const callId = metadata?.modelCall?.callId;
    const run = typeof callId === "string" ? MODEL_CALL_RUN.exec(callId)?.[1] : undefined;
    if (run !== undefined && !found.includes(run)) found.push(run);
  }
  return found;
}

/** The name a person knows an asked agent by: the asking run's ask call names it, else its id. */
async function askedAgentName(state: StudioServerState, parentId: string, childId: string, agentId: string): Promise<string> {
  try {
    const parent = await readRunInspectionView(state, parentId);
    const named = parent.askCalls?.find(({ ask }) => ask.runId === childId)?.ask.agentName;
    if (typeof named === "string" && named !== "") return named;
  } catch { /* the id is a fine name */ }
  return agentId;
}

async function resolveTarget(state: StudioServerState, runId: string): Promise<{ target: Target; row: StudioRunView | undefined }> {
  const asked = await readAskedRun(state, runId);
  if (asked !== undefined) {
    const parentId = await state.devStore.askedRuns?.parentOf(runId);
    if (parentId === undefined) throw new StudioProtocolError("not_found", `run ${runId} was not found`, 404);
    const agentId = asked.view.workflowId;
    const executing = state.reads.registry.active.has(parentId);
    const parent = executing ? undefined : await readRunView(state, parentId);
    if (parent?.status === "running") throw notSteerable(`Run ${runId} is executing in another process; steer it there.`);
    return { target: { agentRuns: [runId], agent: { id: agentId, name: await askedAgentName(state, parentId, runId, agentId) }, executing }, row: parent };
  }
  const active = state.reads.registry.active.get(runId);
  if (active !== undefined) {
    const entryId = (await state.devStore.records.threads.linkOf(runId))?.entryId ?? undefined;
    const entry = entryId === undefined ? undefined : state.entries.get(entryId);
    const id = entryId ?? active.snapshot.workflowId;
    return { target: { agentRuns: liveAgentRuns(active.events as never), agent: { id, name: entry?.label ?? id }, executing: true }, row: undefined };
  }
  const view = await readRunView(state, runId);
  const id = view.entryId ?? view.workflowId;
  if (!TERMINAL.has(view.status)) throw notSteerable(`Run ${runId} is ${view.status === "running" ? "executing in another process" : view.status}; it takes no steer.`, { status: view.status });
  return { target: { agentRuns: [], agent: { id, name: state.entries.get(id)?.label ?? id }, executing: false }, row: view };
}

/** Forward to the worker that executes the run, or to this process's core when the runs are in it. */
function forward(state: StudioServerState, request: { runId: string; message: string; from?: string }): Promise<RunSteerOutcome> {
  return state.dev?.steerRun === undefined ? steerRun(request.runId, request.from === undefined ? { message: request.message } : { message: request.message, from: request.from })
    : state.dev.steerRun(request);
}

function notDelivered(runId: string, agent: Target["agent"], message: string, origin: string | undefined): StudioRunSteerResult {
  return { runId, status: "not_delivered", reason: "finished_first", agent, receipt: studioSteerNotDeliveredReceipt(agent.name),
    resend: studioSteerResendCommand(runId, message, origin) };
}

/** POST /studio/v1/runs/{runId}/steer. */
export async function steerRunRoute(context: StudioRouteContext): Promise<void> {
  const { state, req } = context;
  const runId = decodeURIComponent(context.params.runId ?? "");
  let request;
  try { request = parseStudioRunSteerRequest(parseJsonBody(await readBody(req, state.maxBodyBytes))); }
  catch (error) {
    if (error instanceof TypeError) throw new StudioProtocolError("invalid_request", error.message, 400);
    throw error;
  }
  const actor = studioReceiptActor(context);
  const from = actor === STUDIO_LOCAL_ACTOR ? undefined : actor;
  // The Host this route sees is Studio's own listener behind omega serve, which refuses the access token; the client
  // that sent the steer knows the address it used and adds it (omega runs steer, Studio's receipt).
  const origin = undefined;
  const { target } = await resolveTarget(state, runId);
  const { agent } = target;
  if (!target.executing) { context.reply.json(200, notDelivered(runId, agent, request.message, origin)); return; }
  if (target.agentRuns.length === 0) {
    throw notSteerable(`Run ${runId} has not started an agent turn; send the steer again in a moment.`, { retryable: true });
  }
  const wait = new Promise<"queued">((resolve) => { setTimeout(() => resolve("queued"), STEER_WAIT_MS).unref(); });
  const first = target.agentRuns[0]!;
  const outcome = await Promise.race([forward(state, { runId: first, message: request.message, ...(from === undefined ? {} : { from }) }), wait]);
  if (outcome === "queued") { context.reply.json(200, { runId, status: "queued", agent, receipt: studioSteerQueuedReceipt(agent.name) } satisfies StudioRunSteerResult); return; }
  if (outcome.status === "delivered") {
    const named = { id: outcome.agentId, name: outcome.agentName };
    context.reply.json(200, { runId, status: "delivered", agent: named, step: outcome.step, ...(outcome.afterTool === undefined ? {} : { afterTool: outcome.afterTool }),
      receipt: studioSteerDeliveredReceipt(named.name, outcome.step) } satisfies StudioRunSteerResult);
    return;
  }
  const named = outcome.status === "not_delivered" ? { id: outcome.agentId, name: outcome.agentName } : agent;
  context.reply.json(200, notDelivered(runId, named, request.message, origin));
}
