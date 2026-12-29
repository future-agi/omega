import { StudioReviewerNotes } from "../content-lane/reviewer-notes.js";
// The worker's side of one execution attempt: one concern. It runs the entry's fixture exactly as an
// in-process server does (runStudioAttempt: app.runWorkflow / app.resumeWorkflow, or the bare runner), and
// hands every runner event to the parent, waiting for its acknowledgement before the run goes on: the
// parent has made the event durable by then, and an error it sends back fails the run as a throwing
// `onEvent` would in process. An abort from the parent aborts the attempt's signal. When the worker's
// environment names promoted policies (`omega serve --context-repair-policy-record-store`, or the project's
// `.omega/context-repair-policy-records.json` by default) the attempt runs inside their scope
// (context-repair-policies.ts).

import {
  agentWorkflowStreamEventToJson, runWithContextRepairPolicies, SqliteWorkflowChildCheckpointStore,
  type AgentWorkflowRunOutput, type AgentWorkflowStepResult, type WorkflowBreakpoints, type WorkflowBreakpointsSource
} from "@omega/core";
import { contextRepairPolicyScopeFromEnv } from "./context-repair-policies.js";
import { runStudioAttempt } from "../runs/executor.js";
import { frozenStudioModel } from "../presets/apply.js";
import { applyModelPolicy, type AskModelRefusals } from "./model-policy.js";
import { openStudioSqlite } from "../store/sqlite.js";
import { isJsonObject, studioChatTurnOf, StudioProtocolError } from "@omega/studio-protocol";
import { StudioWorkerChildStore, type StudioWorkerChildStoreCall } from "./child-store-channel.js";
import type { StudioWorkflowFixture } from "../server.js";
import type { StudioToolAnswer } from "../tool-approvals/attempt-scope.js";
import type {
  StudioWorkerAbort, StudioWorkerCalls, StudioWorkerEventAck, StudioWorkerEventMessage, StudioWorkerRunRequest, StudioWorkerToolAsk
} from "./messages.js";

export interface StudioWorkerExecContext {
  readonly fixtures: ReadonlyMap<string, StudioWorkflowFixture>;
  /** Hands one event to the parent and resolves with its acknowledgement. */
  readonly sendEvent: (message: StudioWorkerEventMessage) => Promise<StudioWorkerEventAck>;
  /** Asks the parent about a tool call that needs a person and resolves with the decision. */
  readonly askTool: (message: StudioWorkerToolAsk) => Promise<StudioToolAnswer>;
  /** Asks the parent whether the attempt still owns its run (revision ownership); absent, nothing is fenced. */
  readonly fence?: (message: { readonly attempt: string }) => Promise<null>;
  /** The channel to the parent's child checkpoint store, for a store with no file the worker could open. */
  readonly childStore?: (call: StudioWorkerChildStoreCall) => Promise<unknown>;
  readonly askedRun?: (call: StudioWorkerCalls["askedRun"][0]) => Promise<boolean>;
  /** Asks the parent which models it refuses (model-policy.ts); absent, none is. */
  readonly modelRefusals?: AskModelRefusals;
  /** The attempt's budget for what it sends the parent as JSON; absent, STUDIO_WORKER_RUN_RESULT_MAX_BYTES. */
  readonly runResultMaxBytes?: number;
}

/** The abort controllers of the attempts this worker is executing, by attempt id. */
const attempts = new Map<string, AbortController>();

export function abortWorkerAttempt(abort: StudioWorkerAbort): void {
  const controller = attempts.get(abort.attempt);
  if (controller === undefined || controller.signal.aborted) return;
  const reason = new Error(abort.reason.message);
  reason.name = abort.reason.name;
  controller.abort(reason);
}

export function workerAttemptsInFlight(): number { return attempts.size; }

export async function executeWorkerAttempt(ctx: StudioWorkerExecContext, request: StudioWorkerRunRequest): Promise<AgentWorkflowRunOutput> {
  const fixture = ctx.fixtures.get(request.entryId);
  if (fixture === undefined) throw new Error(`Entry ${JSON.stringify(request.entryId)} has nothing this worker can run`);
  if (attempts.has(request.attempt)) throw new Error(`Attempt ${request.attempt} is already running in this worker`);
  // A store with no file (an in-memory store) is the parent's alone: the worker sends its child store calls over the channel.
  const viaParent = request.childCheckpointsUnreachable === true && ctx.childStore !== undefined
    ? new StudioWorkerChildStore(request.attempt, ctx.childStore) : undefined;
  if (request.childCheckpointsUnreachable === true && viaParent === undefined && nestsWorkflows(fixture.workflow)) {
    throw new StudioProtocolError("child_store_unreachable",
      "This run nests workflows, and this worker has no way to record their history: the Studio store has no file and no channel to the parent was given.", 409);
  }
  const controller = new AbortController();
  attempts.set(request.attempt, controller);
  let current: WorkflowBreakpoints | undefined = request.breakpoints;
  // What this attempt has sent the parent, as JSON: its events, then its result, share one budget.
  const budget = ctx.runResultMaxBytes ?? STUDIO_WORKER_RUN_RESULT_MAX_BYTES;
  let sent = 0;
  let refused: StudioRunResultTooLargeError | undefined;
  let head: Pick<AgentWorkflowRunOutput, "id" | "workflowId" | "traceId" | "startedAt"> | undefined;
  const breakpoints: WorkflowBreakpointsSource | undefined = request.liveBreakpoints ? () => current ?? {} : request.breakpoints;
  // The run's descendants write their checkpoints into the Studio store file, as they do in a process that holds the store.
  let childDatabase: Awaited<ReturnType<typeof openStudioSqlite>> | undefined;
  try {
    // Every fixture's models: a run can ask another entry's agent.
    if (ctx.modelRefusals !== undefined) await applyModelPolicy(ctx.fixtures.values(), frozenStudioModel(request.context.metadata)?.effective, ctx.modelRefusals);
    if (request.childCheckpointsLocation !== undefined) childDatabase = await openStudioSqlite(request.childCheckpointsLocation);
    const reviewerNotes = request.contentLane !== false || request.reviewerNoteForms === undefined ? undefined
      : new StudioReviewerNotes(request.context.metadata, request.from?.previousSteps, request.from?.checkpoint);
    if (reviewerNotes !== undefined) reviewerNotes.includeForms(request.reviewerNoteForms!);
    const attempt = () => runStudioAttempt(fixture, {
      input: { ...request.context, input: request.input, signal: controller.signal },
      onEvent: async (event) => {
        // This is the durable recorder's transport, not the compact client/event-log projection.
        const json = agentWorkflowStreamEventToJson(event, true);
        if (head === undefined && (event.path === undefined || event.path.length === 0)) {
          head = { id: event.workflowRunId, workflowId: event.workflowId, traceId: event.traceId, startedAt: event.timestamp };
        }
        // The parent keeps every event of the run in its record: past the budget, the event is refused and the run fails.
        const bytes = jsonLength(json);
        if (bytes === undefined || sent + bytes > budget) throw refused = new StudioRunResultTooLargeError(bytes === undefined ? undefined : sent + bytes, budget);
        sent += bytes;
        const ack = await ctx.sendEvent({ attempt: request.attempt, event: json });
        if (ack.breakpoints !== undefined) current = ack.breakpoints;
      },
      ...(breakpoints === undefined ? {} : { breakpoints }),
      contentLane: request.contentLane ?? true,
      ...(request.recordAskedRuns === true && ctx.askedRun !== undefined
        ? { askedRuns: (update) => ctx.askedRun!({ attempt: request.attempt, update }) } : {}),
      ...(reviewerNotes === undefined ? {} : { reviewerNotes }),
      ...(request.sessionRevision === undefined ? {} : { sessionRevision: request.sessionRevision }), ...(request.serverAuthUser === undefined ? {} : { serverAuthUser: request.serverAuthUser }),
      ...(request.askHandles === undefined ? {} : { askHandles: request.askHandles }),
      ...(request.outputTruncationBytes === undefined ? {} : { outputTruncationBytes: request.outputTruncationBytes }),
      calls: {
        askTool: (ask) => ctx.askTool({ attempt: request.attempt, ask }),
        // A refused fence aborts here, so the runtime stops before the tool body even though it ignores the hook's throw.
        ...(ctx.fence === undefined || request.fenced !== true ? {} : { fence: async () => { try { await ctx.fence!({ attempt: request.attempt }); } catch (error) { controller.abort(error); throw error; } } })
      },
      ...(childDatabase !== undefined ? { childCheckpoints: new SqliteWorkflowChildCheckpointStore(childDatabase) } : viaParent !== undefined ? { childCheckpoints: viaParent } : {}),
      ...((childDatabase === undefined && viaParent === undefined) || request.childCheckpointsRunId === undefined ? {} : { childCheckpointsRunId: request.childCheckpointsRunId })
    }, request.from);
    // The policies the worker environment names (`omega serve --context-repair-policy-record-store`, or the
    // project's `.omega/context-repair-policy-records.json` by default): the project's runs consult them.
    const scope = contextRepairPolicyScopeFromEnv();
    let run: AgentWorkflowRunOutput;
    try { run = await (scope === undefined ? attempt() : runWithContextRepairPolicies(scope, attempt)); }
    catch (error) {
      // An event refused for the budget ends the run failed with that reason, as a run the parent records, not a lost attempt.
      if (refused === undefined || error !== refused || head === undefined) throw error;
      return { ...head, status: "failed", endedAt: new Date().toISOString(), supersteps: 0, output: { error: `${refused.message}. ${KEEP_LARGE_VALUES_IN_A_FILE}` }, steps: [], checkpoints: [] };
    }
    // The run crosses the channel as JSON; a copy here keeps what arrives equal to what was returned. A run whose JSON
    // is over the limit (or over the engine's longest string) is returned with its own end and output, and without the copies
    // of its large values that its steps and checkpoints hold (returnableRun).
    return returnableRun(run, budget, sent);
  } finally {
    attempts.delete(request.attempt);
    childDatabase?.close();
  }
}

/** The largest run result, as JSON, a worker returns to the parent (256 MiB). */
export const STUDIO_WORKER_RUN_RESULT_MAX_BYTES = 256 * 1024 * 1024;

const MB = 1024 * 1024;

/** What a failed run says when its result was too large to return: sizes only, no value of the run. */
export function runResultTooLargeMessage(bytes: number | undefined, limit: number = STUDIO_WORKER_RUN_RESULT_MAX_BYTES): string {
  const size = bytes === undefined ? `over ${Math.floor(limit / MB)} MB` : `${(bytes / MB).toFixed(1)} MB`;
  return `run result too large to return (${size}; the limit is ${Math.floor(limit / MB)} MB)`;
}

/** A run event that would take the attempt past its budget: the run fails with this error, which names only sizes. */
export class StudioRunResultTooLargeError extends Error {
  readonly code = "run_result_too_large";
  constructor(readonly bytes: number | undefined, readonly limit: number) {
    super(runResultTooLargeMessage(bytes, limit));
    this.name = "StudioRunResultTooLargeError";
  }
}

/** A value's JSON length, or undefined when it is past the engine's longest string. */
function jsonLength(value: unknown): number | undefined {
  try { return JSON.stringify(value)?.length ?? 0; }
  catch (error) { if (error instanceof RangeError) return undefined; throw error; }
}

const KEEP_LARGE_VALUES_IN_A_FILE = "A run keeps a value again at each step it passes: have the step write it to a file and return the file's path.";
/** A step's input or output longer than this (as JSON) is left out of a run that is too large to return whole. */
const LARGE_STEP_VALUE = 64 * 1024;

/**
 * The run as it crosses the channel: a JSON copy. When that copy and the `sent` event bytes before it are over `limit` (or the
 * copy is past the engine's longest string), what is too large is Studio's copies of the run's values, in each step and each
 * checkpoint, not the run: a run that ended keeps its end and its own output, its steps say which value was not kept (an agent's
 * answer always is), and its last checkpoint and what it was asked stay when they fit. A run that waits needs its checkpoints to
 * go on, and an output or an agent's answer that does not fit cannot be returned: such a run ends failed, with no steps or
 * checkpoints and `output.error` naming the size and the limit.
 */
export function returnableRun(run: AgentWorkflowRunOutput, limit: number = STUDIO_WORKER_RUN_RESULT_MAX_BYTES, sent = 0): AgentWorkflowRunOutput {
  const json = jsonOf(run);
  // Length in UTF-16 units: equal to the bytes for ASCII JSON (base64 files), and a lower bound otherwise.
  if (json !== undefined && sent + json.length <= limit) return JSON.parse(json) as AgentWorkflowRunOutput;
  if (run.status !== "waiting") {
    const steps = withoutLargeValues(run.steps, true), last = run.checkpoints.slice(-1);
    for (const part of [{ steps, checkpoints: last }, { steps, checkpoints: [] }, { steps: withoutLargeValues(run.steps, false), checkpoints: [] }]) {
      const kept = jsonOf({ ...run, ...part });
      if (kept !== undefined && sent + kept.length <= limit) return JSON.parse(kept) as AgentWorkflowRunOutput;
    }
  }
  return {
    id: run.id, workflowId: run.workflowId, traceId: run.traceId, status: "failed", startedAt: run.startedAt, endedAt: run.endedAt,
    supersteps: run.supersteps, output: { error: `${runResultTooLargeMessage(json === undefined ? undefined : sent + json.length, limit)}. ${KEEP_LARGE_VALUES_IN_A_FILE}` },
    steps: [], checkpoints: []
  };
}

/** What stands for a value too large to keep again, or undefined for one that is not. */
function leftOut(value: unknown): string | undefined {
  if (value === null || (typeof value !== "object" && typeof value !== "string")) return undefined;
  const size = jsonLength(value);
  if (size !== undefined && size <= LARGE_STEP_VALUE) return undefined;
  return `Not kept here: ${size === undefined ? "a very large value" : `${(size / MB).toFixed(1)} MB`}. ${KEEP_LARGE_VALUES_IN_A_FILE}`;
}

/**
 * The steps without their large values. What later turns and new runs are sent with is read from them, so a sentence never stands
 * there: an agent's answer and a chat turn's message stay whole, and what the run was asked is whole or, without `asked`, gone.
 */
function withoutLargeValues(steps: readonly AgentWorkflowStepResult[], asked: boolean): AgentWorkflowStepResult[] {
  return steps.map((step, index) => stepWithoutLargeValues(step, step.kind !== "input" && index > 0 ? "said" : asked ? "whole" : "gone"));
}

function stepWithoutLargeValues(step: AgentWorkflowStepResult, input: "said" | "whole" | "gone"): AgentWorkflowStepResult {
  const kept: Record<string, unknown> = { ...step };
  for (const [key, value] of Object.entries(step)) {
    const said = leftOut(value);
    if (said === undefined) continue;
    if (key === "output") {
      if (step.kind === "agent") kept[key] = agentOutputWithoutLargeValues(value);
      else if (step.kind !== "input" || studioChatTurnOf(value) === undefined) kept[key] = said;
    } else if (key === "input" && input !== "gone") {
      if (input === "said") kept[key] = said;
    // Another field of a step (its child runs, its metadata) is read by its shape, so it goes.
    } else delete kept[key];
  }
  return kept as unknown as AgentWorkflowStepResult;
}

/** An agent step's output in its own shape: the answer (`content`, or an output that is no record) whole, each tool result still named. */
function agentOutputWithoutLargeValues(output: unknown): unknown {
  if (!isJsonObject(output)) return output;
  const kept: Record<string, unknown> = { ...output };
  for (const [key, value] of Object.entries(output)) {
    const said = key === "content" ? undefined : leftOut(value);
    if (said === undefined) continue;
    if (key === "toolResults" && Array.isArray(value)) kept[key] = value.map(recordWithoutLargeValues);
    // An Omega Agents session goes on from the revision in this record; its transcript is what is large.
    else if (key === "omegaAgentSession") kept[key] = recordWithoutLargeValues(value);
    // A handoff or a tool's command wraps the output (chat-messages-state.ts agentAnswerOf).
    else if (key === "omegaCommand" && isJsonObject(value)) kept[key] = { ...value, update: agentOutputWithoutLargeValues(value.update) };
    else kept[key] = said;
  }
  return kept;
}

function recordWithoutLargeValues(result: unknown): unknown {
  if (!isJsonObject(result)) return leftOut(result) ?? result;
  // Its metadata is read by its shape, so it goes.
  return Object.fromEntries(Object.entries(result).flatMap(([key, value]) => {
    const said = leftOut(value);
    return said === undefined ? [[key, value]] : key === "metadata" ? [] : [[key, said]];
  }));
}

/** A value's JSON, or undefined when it is past the engine's longest string. */
function jsonOf(value: unknown): string | undefined {
  try { return JSON.stringify(value); }
  catch (error) { if (error instanceof RangeError) return undefined; throw error; }
}

/**
 * Whether a workflow has a node that runs another workflow: a `workflow` or `map` node, or any node that carries a workflow in its
 * config. A level nested further down always shows as such a node in the level above, so the entry's own nodes are enough.
 */
function nestsWorkflows(workflow: { readonly nodes?: readonly { readonly kind?: string; readonly config?: unknown }[] } | undefined): boolean {
  return (workflow?.nodes ?? []).some((node) => node.kind === "workflow" || node.kind === "map"
    || (typeof node.config === "object" && node.config !== null && typeof (node.config as { workflow?: unknown }).workflow === "object"));
}
