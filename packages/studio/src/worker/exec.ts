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
  type AgentWorkflowCheckpoint, type AgentWorkflowRunOutput, type JsonObject, type WorkflowBreakpoints, type WorkflowBreakpointsSource
} from "@omega/core";
import { createHash } from "node:crypto";
import { contextRepairPolicyScopeFromEnv } from "./context-repair-policies.js";
import { checkpointsFromTexts } from "../runs/checkpoint-rows.js";
import { runStudioAttempt } from "../runs/executor.js";
import { openStudioSqlite } from "../store/sqlite.js";
import { StudioProtocolError } from "@omega/studio-protocol";
import { StudioWorkerChildStore, type StudioWorkerChildStoreCall } from "./child-store-channel.js";
import type { StudioWorkflowFixture } from "../server.js";
import type { StudioToolAnswer } from "../tool-approvals/attempt-scope.js";
import type {
  StudioWorkerAbort, StudioWorkerCalls, StudioWorkerEventAck, StudioWorkerEventMessage, StudioWorkerResumePoint, StudioWorkerRunRequest, StudioWorkerToolAsk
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
  const from = request.from === undefined ? undefined : receivedResumePoint(request.from);
  const sentCheckpoints = new SentCheckpoints(from?.previousCheckpoints);
  let refused: StudioRunResultTooLargeError | undefined;
  let head: Pick<AgentWorkflowRunOutput, "id" | "workflowId" | "traceId" | "startedAt"> | undefined;
  const breakpoints: WorkflowBreakpointsSource | undefined = request.liveBreakpoints ? () => current ?? {} : request.breakpoints;
  // The run's descendants write their checkpoints into the Studio store file, as they do in a process that holds the store.
  let childDatabase: Awaited<ReturnType<typeof openStudioSqlite>> | undefined;
  try {
    if (request.childCheckpointsLocation !== undefined) childDatabase = await openStudioSqlite(request.childCheckpointsLocation);
    const reviewerNotes = request.contentLane !== false || request.reviewerNoteForms === undefined ? undefined
      : new StudioReviewerNotes(request.context.metadata, from?.previousSteps, from?.checkpoint);
    if (reviewerNotes !== undefined) reviewerNotes.includeForms(request.reviewerNoteForms!);
    const attempt = () => runStudioAttempt(fixture, {
      input: { ...request.context, input: request.input, signal: controller.signal }, ...(request.runId === undefined ? {} : { runId: request.runId }),
      onEvent: async (event) => {
        // This is the durable recorder's transport, not the compact client/event-log projection.
        const json = agentWorkflowStreamEventToJson(event, true);
        if (head === undefined && (event.path === undefined || event.path.length === 0)) {
          head = { id: event.workflowRunId, workflowId: event.workflowId, traceId: event.traceId, startedAt: event.timestamp };
        }
        // The parent keeps every event of the run in its record: past the budget, the event is refused and the run fails.
        const bytes = sentCheckpoints.lengthOf(json);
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
    }, from);
    // The policies the worker environment names (`omega serve --context-repair-policy-record-store`, or the
    // project's `.omega/context-repair-policy-records.json` by default): the project's runs consult them.
    const scope = contextRepairPolicyScopeFromEnv();
    let run: AgentWorkflowRunOutput;
    try { run = await (scope === undefined ? attempt() : runWithContextRepairPolicies(scope, attempt)); }
    catch (error) {
      // An event refused for the budget ends the run failed with that reason, as a run the parent records, not a lost attempt.
      if (refused === undefined || error !== refused || head === undefined) throw error;
      return { ...head, status: "failed", endedAt: new Date().toISOString(), supersteps: 0, output: { error: refused.message }, steps: [], checkpoints: [] };
    }
    // The run crosses the channel as JSON; a copy here keeps what arrives equal to what was returned. A run whose JSON
    // is over the limit (or over the engine's longest string) is returned failed, with its size and the limit as the reason.
    return returnableRun(run, budget, sent, sentCheckpoints);
  } finally {
    attempts.delete(request.attempt);
    childDatabase?.close();
  }
}

/** The resume point with the previous checkpoints a long run's was sent without (worker/attempts.ts). */
function receivedResumePoint({ previousCheckpointTexts: texts, ...from }: StudioWorkerResumePoint): StudioWorkerResumePoint {
  return texts === undefined ? from : { ...from, previousCheckpoints: checkpointsFromTexts(texts) };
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

/** The reason a run came back failed because its result was too large to return; undefined for any other run. */
export function isRunResultTooLarge(run: AgentWorkflowRunOutput): string | undefined {
  if (run.status !== "failed" || run.steps.length > 0 || run.checkpoints.length > 0) return undefined;
  const output: unknown = run.output;
  const error = typeof output === "object" && output !== null && Object.hasOwn(output, "error") ? (output as { readonly error: unknown }).error : undefined;
  return typeof error === "string" && /^run result too large to return \((?:over \d+|\d+\.\d) MB; the limit is \d+ MB\)$/.test(error) ? error : undefined;
}

/** A value's JSON, or undefined when it is past the engine's longest string. */
function jsonText(value: unknown): string | undefined {
  try { return JSON.stringify(value) ?? ""; }
  catch (error) { if (error instanceof RangeError) return undefined; throw error; }
}

/**
 * The run's checkpoints the parent holds already: those it sent with the attempt, and those this attempt's events carried. A
 * result that is too large only because it holds them once more names them by id, and the parent puts them back
 * (worker/attempts.ts).
 */
class SentCheckpoints {
  private readonly given: ReadonlySet<AgentWorkflowCheckpoint>;
  private readonly digests = new Map<string, string>();

  constructor(given: readonly AgentWorkflowCheckpoint[] = []) { this.given = new Set(given); }

  /** An event's JSON length, or undefined past the engine's longest string; its own run's checkpoint counts as sent. */
  lengthOf(event: JsonObject): number | undefined {
    const checkpoint = Array.isArray(event.path) && event.path.length > 0 ? undefined : event.checkpoint;
    if (typeof checkpoint !== "object" || checkpoint === null || Array.isArray(checkpoint) || typeof checkpoint.id !== "string") return jsonText(event)?.length;
    const own = jsonText(checkpoint), rest = jsonText({ ...event, checkpoint: 0 });
    if (own === undefined || rest === undefined) return undefined;
    this.digests.set(checkpoint.id, digest(own));
    return rest.length - 1 + own.length;
  }

  has(checkpoint: AgentWorkflowCheckpoint): boolean {
    if (this.given.has(checkpoint)) return true;
    const sent = this.digests.get(checkpoint.id), own = sent === undefined ? undefined : jsonText(checkpoint);
    return own !== undefined && digest(own) === sent;
  }
}

function digest(text: string): string {
  return createHash("sha256").update(text).digest("base64");
}

/**
 * The run as it crosses the channel: a JSON copy, or, when that copy and the `sent` event bytes before it are over `limit`
 * (or the copy is past the engine's longest string), the same run failed with no steps or checkpoints and `output.error`
 * naming the size and the limit. Before it fails, a checkpoint the parent holds (`held`) is left out of the copy but for its id.
 */
export function returnableRun(
  run: AgentWorkflowRunOutput, limit: number = STUDIO_WORKER_RUN_RESULT_MAX_BYTES, sent = 0, held?: { has(checkpoint: AgentWorkflowCheckpoint): boolean }
): AgentWorkflowRunOutput {
  let json: string | undefined;
  try { json = JSON.stringify(run); }
  catch (error) { if (!(error instanceof RangeError)) throw error; }
  // Length in UTF-16 units: equal to the bytes for ASCII JSON (base64 files), and a lower bound otherwise.
  if (json !== undefined && sent + json.length <= limit) return JSON.parse(json) as AgentWorkflowRunOutput;
  if (held !== undefined) {
    const named = jsonText({ ...run, checkpoints: run.checkpoints.map((checkpoint) => held.has(checkpoint) ? { id: checkpoint.id } : checkpoint) });
    if (named !== undefined && sent + named.length <= limit) return JSON.parse(named) as AgentWorkflowRunOutput;
  }
  return {
    id: run.id, workflowId: run.workflowId, traceId: run.traceId, status: "failed", startedAt: run.startedAt, endedAt: run.endedAt,
    supersteps: run.supersteps, output: { error: runResultTooLargeMessage(json === undefined ? undefined : sent + json.length, limit) }, steps: [], checkpoints: []
  };
}

/**
 * Whether a workflow has a node that runs another workflow: a `workflow` or `map` node, or any node that carries a workflow in its
 * config. A level nested further down always shows as such a node in the level above, so the entry's own nodes are enough.
 */
function nestsWorkflows(workflow: { readonly nodes?: readonly { readonly kind?: string; readonly config?: unknown }[] } | undefined): boolean {
  return (workflow?.nodes ?? []).some((node) => node.kind === "workflow" || node.kind === "map"
    || (typeof node.config === "object" && node.config !== null && typeof (node.config as { workflow?: unknown }).workflow === "object"));
}
