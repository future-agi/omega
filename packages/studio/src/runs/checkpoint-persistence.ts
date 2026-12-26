// Per-attempt durability: one concern. Every runner event of one execution attempt passes through a
// recorder, synchronously and before any subscriber sees it: the event is appended to the run's event log
// (giving its seq), the run's steps and checkpoints are tracked, and on every `workflow.checkpointed` the run
// as of that checkpoint is written to the run index. A crash therefore loses nothing a client was shown; a power cut can take
// the pieces of an answer that streamed since the last event of another kind (runs/event-log.ts isStreamedPiece).
// With durability `exit` neither the index nor the log keeps a checkpoint until the attempt settles: the log
// stores such an event without its checkpoint (runs/durability.ts) and gets the full event at the settle, in one
// transaction with the index, while followers in this server see it in full as it happens. A crash leaves no
// checkpoint anywhere on disk, which is what such a run then reports.

import {
  agentWorkflowStreamEventToJson, workflowRunBreakpointPause,
  type AgentWorkflow, type AgentWorkflowCheckpoint, type AgentWorkflowRunInput, type AgentWorkflowRunOutput,
  type AgentWorkflowStepResult, type AgentWorkflowStreamEvent, type JsonObject, type WorkflowBreakpoints, type WorkflowRunRecord
} from "@omega/core";
import { studioEventFromCore, type StudioRunStatus } from "@omega/studio-protocol";
import { runRowSync } from "./run-row.js";
import { revisionOwner } from "../store/revision-ownership.js";
import { approvalDispatchId } from "./approval-recovery.js";
import { sharingParts } from "./checkpoint-difference.js";
import { withUnsavedCheckpoint } from "./durability.js";
import type { StudioEventLog, StudioLoggedEvent } from "./event-log.js";
import type { StudioRunIndex, StudioRunOwner } from "./run-index.js";
import { onForgetRecorded, trackRecordedProgress } from "./recorded-progress.js";

/** How an attempt comes to own its run. */
export type StudioRunAttempt =
  /**
   * A new run: its id is the first event's run id, or `runId` when Studio gave it one while it was queued. A fork or
   * replay is a new run seeded with the steps and checkpoints it inherits, so its index row holds them from its first
   * checkpoint on (a Continue after a crash resumes with them).
   */
  | {
    readonly kind: "new"; readonly workflow: AgentWorkflow; readonly input: AgentWorkflowRunInput; readonly breakpoints?: WorkflowBreakpoints;
    readonly runId?: string; readonly createdAt?: string;
    readonly seed?: { readonly steps: readonly AgentWorkflowStepResult[]; readonly checkpoints: readonly AgentWorkflowCheckpoint[] };
  }
  /** A resume of a stored waiting record under a core claim. */
  | {
    readonly kind: "resume"; readonly record: WorkflowRunRecord; readonly workflow: AgentWorkflow; readonly input: AgentWorkflowRunInput;
    readonly coreClaimId: string; readonly breakpoints?: WorkflowBreakpoints;
  }
  /** A Continue that already claimed the run in the index, from these steps and checkpoints. */
  | {
    readonly kind: "continue"; readonly runId: string;
    readonly steps: readonly AgentWorkflowStepResult[]; readonly checkpoints: readonly AgentWorkflowCheckpoint[];
  };

/**
 * What recording one event answers: at once (the SQLite recorder, today's only one) or with a promise (a recorder on a
 * network database). Core's runner awaits the event hook, so either lets the run wait for the event to be stored.
 */
export type StudioRecordedEventResult = StudioRecordedEvent | PromiseLike<StudioRecordedEvent>;

export interface StudioRecordedEvent {
  readonly runId: string;
  readonly seq: number;
  readonly json: JsonObject;
}

/** A resume whose run's row is its own already (openResumedRun): the first event only adds which execution it is. */
export interface OpenedAttempt { readonly opened?: true }

export const isOpened = (attempt: StudioRunAttempt & OpenedAttempt): boolean => attempt.kind === "resume" && attempt.opened === true;

export class StudioRunRecorder {
  private durableId: string | undefined;
  private begun = false;
  private steps: AgentWorkflowStepResult[];
  private checkpoints: AgentWorkflowCheckpoint[];
  /** The lists were let go of: they are not the run any more, and are never written over the ones that are stored. */
  private forgot = false;
  /** Events stored without their checkpoint (durability `exit`), in full: written over the stored copies at the settle. */
  private readonly unsaved: StudioLoggedEvent[] = [];

  constructor(
    private readonly index: StudioRunIndex,
    private readonly events: StudioEventLog,
    readonly owner: StudioRunOwner,
    private attempt: StudioRunAttempt,
    /** False (durability `exit`): checkpoints reach the index only when the attempt settles (runs/durability.ts). */
    private readonly saveCheckpoints = true,
    private readonly projectEvent?: (event: JsonObject) => JsonObject
  ) {
    const base = attempt.kind === "new" ? attempt.seed : attempt.kind === "resume" ? attempt.record.run : attempt;
    this.steps = [...(base?.steps ?? [])];
    this.checkpoints = [...(base?.checkpoints ?? [])];
    this.durableId = attempt.kind === "new" ? attempt.runId : attempt.kind === "resume" ? attempt.record.id : attempt.runId;
    this.indexed(0);
    // New lists, not emptied ones: the run that was returned can hold these. Of how the attempt began, only its kind is asked again.
    onForgetRecorded(this, () => {
      this.forgot = true;
      this.steps = [];
      this.checkpoints = [];
      this.unsaved.length = 0;
      if (this.begun && this.durableId !== undefined) this.attempt = { kind: "continue", runId: this.durableId, steps: [], checkpoints: [] };
    });
  }

  /** The durable run id (known once the first event of a new run is recorded). */
  get runId(): string | undefined { return this.durableId; }

  /** Says how many of this attempt's checkpoints the run index holds now (runs/recorded-progress.ts). */
  private indexed(count: number): void { trackRecordedProgress(this, { steps: this.steps, checkpoints: this.checkpoints, indexed: count }); }

  /** Logs and indexes one event; throws (failing the attempt) when it cannot be made durable. */
  record(event: AgentWorkflowStreamEvent): StudioRecordedEvent {
    const owner = revisionOwner(this.owner);
    if (owner === undefined) return this.recordEvent(event);
    const begun = this.begun, durableId = this.durableId;
    const steps = this.steps.length, checkpoints = this.checkpoints.length, unsaved = this.unsaved.length;
    try {
      const write = () => this.recordEvent(event);
      if (!begun && Object.hasOwn(this.attempt, "kind") && this.attempt.kind !== "continue" && !isOpened(this.attempt)) {
        if (this.attempt.kind === "new") {
          const queuedId = Object.hasOwn(this.attempt, "runId") ? this.attempt.runId : undefined;
          const eventId = Object.hasOwn(event, "workflowRunId") ? event.workflowRunId : undefined;
          const id = queuedId ?? eventId;
          // Only a run the index holds as queued transfers ownership; a new run with a preassigned id is admitted normally.
          if (id !== undefined && runRowSync(this.index, id)?.status === "queued") {
            return this.index.revisionOwnership.withQueuedRun(id, owner.runtime, write);
          }
        }
        return this.index.revisionOwnership.withCurrentAdmission(owner.runtime, write);
      }
      if (durableId === undefined) throw new Error("Revision ownership lost");
      return this.index.revisionOwnership.withAttempt(durableId, owner, write);
    } catch (error) {
      this.begun = begun;
      this.durableId = durableId;
      this.steps.length = steps;
      this.checkpoints.length = checkpoints;
      this.unsaved.length = unsaved;
      throw error;
    }
  }

  private recordEvent(event: AgentWorkflowStreamEvent): StudioRecordedEvent {
    const compact = studioEventFromCore(event);
    const whole = this.projectEvent?.(compact) ?? compact;
    // This run's checkpoint shares what it has in common with the one before it, here and in every list that keeps it.
    const json = (event.path?.length ?? 0) > 0 || whole.checkpoint === undefined ? whole : { ...whole, checkpoint: sharingParts(this.checkpoints.at(-1), whole.checkpoint) };
    if (!this.begun) {
      this.durableId = this.begin(event);
      this.begun = true;
    }
    const runId = this.durableId!;
    const stored = this.saveCheckpoints ? json : withUnsavedCheckpoint(json);
    const approvalDispatch = this.attempt.kind === "new" ? undefined : approvalDispatchId(event);
    // A forwarded child event (non-empty path) is never this run's step or checkpoint: its record lives in the
    // parent step's childRuns. Studio's runner keeps subgraphs off; this keeps the index right if one arrives anyway.
    if ((event.path?.length ?? 0) > 0) {
      const seq = this.events.append(runId, this.owner.attempt, stored, approvalDispatch);
      if (stored !== json) this.unsaved.push({ seq, event: json });
      return { runId, seq, json };
    }
    // The log/client view is compact; the crash-recovery index must retain completed child archives and in-flight copies
    // (compact JSON drops those whole) even when this attempt never returns. Detach it from runner-owned objects.
    const durable = Object.hasOwn(json, "step") || Object.hasOwn(json, "checkpoint") || event.checkpoint !== undefined
      ? JSON.parse(JSON.stringify(agentWorkflowStreamEventToJson(event, true))) as JsonObject : json;
    const step = Object.getOwnPropertyDescriptor(durable, "step")?.value as AgentWorkflowStepResult | undefined;
    const checkpoint = sharingParts(json.checkpoint ?? this.checkpoints.at(-1), Object.getOwnPropertyDescriptor(durable, "checkpoint")?.value as AgentWorkflowCheckpoint | undefined);
    const saves = json.kind === "workflow.checkpointed" && this.saveCheckpoints && !this.forgot;
    const progress = () => {
      if (step !== undefined) this.steps.push(step);
      if (checkpoint !== undefined && !this.checkpoints.some((item) => item.id === checkpoint.id)) this.checkpoints.push(checkpoint);
    };
    let seq: number;
    if (saves) {
      // A checkpointed event and the index checkpoint it carries are one commit: the log and the index agree on disk.
      const steps = this.steps.length, checkpoints = this.checkpoints.length;
      try {
        seq = this.events.appendWith(runId, this.owner.attempt, stored, () => {
          progress();
          this.index.checkpoint(runId, this.owner, { steps: this.steps, checkpoints: this.checkpoints, at: event.timestamp });
        }, approvalDispatch);
      } catch (error) {
        this.steps.length = steps;
        this.checkpoints.length = checkpoints;
        throw error;
      }
      this.indexed(this.checkpoints.length);
    } else {
      seq = this.events.append(runId, this.owner.attempt, stored, approvalDispatch);
      progress();
    }
    if (stored !== json) this.unsaved.push({ seq, event: json });
    return { runId, seq, json };
  }

  /**
   * The attempt returned and core holds its record: record Studio's status for it (core's, `paused` at a
   * breakpoint, or `override`, such as `cancelled`) and release ownership.
   */
  settle(run: AgentWorkflowRunOutput, override?: StudioRunStatus): StudioRunStatus {
    const owner = revisionOwner(this.owner);
    if (owner === undefined || this.durableId === undefined) return this.settleRun(run, override);
    const unsaved = [...this.unsaved];
    try {
      return this.index.revisionOwnership.withAttempt(this.durableId, owner, () => this.settleRun(run, override));
    } catch (error) {
      this.unsaved.splice(0, this.unsaved.length, ...unsaved);
      throw error;
    }
  }

  private settleRun(run: AgentWorkflowRunOutput, override?: StudioRunStatus): StudioRunStatus {
    const status: StudioRunStatus = override ?? (workflowRunBreakpointPause(run) === undefined ? run.status : "paused");
    const runId = this.durableId;
    if (runId !== undefined) {
      const save = () => this.index.settle(runId, this.owner, status, { steps: run.steps, checkpoints: run.checkpoints, at: new Date().toISOString() });
      if (this.unsaved.length === 0) save();
      else this.events.completeUnsaved(runId, this.unsaved.splice(0), save);
    }
    return status;
  }

  // The first event: a new run or a resume starts owning its index row; a claimed Continue records its execution.
  private begin(event: AgentWorkflowStreamEvent): string {
    const attempt = this.attempt;
    if (attempt.kind === "continue") {
      this.index.attach(attempt.runId, this.owner, { executionId: event.workflowRunId });
      return attempt.runId;
    }
    const record = attempt.kind === "resume" ? attempt.record : undefined;
    if (record !== undefined && isOpened(attempt)) {
      this.index.attach(record.id, this.owner, { executionId: event.workflowRunId });
      return record.id;
    }
    const queued = attempt.kind === "new" ? attempt : undefined;
    const id = record?.id ?? queued?.runId ?? event.workflowRunId;
    this.index.start({
      id,
      workflowId: event.workflowId,
      traceId: record?.traceId ?? event.traceId,
      executionId: event.workflowRunId,
      createdAt: record?.createdAt ?? queued?.createdAt ?? event.timestamp,
      startedAt: record?.startedAt ?? event.timestamp,
      workflow: attempt.workflow,
      input: persistedInput(attempt.input),
      ...(attempt.breakpoints === undefined ? {} : { breakpoints: attempt.breakpoints }),
      steps: this.steps,
      checkpoints: this.checkpoints,
      // A resume's input holds the resume's keys; the run's start metadata is in the stored record's own input.
      ...(attempt.kind === "resume" ? { coreClaimId: attempt.coreClaimId, startMetadata: record!.input.metadata ?? {} } : {})
    }, this.owner);
    return id;
  }
}

/** The input as stored: a signal is process-local and never persisted. */
export function persistedInput(input: AgentWorkflowRunInput): AgentWorkflowRunInput {
  const { signal: _signal, ...persisted } = input;
  return persisted;
}
