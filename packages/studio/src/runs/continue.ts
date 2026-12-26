// Continue: one concern. An interrupted or paused run carries on from its last durable checkpoint under the
// same run id. The claim is atomic in the dev store (one conditional UPDATE), so of two concurrent Continues
// exactly one proceeds; a run whose core record is `waiting` (a breakpoint pause, or an interrupted resume)
// also takes, or recovers, core's claim on that record before anything executes.

import {
  canonicalJson, claimWaitingWorkflowRun, continueWorkflowRunRecord, releaseWorkflowRunClaim, saveClaimedWorkflowRun,
  workflowRunApprovalRequests, workflowRunBreakpointPause, workflowRunClaimId, workflowRunRecord, WorkflowRunClaimError, SqliteWorkflowRunStore, PostgresWorkflowRunStore,
  type AgentWorkflow, type AgentWorkflowCheckpoint, type AgentWorkflowRunInput, type AgentWorkflowRunOutput, type JsonObject, type JsonValue, type WorkflowBreakpoints,
  type WorkflowRunRecord, type WorkflowRunStore
} from "@omega/core";
import { publishedRequestMetadata, StudioProtocolError, type StudioContinueRequest, type StudioResumeRequest, type StudioRunStatus } from "@omega/studio-protocol";
import { bridgeEditCheckpoint, isBridgeWorkflow, type BridgePendingInterruptsApp, type BridgeThreadHistoryApp } from "@omega/studio-adapter-bridge";
import { isOmegaAgentWorkflow } from "../chat/omega-agent-admission.js";
import { boundApprovalReceipts } from "../interrupts/bound-approvals.js";
import { isLangGraphCommandKey, langGraphInterruptKeys, langGraphPausesAt, STUDIO_LANGGRAPH_ANSWERS } from "../interrupts/langgraph-pause.js";
import { ownField } from "../own-fields.js";
import type { StudioSelectedApproval } from "../resume-input.js";
import type { StudioWorkflowFixture } from "../server.js";
import { revisionOwner } from "../store/revision-ownership.js";
import { pendingApprovalDecisions, reaskHandoffApprovals, reaskOmegaAgentApproval, type StudioIndexedApprovalInput } from "./approval-recovery.js";
import { assertAdapterBreakpoints, assertStudioBreakpoints, discardUnsupportedBreakpoints, type StudioBreakpointSource } from "./breakpoint-source.js";
import type { StudioResumePoint } from "./executor.js";
import { answersToSend, asksUnrecorded, continuedCuts, cutOffAnswer, endNotRecorded, fromThreadState, newestStep, withNewestAnswers } from "./cut-off-answer.js";
import { recoverInterruptedRun } from "./interrupted-recovery.js";
import { importLegacyRun, type LegacyStudioRuns } from "./legacy-runs.js";
import { recordToSave } from "./long-run-record.js";
import { persistedInput, type StudioRunAttempt } from "./checkpoint-persistence.js";
import type { StudioRunIndexEntry, StudioRunOwner, StudioRunStart } from "./run-index.js";
import type { StudioGatedRunWrites, StudioRunEventStore, StudioRunIndexStore } from "./run-store.js";
import { hasSqliteRunCore, sqliteRunCore } from "./sqlite-run-store.js";

// Replay support is derived from the live child (its LangGraph packages among them), not a change to the executable envelope.
// Keep every other declaration (and unknown capability values) in the identity check, including for non-bridge workflows.
export function sameStudioContinuationWorkflow(recorded: AgentWorkflow, current: AgentWorkflow): boolean {
  const identity = (workflow: AgentWorkflow): AgentWorkflow => {
    if (!isBridgeWorkflow(workflow)) return workflow;
    const metadata = { ...workflow.metadata };
    if (metadata.bridgeCheckpointReplay === "idle-root-sdk-v1") delete metadata.bridgeCheckpointReplay;
    if (metadata.bridgeSubgraphReplay === "declared-subgraph-v1") delete metadata.bridgeSubgraphReplay;
    if (metadata.bridgePendingInterrupts === "head-v1") delete metadata.bridgePendingInterrupts;
    if (metadata.bridgeStateEdit === "native-update-only-v1") delete metadata.bridgeStateEdit;
    if (metadata.bridgeStateEditContinue === "idle-root-sdk-v1") delete metadata.bridgeStateEditContinue;
    return { ...workflow, metadata };
  };
  // A record in Postgres holds U+FFFD where the project has a NUL or half of an emoji (core's jsonb-text.ts): the same workflow.
  const kept = (workflow: AgentWorkflow): string => canonicalJson(identity(workflow))
    .replace(/\\(?:u0000|ud[89a-f][0-9a-f]{2}|[^])/g, (escape) => (escape.length > 2 ? "\ufffd" : escape));
  return kept(recorded) === kept(current);
}

const SOURCE = "omega-studio-continue";

export { indexResumeApprovals } from "./approval-recovery.js";

export interface StudioContinueContext {
  readonly fixture: StudioWorkflowFixture;
  readonly runs: WorkflowRunStore;
  readonly index: StudioRunIndexStore;
  readonly events: StudioRunEventStore;
  readonly legacy?: LegacyStudioRuns;
  readonly breakpoints?: StudioBreakpointSource;
}

/** A claimed Continue, ready to execute. */
export interface StudioContinuation {
  readonly runId: string;
  readonly owner: StudioRunOwner;
  /** The durable record the result is written onto (core's, or one built from the index snapshot). */
  readonly base: WorkflowRunRecord;
  readonly input: AgentWorkflowRunInput;
  readonly approvals?: readonly StudioSelectedApproval[];
  readonly from: StudioResumePoint;
  readonly breakpoints?: WorkflowBreakpoints;
  readonly coreClaimId?: string;
  /** True when this Continue took core's claim itself (not recovered from a dead attempt of the run). */
  readonly coreClaimTaken: boolean;
  /** Restored if the claim is given back before anything executes. */
  readonly prior: Pick<StudioRunIndexEntry, "status" | "interruptedAt">;
}

/** A bridged question's answer a Continue sends: the interrupt's key and the answer (decisions.ts, once the native thread shows it pending). */
export interface StudioContinueAnswer {
  readonly key: string;
  readonly value: JsonValue;
}

const conflict = (message: string, details?: Record<string, unknown>) => new StudioProtocolError("invalid_run", message, 409, details);

const pausesPendingIds = (pauses: ReturnType<typeof langGraphPausesAt> extends infer R ? (R extends { pauses: infer P } ? P : never) | undefined : never): string[] =>
  (pauses ?? []).flatMap((pause) => (pause.kind === "interrupt" && pause.id !== null ? [pause.id] : []));

export function interruptPending(runId: string, checkpointId: string, pendingInterruptIds: readonly string[]) {
  return conflict(`Run ${runId} is waiting for an answer to its pending question (interrupt); Continue does not answer it; answer the pending question through ${answerRoute(runId)}.`,
    { refusal: "interrupt_pending", runId, checkpointId, pendingInterruptIds, answerRoute: answerRoute(runId) });
}

const answerRoute = (runId: string) => `/studio/v1/runs/${encodeURIComponent(runId)}/resume`;

/**
 * An explicit Continue answer, as the resume that applies it. It must name a pending interrupt id and the head
 * checkpoint it saw: a moved head or an id that is not pending is 409, and nothing is claimed or run here.
 */
export async function continueAnswerAsResume(ctx: Pick<StudioContinueContext, "index">, runId: string, request: StudioContinueRequest): Promise<StudioResumeRequest> {
  const answer = request.answer;
  if (answer === undefined) throw new Error("continueAnswerAsResume needs an answer");
  const entry = await ctx.index.get(runId);
  if (entry === undefined) throw new StudioProtocolError("not_found", `run ${runId} was not found`, 404);
  const checkpoint = entry.checkpoints.at(-1);
  if (entry.lastCheckpointId === undefined || request.checkpointId !== entry.lastCheckpointId) {
    throw conflict(`Run ${runId} is at checkpoint ${entry.lastCheckpointId ?? "none"}, not ${request.checkpointId}; reload it before answering.`);
  }
  const pending = pausesPendingIds(langGraphPausesAt(entry.workflow, entry.steps, checkpoint)?.pauses);
  if (!pending.includes(answer.interruptId)) {
    throw conflict(`Run ${runId} has no pending interrupt ${answer.interruptId}.`,
      { refusal: "interrupt_not_pending", runId, checkpointId: entry.lastCheckpointId, pendingInterruptIds: pending });
  }
  return { checkpointId: entry.lastCheckpointId, command: { resume: { [answer.interruptId]: answer.value } } };
}

/** Validates and atomically claims a Continue. Nothing executes, and on refusal nothing stays claimed. */
export async function claimStudioContinuation(
  ctx: StudioContinueContext, runId: string, request: StudioContinueRequest, owner: StudioRunOwner, answer?: StudioContinueAnswer
): Promise<StudioContinuation> {
  owner = revisionOwner(owner) ?? owner;
  assertAdapterBreakpoints(ctx.fixture.workflow, request.breakpoints);
  // Insert-if-absent migration of the pre-index runs file: it never replaces a core record, so it runs before the
  // ownership fence (no attempt owns the run yet).
  await importLegacyRun(ctx.runs, ctx.legacy, runId);
  ctx = revisionContext(ctx, owner);
  let entry = await ctx.index.get(runId) ?? await adoptPausedRecord(ctx, runId, owner);
  if (entry !== undefined && await recoverInterruptedRun(ctx.index, entry)) entry = await ctx.index.get(runId);
  if (entry === undefined) throw new StudioProtocolError("not_found", `run ${runId} was not found`, 404);
  if (entry.status === "waiting" && isBridgeWorkflow(entry.workflow)) {
    const waiting = entry.checkpoints.at(-1), at = langGraphPausesAt(entry.workflow, entry.steps, waiting)?.pauses;
    if (waiting !== undefined && entry.lastCheckpointId !== undefined && at !== undefined && at.some((pause) => pause.kind === "interrupt")) {
      throw interruptPending(runId, entry.lastCheckpointId, pausesPendingIds(at));
    }
  }
  if (entry.status !== "interrupted" && entry.status !== "paused") throw conflict(notContinuable(runId, entry.status), { status: entry.status });
  const checkpoint = newestStep(entry);
  const markedEdit = entry.input.metadata?.studioBridgeStateEdit !== undefined;
  const legacyEdit = entry.workflow.metadata?.bridgeFramework === "langgraph" && entry.workflow.metadata.bridgeState === "native"
    && nativeStateEditEnvelope(entry.input.input);
  const forkEdit = checkpoint?.state.bridge;
  if (isBridgeWorkflow(entry.workflow) && forkEdit !== null && typeof forkEdit === "object" && !Array.isArray(forkEdit)
      && forkEdit.studioFork === "state-edit-continue") {
    throw conflict("This forked state edit has an uncertain outcome; Continue cannot apply the edit again. Read native history before another edit.",
      { refusal: "bridge_state_edit_uncertain" });
  }
  if (isBridgeWorkflow(entry.workflow) && (markedEdit || legacyEdit)) {
    const bridge = checkpoint?.state.bridge;
    if (!markedEdit || checkpoint === undefined || bridge === null || typeof bridge !== "object" || Array.isArray(bridge)
        || bridge.stateEdit !== "native-update-only-v1"
        || bridgeEditCheckpoint(checkpoint, entry.workflow.id, ownField(entry.input, "sessionId")) === undefined) {
      throw conflict("This native state edit has an uncertain outcome; Continue cannot replay update_state. Read native history before another edit.",
        { refusal: "bridge_state_edit_uncertain" });
    }
  }
  if (checkpoint === undefined || entry.lastCheckpointId === undefined) {
    // A LangGraph entry without checkpoint replay reports no checkpoints: the graph may have stopped at any step.
    if (entry.workflow.metadata?.bridgeFramework === "langgraph" && entry.workflow.metadata.bridgeCheckpointReplay === undefined) {
      throw conflict(`Run ${runId} cannot be continued: Omega could not read this graph's checkpoints when it ran, so it does not know which steps finished. `
        + (ctx.fixture.workflow.metadata?.bridgeCheckpointReplay === undefined ? "The server says why when it starts. " : "") // It can read them by now.
        + "Start the run again; every step runs again from the first one.");
    }
    if (entry.workflow.metadata?.bridgeFramework === "langgraph" && ownField(entry.input, "sessionId") === undefined) {
      throw conflict(`Run ${runId} ran without a thread, so none of its checkpoints were kept and it cannot be continued. Start it again; a run on a thread can be continued after it is cut off.`);
    }
    throw conflict(`Run ${runId} stopped before its first checkpoint, so there is nothing to continue from; start it again.`);
  }
  if (request.checkpointId !== undefined && request.checkpointId !== entry.lastCheckpointId) {
    throw conflict(`Run ${runId} is at checkpoint ${entry.lastCheckpointId}, not ${request.checkpointId}; reload it before continuing.`);
  }
  if (!sameStudioContinuationWorkflow(entry.workflow, ctx.fixture.workflow)) {
    throw conflict("Workflow changed since this run; load its original workflow before continuing");
  }
  // A LangGraph run that was cut off goes on by replaying its last checkpoint. A process that cannot read it (the packages
  // changed) finds nothing to go on from and ends the run for good, so refuse before the claim. A run that waits at a
  // pause needs no replay.
  if (ownField(checkpoint, "phase") !== "waiting" && entry.workflow.metadata?.bridgeCheckpointReplay !== undefined
      && ctx.fixture.workflow.metadata?.bridgeCheckpointReplay === undefined) {
    throw conflict(`Run ${runId} cannot be continued now: Omega cannot read this graph's checkpoints, most often because of LangGraph packages it was not tested with. `
      + "Nothing ran, and the run is kept as it is. The server says at start which packages to install; continue the run once it runs with them.",
    { refusal: "bridge_checkpoint_unreadable", runId, checkpointId: entry.lastCheckpointId });
  }
  if (request.breakpoints !== undefined) assertStudioBreakpoints(ctx.fixture.workflow, request.breakpoints);
  // A bridged agent resumes with the dispatched input as the answer to its pending question, and Continue would
  // dispatch the run's original input. Only a decision on that question carries the run on.
  // Refused after the read-only checks and before the first write (dropping breakpoints the adapter cannot run).
  // A LangGraph breakpoint pause ({ breakpoint, node }) asks nothing: Continue carries it on as before. An interrupted
  // answer-resume is refused too, unless the native thread has shown what became of its answer (continuedCuts, by the request).
  // Such an attempt records the checkpoint it began at, the one the question was asked at: the run still stands at the question.
  const sent = answer === undefined ? continuedCuts.get(request) : undefined;
  const goesOn = sent !== undefined && sent.keys.length === 0;
  const start = goesOn || (answer === undefined && sent === undefined) ? checkpoint : cutOffAnswer(entry)?.checkpoint ?? checkpoint;
  const pauses = langGraphPausesAt(entry.workflow, entry.steps, start)?.pauses;
  const breakpointOnly = pauses !== undefined && pauses.every((pause) => pause.kind === "breakpoint");
  const keys = answer === undefined ? sent?.keys ?? [] : [answer.key];
  const waitsFor = langGraphInterruptKeys(entry.workflow, entry.steps, start);
  const answering = keys.length > 0 && keys.every((key) => waitsFor.includes(key) || (sent !== undefined && isLangGraphCommandKey(key)));
  if ((answer !== undefined || sent !== undefined) && !answering && !goesOn) {
    throw conflict(`Run ${runId} no longer waits for this question; nothing was sent.`, { refusal: "bridge_answer_not_pending", runId });
  }
  if (isBridgeWorkflow(entry.workflow) && ownField(start, "phase") === "waiting" && !breakpointOnly && !answering && !goesOn) {
    // K1: Continue never answers. The pending interrupt ids and the answer route are named; nothing ran, nothing changed.
    // (Studio's decision path above carries its own answer for the same question, checked against the native thread.)
    throw interruptPending(runId, entry.lastCheckpointId, pausesPendingIds(pauses));
  }
  const discarded = await discardUnsupportedBreakpoints(ctx, entry.workflow, runId, owner);
  const breakpoints = request.breakpoints ?? (discarded ? undefined : entry.breakpoints);
  const prior = { status: entry.status, ...(entry.interruptedAt === undefined ? {} : { interruptedAt: entry.interruptedAt }) };
  // The atomic claim. The reads above are awaited, so another caller may claim meanwhile; what keeps the claim exactly-once
  // is its SQL fence (status IN (interrupted, paused) at the checkpoint read above, in one conditional UPDATE).
  const lastCheckpointId = entry.lastCheckpointId;
  // sync: revisionWrite runs its callback inside one revision-ownership SQLite write (withCurrentAdmission/withAttempt).
  // A store without a SQLite core (Postgres) writes through its promises, a managed owner's in the matching revision gate.
  const sync = hasSqliteRunCore(ctx.index, ctx.events) ? sqliteRunCore(ctx.index, ctx.events) : undefined;
  const claimed = sync !== undefined
    ? revisionWrite(ctx.index, owner, undefined, () => sync.index.claim(runId, owner, {
      from: ["interrupted", "paused"], lastCheckpointId, at: new Date().toISOString()
    }))
    : await asyncRevisionWrite(ctx, owner, undefined, (writes) => writes.claim(runId, owner, {
      from: ["interrupted", "paused"], lastCheckpointId, at: new Date().toISOString()
    }));
  if (!claimed) {
    throw conflict(`Run ${runId} is already being continued by another caller.`, { refusal: "already_claimed" });
  }
  let core: { readonly claimId: string; readonly taken: boolean } | undefined;
  try {
    // Another attempt could have claimed and stopped at this checkpoint since the pre-claim read.
    const owned = await ctx.index.get(runId);
    if (owned?.owner?.attempt !== owner.attempt) throw conflict(`Run ${runId} lost its Continue claim.`);
    const record = await ctx.runs.get(runId);
    core = record === undefined ? undefined : await claimCoreRecord(ctx, record, owned);
    if (sync !== undefined) {
      revisionWrite(ctx.index, owner, runId, () => sync.index.attach(runId, owner, {
        ...(core === undefined ? {} : { coreClaimId: core.claimId }),
        ...(request.breakpoints === undefined ? {} : { breakpoints: request.breakpoints })
      }));
    } else {
      const claimId = core?.claimId;
      await asyncRevisionWrite(ctx, owner, runId, (writes) => writes.attach(runId, owner, {
        ...(claimId === undefined ? {} : { coreClaimId: claimId }),
        ...(request.breakpoints === undefined ? {} : { breakpoints: request.breakpoints })
      }));
    }
    const { studioApprovalRecovery: recovery, ...indexedInput } = owned.input as StudioIndexedApprovalInput;
    const recoveringAtSource = core?.taken === false && record?.run.checkpoints.at(-1)?.id === start.id;
    // Only a versioned pending record for this claim and checkpoint proves dispatch did not start.
    const decisions = recoveringAtSource ? pendingApprovalDecisions(recovery, core?.claimId, start.id) : undefined;
    const approvals = decisions !== undefined && record !== undefined ? workflowRunApprovalRequests(record).flatMap((gate) => {
      const value = ownField(decisions, gate.id);
      return value === undefined ? [] : [{ gate, value }];
    }) : [];
    // The index may have stored a new checkpoint before the interrupted attempt could replace the claimed core record.
    // Review the consumed gate at its source, but keep the indexed checkpoint history through the head.
    const source = record?.run.checkpoints.at(-1);
    const reask = core?.taken === false && source !== undefined && isOmegaAgentWorkflow(owned.workflow)
      ? reaskOmegaAgentApproval(source, runId, recovery, core.claimId) : undefined;
    const index = owned.checkpoints.findIndex((item) => item.id === start.id);
    const from: StudioResumePoint = {
      checkpoint: goesOn ? fromThreadState(start) : reask ?? (recoveringAtSource && decisions === undefined ? reaskHandoffApprovals(start) : start),
      previousSteps: owned.steps.filter((step) => step.superstep <= start.superstep),
      previousCheckpoints: owned.checkpoints.slice(0, index + 1),
      ...(reask === undefined ? {} : { runId }),
      ...(answering ? { answers: keys } : {}),
      ...(ownField(request, "allowUnfingerprintedCheckpoint") === true ? { allowUnfingerprintedCheckpoint: true } : {})
    };
    const priorResumes = indexedInput.metadata === undefined ? undefined : ownField(indexedInput.metadata, "workflowResumes");
    const input: AgentWorkflowRunInput = answer === undefined ? withNewestAnswers(indexedInput, sent?.newest) : { ...indexedInput, metadata: {
      ...indexedInput.metadata,
      workflowResumes: { ...(isJsonObject(priorResumes) ? priorResumes : {}), [answer.key]: answer.value },
      [STUDIO_LANGGRAPH_ANSWERS]: { checkpointId: start.id, keys: [answer.key] }
    } };
    // The record the result is written onto carries every event the log holds, so a stored replay of the
    // finished run shows exactly the ids its live viewers saw (including an interrupted attempt's events).
    if (record !== undefined) {
      if (sync !== undefined) revisionWrite(ctx.index, owner, runId, () => sync.events.catchUp(runId, record.streamEvents));
      else await asyncRevisionWrite(ctx, owner, runId, (writes) => writes.catchUp(runId, record.streamEvents));
    }
    const logged = (await ctx.events.list(runId)).map((item) => item.event);
    return {
      runId, owner, input, from, prior, coreClaimTaken: core?.taken ?? false,
      base: record === undefined ? snapshotRecord(entry, from, logged) : { ...record, streamEvents: logged },
      ...(approvals.length === 0 ? {} : { approvals }),
      ...(breakpoints === undefined ? {} : { breakpoints }),
      ...(core === undefined ? {} : { coreClaimId: core.claimId })
    };
  } catch (error) {
    if (core?.taken === true) await releaseWorkflowRunClaim(ctx.runs, runId, core.claimId).catch(() => undefined);
    if (sync !== undefined) revisionWrite(ctx.index, owner, runId, () => sync.index.release(runId, owner, prior.status, prior.interruptedAt));
    else await asyncRevisionWrite(ctx, owner, runId, (writes) => writes.release(runId, owner, prior.status, prior.interruptedAt));
    throw error;
  }
}

/**
 * Gives back a claim that never executed. A core claim recovered from a dead attempt stays held: that attempt
 * may have had side effects, so only explicit recovery may release it.
 */
export async function releaseStudioContinuation(ctx: StudioContinueContext, continuation: StudioContinuation): Promise<void> {
  const owner = Object.hasOwn(continuation, "owner") ? continuation.owner : undefined;
  const runId = Object.hasOwn(continuation, "runId") ? continuation.runId : undefined;
  if (owner === undefined || typeof runId !== "string") throw new Error("Revision ownership lost");
  ctx = revisionContext(ctx, owner);
  if (continuation.coreClaimTaken && continuation.coreClaimId !== undefined) {
    await releaseWorkflowRunClaim(ctx.runs, continuation.runId, continuation.coreClaimId);
  }
  // sync: inside revisionWrite's one revision-ownership SQLite write; a store without a SQLite core writes through its promises.
  if (hasSqliteRunCore(ctx.index, ctx.events)) {
    revisionWrite(ctx.index, owner, runId, () => sqliteRunCore(ctx.index, ctx.events).index.release(continuation.runId, continuation.owner, continuation.prior.status, continuation.prior.interruptedAt, continuation.coreClaimTaken));
    return;
  }
  await asyncRevisionWrite(ctx, owner, runId, (writes) =>
    writes.release(continuation.runId, continuation.owner, continuation.prior.status, continuation.prior.interruptedAt, continuation.coreClaimTaken));
}

/** Writes the continuation onto the durable run id: under core's claim, or as the run's first core record. */
export async function saveStudioContinuation(
  ctx: StudioContinueContext, continuation: StudioContinuation, run: AgentWorkflowRunOutput, events: readonly JsonObject[]
): Promise<WorkflowRunRecord> {
  const owner = Object.hasOwn(continuation, "owner") ? continuation.owner : undefined;
  if (owner === undefined) throw new Error("Revision ownership lost");
  ctx = revisionContext(ctx, owner);
  const create = recordToSave(continueWorkflowRunRecord({
    record: continuation.base, workflow: ctx.fixture.workflow, input: continuation.input, run, streamEvents: events,
    checkpointId: continuation.from.checkpoint.id, source: SOURCE,
    metadata: boundApprovalReceipts(continuation.base, continuation.input)
  }));
  if (continuation.coreClaimId !== undefined) return saveClaimedWorkflowRun(ctx.runs, create, continuation.coreClaimId);
  if (typeof ctx.runs.saveIf !== "function") return ctx.runs.save(create);
  const saved = await ctx.runs.saveIf(continuation.runId, (current) => current === undefined ? create : undefined);
  if (saved === undefined) throw new Error(`run ${continuation.runId} gained a record from another writer while it was continued`);
  return saved;
}

// A stored record paused at a breakpoint with no index row (written by another tool, or imported): index it.
async function adoptPausedRecord(ctx: StudioContinueContext, runId: string, owner: StudioRunOwner): Promise<StudioRunIndexEntry | undefined> {
  const record = await ctx.runs.get(runId);
  if (record === undefined) return undefined;
  if (await ctx.index.get(runId) === undefined && workflowRunBreakpointPause(record.run) !== undefined) {
    const start = {
      id: record.id, workflowId: record.workflowId, traceId: record.traceId, executionId: record.run.id,
      createdAt: record.createdAt, startedAt: record.startedAt, workflow: record.workflow, input: record.input,
      steps: record.run.steps, checkpoints: record.run.checkpoints, status: "paused" as const
    };
    if (hasSqliteRunCore(ctx.index, ctx.events)) {
      // sync: inside revisionWrite's one revision-ownership SQLite write.
      const sync = sqliteRunCore(ctx.index, ctx.events);
      revisionWrite(ctx.index, owner, undefined, () => {
        if (sync.index.get(runId) !== undefined) return;
        sync.events.catchUp(runId, record.streamEvents);
        sync.index.start(start, undefined);
      });
    } else {
      // A store without a SQLite core: the same three steps through its promises, a managed owner's in one revision gate.
      await asyncRevisionWrite(ctx, owner, undefined, async (writes) => {
        if (await writes.get(runId) !== undefined) return;
        await writes.catchUp(runId, record.streamEvents);
        await writes.start(start, undefined);
      });
    }
  }
  const entry = await ctx.index.get(runId);
  if (entry === undefined) throw conflict(notContinuable(runId, record.status), { status: record.status });
  return entry;
}

/** No promise crosses a Studio transaction; each post-await write rechecks the persisted lease. */
function revisionWrite<T>(index: StudioRunIndexStore, owner: StudioRunOwner, runId: string | undefined, write: () => T): T {
  const expected = revisionOwner(owner);
  if (expected === undefined) return write();
  return runId === undefined ? index.revisionOwnership.withCurrentAdmission(expected.runtime, write)
    : index.revisionOwnership.withAttempt(runId, expected, write);
}

/** A run's row that a resume made its own before it claimed core's record, and what stood in it. */
export interface OpenedRun {
  readonly prior: StudioRunIndexEntry;
  /** The id that core's claim gets: the row names it before the claim is there. */
  readonly claimId: string;
}

/**
 * Makes the run's row this attempt's, with the answers it takes, before core's record is claimed and before the agent gets anything. A server
 * that dies from here on leaves a run that is cut off, which Continue carries on, and never one that waits behind a claim nobody holds any
 * more. Undefined when the row is not as `prior` any more: core's claim says what is wrong then.
 */
export async function openResumedRun(
  ctx: Pick<StudioContinueContext, "index" | "events">, prior: StudioRunIndexEntry, attempt: Extract<StudioRunAttempt, { readonly kind: "resume" }>, owner: StudioRunOwner
): Promise<OpenedRun | undefined> {
  const { record } = attempt;
  const start: StudioRunStart = {
    id: prior.id, workflowId: prior.workflowId, traceId: record.traceId ?? prior.traceId, executionId: prior.executionId ?? prior.id,
    createdAt: record.createdAt, startedAt: record.startedAt ?? prior.startedAt, workflow: attempt.workflow, input: persistedInput(attempt.input),
    ...(attempt.breakpoints === undefined ? {} : { breakpoints: attempt.breakpoints }),
    steps: record.run.steps, checkpoints: record.run.checkpoints, coreClaimId: attempt.coreClaimId, startMetadata: record.input.metadata ?? {}
  };
  const asBefore = (now: StudioRunIndexEntry | undefined): boolean => now?.status === prior.status && now.lastCheckpointId === prior.lastCheckpointId;
  const opened = hasSqliteRunCore(ctx.index, ctx.events) ? revisionWrite(ctx.index, owner, undefined, () => {
    const { index } = sqliteRunCore(ctx.index, ctx.events);
    if (!asBefore(index.get(prior.id))) return false;
    index.start(start, owner);
    return true;
  }) : await asyncRevisionWrite(ctx, owner, undefined, async (writes) => {
    if (!asBefore(await writes.get(prior.id))) return false;
    await writes.start(start, owner);
    return true;
  });
  return opened ? { prior, claimId: attempt.coreClaimId } : undefined;
}

/**
 * Puts an opened row back as it was, input included, when nothing ran: core refused the claim, or the agent the answer. A core claim is given
 * back before this. Three writes, as only a start writes the input: the attempt is given back, the old row is written, and that is given back
 * too. A row that is another attempt's by now stays as it is.
 */
export async function putBackResumedRun(ctx: Pick<StudioContinueContext, "index" | "events">, prior: StudioRunIndexEntry, owner: StudioRunOwner): Promise<void> {
  const { id, status, interruptedAt } = prior;
  if ((await ctx.index.get(id))?.owner?.attempt !== owner.attempt) return;
  const start: StudioRunStart = { ...prior, executionId: prior.executionId ?? id, status: "running" };
  if (hasSqliteRunCore(ctx.index, ctx.events)) {
    const { index } = sqliteRunCore(ctx.index, ctx.events);
    revisionWrite(ctx.index, owner, id, () => index.release(id, owner, status, interruptedAt, true));
    revisionWrite(ctx.index, owner, undefined, () => index.start(start, owner));
    revisionWrite(ctx.index, owner, id, () => index.release(id, owner, status, interruptedAt));
    return;
  }
  await asyncRevisionWrite(ctx, owner, id, (writes) => writes.release(id, owner, status, interruptedAt, true));
  await asyncRevisionWrite(ctx, owner, undefined, (writes) => writes.start(start, owner));
  await asyncRevisionWrite(ctx, owner, id, (writes) => writes.release(id, owner, status, interruptedAt));
}

/** The writes Continue makes on a store without a SQLite core. */
type ContinueWrites = Pick<StudioGatedRunWrites, "get" | "claim" | "attach" | "release" | "catchUp" | "start">;

/**
 * revisionWrite on a store without a SQLite core (Postgres): an owner without a runtime writes through the store's own
 * promises; a managed owner's write runs inside the store's revision gate, the same gate revisionWrite chooses (the current
 * admission before the run is claimed, the run's attempt after), so its check and its writes commit together or not at all.
 */
async function asyncRevisionWrite<T>(
  ctx: Pick<StudioContinueContext, "index" | "events">, owner: StudioRunOwner, runId: string | undefined, write: (writes: ContinueWrites) => Promise<T>
): Promise<T> {
  const expected = revisionOwner(owner);
  if (expected === undefined) {
    return write({
      get: (id) => ctx.index.get(id),
      claim: (id, claimOwner, options) => ctx.index.claim(id, claimOwner, options),
      attach: (id, attachOwner, attachment) => ctx.index.attach(id, attachOwner, attachment),
      release: (id, releaseOwner, status, interruptedAt, dropCoreClaim) => ctx.index.release(id, releaseOwner, status, interruptedAt, dropCoreClaim),
      catchUp: (id, recorded) => ctx.events.catchUp(id, recorded),
      start: (start, startOwner) => ctx.index.start(start, startOwner)
    });
  }
  const gates = ctx.index.revisionGates;
  if (gates === undefined) throw new Error("Revision ownership lost");
  return runId === undefined ? gates.withCurrentAdmission(expected.runtime, write) : gates.withAttempt(runId, expected, write);
}

/** Reuse core's claim builders, but execute every save through core's own ownership transaction. */
function revisionContext(ctx: StudioContinueContext, owner: StudioRunOwner): StudioContinueContext {
  const expected = revisionOwner(owner);
  if (expected === undefined) return ctx;
  const runs = Object.hasOwn(ctx, "runs") ? ctx.runs : undefined;
  if (runs === undefined || !Object.hasOwn(ctx, "index") || !Object.hasOwn(ctx, "events") || !Object.hasOwn(ctx, "fixture")) {
    throw new Error("Revision ownership lost");
  }
  // Core's own stores (SQLite, and Postgres as a run store URL opens it) hold these as class methods, not own properties.
  const save = runs instanceof SqliteWorkflowRunStore ? SqliteWorkflowRunStore.prototype.saveIfOwned.bind(runs)
    : runs instanceof PostgresWorkflowRunStore ? PostgresWorkflowRunStore.prototype.saveIfOwned.bind(runs)
    : Object.hasOwn(runs, "saveIfOwned") && typeof runs.saveIfOwned === "function" ? runs.saveIfOwned.bind(runs) : undefined;
  const get = runs instanceof SqliteWorkflowRunStore ? SqliteWorkflowRunStore.prototype.get.bind(runs)
    : runs instanceof PostgresWorkflowRunStore ? PostgresWorkflowRunStore.prototype.get.bind(runs)
    : Object.hasOwn(runs, "get") && typeof runs.get === "function" ? runs.get.bind(runs) : undefined;
  const list = runs instanceof SqliteWorkflowRunStore ? SqliteWorkflowRunStore.prototype.list.bind(runs)
    : runs instanceof PostgresWorkflowRunStore ? PostgresWorkflowRunStore.prototype.list.bind(runs)
    : Object.hasOwn(runs, "list") && typeof runs.list === "function" ? runs.list.bind(runs) : undefined;
  if (save === undefined || get === undefined || list === undefined) throw new Error("Revision ownership requires a store with saveIfOwned");
  return { ...ctx, runs: {
    get,
    list,
    saveIf: (id, build) => save(id, expected, build),
    save: async (record) => {
      const run = Object.hasOwn(record, "run") ? record.run : undefined;
      const id = run !== undefined && Object.hasOwn(run, "id") ? run.id : undefined;
      if (typeof id !== "string") throw new Error("Revision ownership lost");
      const saved = await save(id, expected, () => record);
      if (saved === undefined) throw new Error("Revision ownership lost");
      return saved;
    }
  } };
}

// Core's claim on a waiting record: recover the one a dead attempt of this run held, or take a fresh one.
async function claimCoreRecord(
  ctx: StudioContinueContext, record: WorkflowRunRecord, entry: StudioRunIndexEntry
): Promise<{ readonly claimId: string; readonly taken: boolean }> {
  if (record.status !== "waiting") throw conflict(notContinuable(record.id, record.status), { status: record.status });
  const held = workflowRunClaimId(record);
  if (held !== undefined) {
    if (held === entry.coreClaimId) return { claimId: held, taken: false };
    throw conflict(`Run ${record.id} is claimed by another caller; it can be continued once that caller finishes or releases it.`);
  }
  if (typeof ctx.runs.saveIf !== "function") throw conflict("Studio Continue requires a store with atomic saveIf claims");
  try {
    const claim = await claimWaitingWorkflowRun(ctx.runs, record.id, { source: SOURCE, expectedCheckpointId: record.run.checkpoints.at(-1)?.id ?? "" });
    return { claimId: claim.claimId, taken: true };
  } catch (error) {
    if (error instanceof WorkflowRunClaimError) throw conflict(error.message, { refusal: error.refusal });
    throw new StudioProtocolError("storage_unavailable", `Could not claim run: ${error instanceof Error ? error.message : String(error)}`, 503,
      { retryable: true, operation: "claim", outcome: "unknown" });
  }
}

// The run as of its last durable checkpoint, as a core record Continue can write its result onto.
function snapshotRecord(entry: StudioRunIndexEntry, from: StudioResumePoint, events: readonly JsonObject[]): WorkflowRunRecord {
  const metadata = publishedRequestMetadata(Object.hasOwn(entry, "publishedMetadata") ? entry.publishedMetadata : undefined);
  return workflowRunRecord({
    workflow: entry.workflow,
    input: entry.input,
    run: {
      id: entry.id, workflowId: entry.workflowId, traceId: entry.traceId, status: "waiting",
      startedAt: entry.startedAt, endedAt: entry.updatedAt, supersteps: from.checkpoint.superstep + 1, output: null,
      steps: [...from.previousSteps], checkpoints: [...from.previousCheckpoints]
    },
    streamEvents: events,
    createdAt: entry.createdAt,
    ...(metadata === undefined ? {} : { metadata })
  });
}

// Older update-only attempts carried the executable envelope but no operation marker. Their outcome is
// not attributable safely: refuse rather than allowing an upgrade to replay that mutation as a generic run.
function nativeStateEditEnvelope(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 1
      || !Object.hasOwn(value, "__omega_command__")) return false;
  const command: unknown = (value as JsonObject).__omega_command__;
  return command !== null && typeof command === "object" && !Array.isArray(command)
    && Object.hasOwn(command, "update") && Object.hasOwn(command, "checkpoint_id")
    && typeof (command as JsonObject).checkpoint_id === "string"
    && Object.keys(command).every(key => ["update", "as_node", "checkpoint_id"].includes(key));
}

function notContinuable(runId: string, status: StudioRunStatus): string {
  if (status === "running") return `Run ${runId} is running; Continue applies once it is interrupted or paused.`;
  if (status === "waiting") return `Run ${runId} is waiting for an approval or reply; answer it with resume.`;
  return `Run ${runId} already ended (${status}); there is nothing to continue.`;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether the native thread still is where the run stopped at `checkpoint`. A run that recorded its native checkpoint compares
 * that one. A run made while Omega could not read the graph's checkpoints (packages it was not tested with) recorded none, or
 * only older ones: exactly the questions it waits for must be pending, compared by LangGraph's ids. Measured with langgraph
 * 1.2.21 to 1.3.6, a later turn of a loop, a replay, a new input, a state edit and a second interrupt() in one node each give a
 * new id. A compiled breakpoint has none, and the adapter goes on from wherever the thread is by then, so another run's step
 * could run: whether the thread is still at it is unknown.
 */
function nativeHeadNow(entry: StudioRunIndexEntry, checkpoint: AgentWorkflowCheckpoint | undefined, recorded: string | undefined,
  native: { readonly checkpointId: string | null; readonly interruptIds: readonly string[] }): "here" | "moved" | "unknown" {
  if (recorded !== undefined && entry.workflow.metadata?.bridgeCheckpointReplay !== undefined) return native.checkpointId === recorded ? "here" : "moved";
  const pauses = langGraphPausesAt(entry.workflow, entry.steps, checkpoint)?.pauses;
  if (pauses === undefined) return "moved";
  const questions = pauses.filter((pause) => pause.kind === "interrupt");
  if (questions.length === 0) return "unknown";
  return questions.length === new Set(native.interruptIds).size && questions.every((pause) => pause.id !== null && native.interruptIds.includes(pause.id)) ? "here" : "moved";
}

/** Where edits have moved the thread while its question still counts (the bridge's `edited_head`); undefined when no edit did. */
const editedHead = (native: object): unknown => ownField(native, "editedHead");

/**
 * Whether the bridge shows the very question that the run waits for as open: at the native checkpoint the run stopped at, under its own id.
 * `edit` is the native checkpoint of Studio's newest edit: a thread that stands anywhere else was changed by somebody else, and nobody
 * who answers has seen that. Anything unreadable is a no.
 */
export async function questionStillOpen(
  app: BridgePendingInterruptsApp | undefined, workflow: AgentWorkflow, entry: StudioRunIndexEntry | undefined, threadId: string, edit: string
): Promise<boolean> {
  if (app?.readBridgePendingInterrupts === undefined || entry === undefined || ownField(workflow.metadata ?? {}, "bridgePendingInterrupts") !== "head-v1") return false;
  const native = await app.readBridgePendingInterrupts(threadId);
  if (!("interruptIds" in native) || native.interruptIds.length === 0) return false;
  // No edited head: the run has asked anew behind the edit, and stands there like any other.
  const moved = editedHead(native);
  if (moved !== undefined && moved !== edit) return false;
  const questions = langGraphPausesAt(entry.workflow, entry.steps, entry.checkpoints.at(-1))?.pauses.filter((pause) => pause.kind === "interrupt") ?? [];
  let recorded: string | undefined;
  for (const checkpoint of [...entry.checkpoints].reverse()) {
    const bridge = checkpoint.state.bridge;
    const sdk = bridge !== null && typeof bridge === "object" && !Array.isArray(bridge) ? bridge.sdkCheckpoint : undefined;
    if (sdk !== null && typeof sdk === "object" && !Array.isArray(sdk) && typeof sdk.checkpointId === "string") { recorded = sdk.checkpointId; break; }
  }
  return questions.length > 0 && questions.every((pause) => pause.id !== null && native.interruptIds.includes(pause.id))
    && nativeHeadNow(entry, entry.checkpoints.at(-1), recorded, native) === "here";
}

const nobodyElse = (): Promise<void> => Promise.resolve();
const breakpointUnknown = (runId: string, checkpointId: string | undefined) =>
  conflict(`Run ${runId} waits at a breakpoint, and Omega could not read this graph's checkpoints when it stopped, so it cannot show that the thread is still there. `
    + "Nothing ran. Start the run again.", { refusal: "native_head_unknown", runId, checkpointId });

/**
 * K1, native head: read in the same request, with the thread's admission held, when the entry proves `pendingInterrupts`
 * (head-v1). Continue with any native interrupt pending is 409 interrupt_pending naming the NATIVE ids (even where Studio's
 * record shows only a breakpoint). An explicit answer must name an id pending at the native head and the native head must
 * still be the checkpoint the run recorded. An unreadable head fails closed. An entry without the capability keeps the
 * recorded-head check alone. A run that was cut off with an answer on its way is the exception: the thread shows whether the graph has
 * used it, and what is returned is what the Continue sends of it, by its keys (cut-off-answer.ts).
 */
export async function assertNativeHeadForContinue(
  app: (BridgePendingInterruptsApp & BridgeThreadHistoryApp) | undefined, entry: StudioRunIndexEntry | undefined, runId: string, threadId: string,
  request: StudioContinueRequest, older: () => Promise<void> = nobodyElse
): Promise<readonly string[] | undefined> {
  if (app?.readBridgePendingInterrupts === undefined || entry === undefined) { await older(); return undefined; }
  const native = await app.readBridgePendingInterrupts(threadId);
  if (!("interruptIds" in native)) {
    if (native.status === "unsupported") { await older(); return undefined; }
    throw conflict(`Run ${runId}'s native head could not be read (${native.status}); Continue was not dispatched. Try again.`,
      { refusal: "native_head_unreadable", runId });
  }
  // The newest recorded native root checkpoint id (the waiting checkpoint itself carries none).
  let recorded: string | undefined;
  for (const checkpoint of [...entry.checkpoints].reverse()) {
    const bridge = checkpoint.state.bridge;
    const sdk = bridge !== null && typeof bridge === "object" && !Array.isArray(bridge) ? bridge.sdkCheckpoint : undefined;
    if (sdk !== null && typeof sdk === "object" && !Array.isArray(sdk) && typeof sdk.checkpointId === "string") { recorded = sdk.checkpointId; break; }
  }
  if (request.answer === undefined) {
    const cut = cutOffAnswer(entry), keys = cut === undefined ? undefined : await answersToSend(app, cut, threadId, native);
    if (keys !== undefined) { await older(); return keys; }
    if (endNotRecorded(entry, native) || (native.interruptIds.length > 0 || Object.hasOwn(native, "underWay")) && await asksUnrecorded(app, entry, threadId, native)) { await older(); return []; }
    if (native.interruptIds.length > 0) { await older(); throw interruptPending(runId, entry.lastCheckpointId ?? "", native.interruptIds); }
    const last = newestStep(entry);
    if (ownField(last, "phase") === "waiting" && nativeHeadNow(entry, last, recorded, native) === "unknown") { await older(); throw breakpointUnknown(runId, entry.lastCheckpointId); }
    // The thread stands behind this run's last step: when a newer run took it there, going back would leave that one's work out.
    if (recorded !== undefined && native.checkpointId !== recorded) await older();
    return undefined;
  }
  // This answer names the head that it saw, so an edit since counts as a move, also when the question is still the same.
  if (editedHead(native) !== undefined || nativeHeadNow(entry, entry.checkpoints.at(-1), recorded, native) !== "here") {
    await older();
    throw conflict(`Run ${runId}'s native thread moved past checkpoint ${request.checkpointId ?? ""}; reload it before answering.`,
      { refusal: "native_head_moved", runId, checkpointId: entry.lastCheckpointId });
  }
  if (!native.interruptIds.includes(request.answer.interruptId)) {
    throw conflict(`Run ${runId} has no pending interrupt ${request.answer.interruptId}.`,
      { refusal: "interrupt_not_pending", runId, checkpointId: entry.lastCheckpointId, pendingInterruptIds: native.interruptIds });
  }
  return undefined;
}

/**
 * A resume without an answer sends the run's own first input on: right at a compiled breakpoint, but at a question the graph
 * would take it for the answer, and nobody gave one. Refused, as Continue is.
 */
export function assertResumeAnswers(entry: StudioRunIndexEntry | undefined, runId: string, request: StudioResumeRequest): void {
  if (entry === undefined || ownField(request, "command") !== undefined || ownField(request, "approval") !== undefined) return;
  const answers = request.metadata === undefined ? undefined : ownField(request.metadata, "workflowResumes");
  if (typeof answers === "object" && answers !== null && Object.keys(answers).length > 0) return;
  const pauses = langGraphPausesAt(entry.workflow, entry.steps, entry.checkpoints.at(-1))?.pauses;
  if (pauses?.some((pause) => pause.kind === "interrupt") !== true) return;
  throw conflict(`Run ${runId} is waiting for an answer to its pending question (interrupt), and this resume carries no answer. Nothing ran. `
    + 'Send the answer as "command": { "resume": <the answer> }. Only a run that waits at a breakpoint goes on without one.',
  { refusal: "interrupt_pending", runId, checkpointId: entry.lastCheckpointId, pendingInterruptIds: pausesPendingIds(pauses), answerRoute: answerRoute(runId) });
}

/**
 * Shared native-head anchor check for bridged LangGraph resume / decision / approval / batch routes:
 * when the entry advertises `bridgePendingInterrupts: "head-v1"` and offers `readBridgePendingInterrupts`,
 * verify that the native thread still is where the run stopped (nativeHeadNow) and that every
 * expected LangGraph interrupt id is still pending. Stale anchors or unreadable heads are rejected with 409.
 * `older` refuses a run that another one of its thread came after (runs/newest-run.ts): the only check where the thread
 * cannot be read, and the better reason where it moved.
 */
export async function assertNativeHeadForResume(
  app: { readonly readBridgePendingInterrupts?: (threadId: string) => Promise<unknown> } | undefined,
  workflow: AgentWorkflow,
  entry: StudioRunIndexEntry | undefined,
  runId: string,
  threadId: string,
  checkpointId?: string,
  expectedInterruptIds?: readonly string[],
  older: () => Promise<void> = nobodyElse,
  edit?: string
): Promise<void> {
  if (!isBridgeWorkflow(workflow)) return;
  const meta = workflow.metadata;
  if (meta === null || typeof meta !== "object" || ownField(meta, "bridgePendingInterrupts") !== "head-v1") return older();
  if (app?.readBridgePendingInterrupts === undefined || entry === undefined) return older();
  const native = await app.readBridgePendingInterrupts(threadId);
  if (native === null || typeof native !== "object" || !("interruptIds" in native)) {
    const status = native !== null && typeof native === "object" ? ownField(native, "status") : "invalid";
    if (status === "unsupported") return older();
    throw conflict(`Run ${runId}'s native head could not be read (${String(status)}); resume was not dispatched. Try again.`,
      { refusal: "native_head_unreadable", runId });
  }
  const ids = (native as { readonly interruptIds: unknown }).interruptIds;
  const head = (native as { readonly checkpointId?: unknown }).checkpointId;
  if (!Array.isArray(ids) || ids.length !== Object.keys(ids).length || !ids.every((id) => typeof id === "string") || typeof head !== "string" || head === "") {
    throw conflict(`Run ${runId}'s native head could not be read (invalid); resume was not dispatched. Try again.`,
      { refusal: "native_head_unreadable", runId });
  }
  const targetCheckpoint = checkpointId ?? entry.lastCheckpointId;
  let recorded: string | undefined;
  const targetIdx = targetCheckpoint === undefined ? entry.checkpoints.length - 1 : entry.checkpoints.findIndex((c) => c.id === targetCheckpoint);
  const scanEnd = targetIdx >= 0 ? targetIdx : entry.checkpoints.length - 1;
  for (let i = scanEnd; i >= 0; i -= 1) {
    const bridge = entry.checkpoints[i]!.state.bridge;
    const sdk = bridge !== null && typeof bridge === "object" && !Array.isArray(bridge) ? bridge.sdkCheckpoint : undefined;
    if (sdk !== null && typeof sdk === "object" && !Array.isArray(sdk) && typeof sdk.checkpointId === "string") { recorded = sdk.checkpointId; break; }
  }
  // `edit`: the edit that Studio made last. The admission has let the answer through with it; an edit of somebody else is a move.
  const now = editedHead(native) !== edit && editedHead(native) !== undefined ? "moved"
    : nativeHeadNow(entry, entry.checkpoints[scanEnd], recorded, { checkpointId: head, interruptIds: ids });
  if (now !== "here") await older();
  if (now === "unknown") throw breakpointUnknown(runId, targetCheckpoint ?? entry.lastCheckpointId);
  if (now === "moved") {
    throw conflict(`Run ${runId}'s native thread moved past checkpoint ${targetCheckpoint ?? ""}; reload it before resuming.`,
      { refusal: "native_head_moved", runId, checkpointId: targetCheckpoint ?? entry.lastCheckpointId });
  }
  if (expectedInterruptIds !== undefined && expectedInterruptIds.length > 0) {
    for (const id of expectedInterruptIds) {
      if (!ids.includes(id)) {
        throw conflict(`Run ${runId} has no pending interrupt ${id}.`,
          { refusal: "interrupt_not_pending", runId, checkpointId: targetCheckpoint ?? entry.lastCheckpointId, pendingInterruptIds: ids });
      }
    }
  }
}
