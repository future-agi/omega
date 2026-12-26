// The attempt recorder on an async run store: the same one concern as checkpoint-persistence.ts, written
// through the run store seam's promises (runs/run-store.ts), so a store on Postgres can record a run. Core's runner awaits
// its event hook before it takes the next step, so awaiting each write here makes the run wait until its event is
// stored, one event at a time and in order. The first failed write fails the attempt, and no later event is written.
// Differences from the SQLite recorder, and why:
// - Managed-revision gates are the store's async ones (`revisionGates`, the Postgres store's): each event of a managed
//   owner is recorded inside ONE gate, a transaction under the deployment's revision lock with the lease fence, chosen as
//   the SQLite recorder chooses it: a queued run being started under withQueuedRun, a new run with no durable id under
//   withCurrentAdmission, every other event under withAttempt; the settle under withAttempt too. The gate's check and
//   every write the event makes (start or attach, the event, the checkpoint) commit together or not at all, and a lost
//   gate fails the attempt as a failed write does. A store without async gates refuses a managed owner at construction
//   rather than record it unfenced.
// - A settle that saves unsaved checkpoints (durability `exit`) writes the index first and the full events after, in two
//   steps for an owner without a runtime: the store's `alongside` callback is synchronous. A crash between them leaves the
//   index with its checkpoints and the log without; the log is brought up to the stored record on the next resume
//   (`catchUp`). A managed owner's settle writes both in its one gate.

import {
  agentWorkflowStreamEventToJson, workflowRunBreakpointPause,
  type AgentWorkflowCheckpoint, type AgentWorkflowRunOutput, type AgentWorkflowStepResult, type AgentWorkflowStreamEvent, type JsonObject
} from "@omega/core";
import { studioEventFromCore, type StudioRunStatus } from "@omega/studio-protocol";
import { runRow } from "./run-row.js";
import { revisionOwner } from "../store/revision-ownership.js";
import {
  isOpened, persistedInput, StudioRunRecorder, type StudioRecordedEvent, type StudioRecordedEventResult, type StudioRunAttempt
} from "./checkpoint-persistence.js";
import { approvalDispatchId } from "./approval-recovery.js";
import { withUnsavedCheckpoint } from "./durability.js";
import type { StudioLoggedEvent } from "./event-log.js";
import type { StudioRunOwner } from "./run-index.js";
import type { StudioGatedRunWrites, StudioRunEventStore, StudioRunIndexStore } from "./run-store.js";
import { hasSqliteRunCore, sqliteRunCore } from "./sqlite-run-store.js";
import { sharingParts } from "./checkpoint-difference.js";
import { onForgetRecorded, trackRecordedProgress } from "./recorded-progress.js";

/** What an attempt needs of its recorder: the SQLite one answers at once, one on an async store with promises. */
export interface StudioAttemptRecorder {
  /** The durable run id (known once the first event of a new run is recorded). */
  readonly runId: string | undefined;
  record(event: AgentWorkflowStreamEvent): StudioRecordedEventResult;
  settle(run: AgentWorkflowRunOutput, override?: StudioRunStatus): StudioRunStatus | PromiseLike<StudioRunStatus>;
}

/** The writes one event makes: the store's own methods, or (a managed owner) a gate's writes on its transaction. */
type EventWrites = Pick<StudioGatedRunWrites, "start" | "attach" | "checkpoint" | "append">;

/**
 * A queued run's stored policy as JSON (its `queuedBy` names the boot that accepted it), read when the run starts. Only a
 * managed owner's start of a queued run reads it, for the store's withQueuedRun gate.
 */
export type StudioQueuedRunPolicy = (runId: string) => string | undefined;

export class AsyncStudioRunRecorder implements StudioAttemptRecorder {
  private durableId: string | undefined;
  private begun = false;
  private failure: { readonly error: unknown } | undefined;
  private tail: Promise<unknown> = Promise.resolve();
  private steps: AgentWorkflowStepResult[];
  private checkpoints: AgentWorkflowCheckpoint[];
  /** The lists were let go of: they are not the run any more, and are never written over the ones that are stored. */
  private forgot = false;
  /** Events stored without their checkpoint (durability `exit`), in full: written over the stored copies at the settle. */
  private readonly unsaved: StudioLoggedEvent[] = [];
  private readonly direct: EventWrites;

  constructor(
    private readonly index: StudioRunIndexStore,
    private readonly events: StudioRunEventStore,
    readonly owner: StudioRunOwner,
    private attempt: StudioRunAttempt,
    private readonly saveCheckpoints = true,
    private readonly queuedPolicy?: StudioQueuedRunPolicy,
    private readonly projectEvent?: (event: JsonObject) => JsonObject
  ) {
    if (revisionOwner(owner) !== undefined && index.revisionGates === undefined) {
      throw new Error("A managed revision records its runs only on a store with revision gates: this store has none.");
    }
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
    this.direct = {
      start: (start, startOwner) => index.start(start, startOwner),
      attach: (id, attachOwner, attachment) => index.attach(id, attachOwner, attachment),
      checkpoint: (id, checkpointOwner, progress) => index.checkpoint(id, checkpointOwner, progress),
      append: (runId, ownerAttempt, event, approvalDispatch) => events.append(runId, ownerAttempt, event, approvalDispatch)
    };
  }

  get runId(): string | undefined { return this.durableId; }

  /** Says how many of this attempt's checkpoints the run index holds now (runs/recorded-progress.ts). */
  private indexed(count: number): void { trackRecordedProgress(this, { steps: this.steps, checkpoints: this.checkpoints, indexed: count }); }

  /** Logs and indexes one event; rejects (failing the attempt) when it cannot be made durable, and then rejects every later event unwritten. */
  record(event: AgentWorkflowStreamEvent): Promise<StudioRecordedEvent> {
    const run = this.tail.then(() => {
      if (this.failure !== undefined) throw this.failure.error;
      return this.recordGated(event);
    });
    this.tail = run.then(() => undefined, (error: unknown) => { this.failure ??= { error }; });
    return run;
  }

  /**
   * A managed owner's event inside its gate (the SQLite recorder's choice of gate); any other owner's through the store.
   * A refused or failed gate rolls back every write of the event, so what this recorder tracks is put back as it was.
   */
  private async recordGated(event: AgentWorkflowStreamEvent): Promise<StudioRecordedEvent> {
    const owner = revisionOwner(this.owner);
    if (owner === undefined) return this.recordEvent(event, this.direct);
    const gates = this.index.revisionGates;
    if (gates === undefined) throw new Error("Revision ownership lost");
    const begun = this.begun, durableId = this.durableId;
    const steps = this.steps.length, checkpoints = this.checkpoints.length, unsaved = this.unsaved.length;
    try {
      const write = (writes: StudioGatedRunWrites) => this.recordEvent(event, writes);
      if (!begun && Object.hasOwn(this.attempt, "kind") && this.attempt.kind !== "continue" && !isOpened(this.attempt)) {
        if (this.attempt.kind === "new") {
          const queuedId = Object.hasOwn(this.attempt, "runId") ? this.attempt.runId : undefined;
          const eventId = Object.hasOwn(event, "workflowRunId") ? event.workflowRunId : undefined;
          const id = queuedId ?? eventId;
          // Only a run the index holds as queued transfers ownership; a new run with a preassigned id is admitted normally.
          if (id !== undefined && (await runRow(this.index, id))?.status === "queued") {
            return await gates.withQueuedRun(id, owner.runtime, this.queuedPolicy?.(id), write);
          }
        }
        return await gates.withCurrentAdmission(owner.runtime, write);
      }
      if (durableId === undefined) throw new Error("Revision ownership lost");
      return await gates.withAttempt(durableId, owner, write);
    } catch (error) {
      this.begun = begun;
      this.durableId = durableId;
      this.steps.length = steps;
      this.checkpoints.length = checkpoints;
      this.unsaved.length = unsaved;
      throw error;
    }
  }

  private async recordEvent(event: AgentWorkflowStreamEvent, writes: EventWrites): Promise<StudioRecordedEvent> {
    const compact = studioEventFromCore(event);
    const whole = this.projectEvent?.(compact) ?? compact;
    // This run's checkpoint shares what it has in common with the one before it, here and in every list that keeps it.
    const json = (event.path?.length ?? 0) > 0 || whole.checkpoint === undefined ? whole : { ...whole, checkpoint: sharingParts(this.checkpoints.at(-1), whole.checkpoint) };
    if (!this.begun) {
      this.durableId = await this.begin(event, writes);
      this.begun = true;
    }
    const runId = this.durableId!;
    const stored = this.saveCheckpoints ? json : withUnsavedCheckpoint(json);
    const seq = await writes.append(runId, this.owner.attempt, stored, this.attempt.kind === "new" ? undefined : approvalDispatchId(event));
    if (stored !== json) this.unsaved.push({ seq, event: json });
    // Detach what the crash-recovery index keeps from runner-owned objects, as the SQLite recorder does.
    const durable = Object.hasOwn(json, "step") || Object.hasOwn(json, "checkpoint")
      ? JSON.parse(JSON.stringify(agentWorkflowStreamEventToJson(event, true))) as JsonObject : json;
    const step = Object.getOwnPropertyDescriptor(durable, "step")?.value as AgentWorkflowStepResult | undefined;
    const checkpoint = sharingParts(json.checkpoint ?? this.checkpoints.at(-1), Object.getOwnPropertyDescriptor(durable, "checkpoint")?.value as AgentWorkflowCheckpoint | undefined);
    if (step !== undefined) this.steps.push(step);
    if (checkpoint !== undefined && !this.checkpoints.some((item) => item.id === checkpoint.id)) this.checkpoints.push(checkpoint);
    if (json.kind === "workflow.checkpointed" && this.saveCheckpoints && !this.forgot) {
      await writes.checkpoint(runId, this.owner, { steps: this.steps, checkpoints: this.checkpoints, at: event.timestamp });
      this.indexed(this.checkpoints.length);
    }
    return { runId, seq, json };
  }

  /** The attempt returned and core holds its record: record Studio's status for it and release ownership. */
  async settle(run: AgentWorkflowRunOutput, override?: StudioRunStatus): Promise<StudioRunStatus> {
    await this.tail;
    const status: StudioRunStatus = override ?? (workflowRunBreakpointPause(run) === undefined ? run.status : "paused");
    const runId = this.durableId;
    const owner = revisionOwner(this.owner);
    if (runId !== undefined && owner !== undefined) {
      const gates = this.index.revisionGates;
      if (gates === undefined) throw new Error("Revision ownership lost");
      // The final state, its notice and the full copies of unsaved events commit with the gate's check, or none does.
      const unsaved = [...this.unsaved];
      try {
        await gates.withAttempt(runId, owner, async (writes) => {
          await writes.settle(runId, this.owner, status, { steps: run.steps, checkpoints: run.checkpoints, at: new Date().toISOString() });
          if (this.unsaved.length > 0) await writes.completeUnsaved(runId, this.unsaved.splice(0));
        });
      } catch (error) {
        this.unsaved.splice(0, this.unsaved.length, ...unsaved);
        throw error;
      }
      return status;
    }
    if (runId !== undefined) {
      await this.index.settle(runId, this.owner, status, { steps: run.steps, checkpoints: run.checkpoints, at: new Date().toISOString() });
      if (this.unsaved.length > 0) await this.events.completeUnsaved(runId, this.unsaved.splice(0), () => undefined);
    }
    return status;
  }

  private async begin(event: AgentWorkflowStreamEvent, writes: EventWrites): Promise<string> {
    const attempt = this.attempt;
    if (attempt.kind === "continue") {
      await writes.attach(attempt.runId, this.owner, { executionId: event.workflowRunId });
      return attempt.runId;
    }
    const record = attempt.kind === "resume" ? attempt.record : undefined;
    if (record !== undefined && isOpened(attempt)) {
      await writes.attach(record.id, this.owner, { executionId: event.workflowRunId });
      return record.id;
    }
    const queued = attempt.kind === "new" ? attempt : undefined;
    const id = record?.id ?? queued?.runId ?? event.workflowRunId;
    await writes.start({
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
      ...(attempt.kind === "resume" ? { coreClaimId: attempt.coreClaimId } : {})
    }, this.owner);
    return id;
  }
}

/**
 * The recorder for an attempt on this store: the synchronous SQLite recorder when the store has a SQLite core (today's
 * path, unchanged), else the async one over the store's own promises. `queuedPolicy` is read only by the async recorder.
 */
export function createStudioAttemptRecorder(
  index: StudioRunIndexStore, events: StudioRunEventStore, owner: StudioRunOwner, attempt: StudioRunAttempt, saveCheckpoints = true,
  queuedPolicy?: StudioQueuedRunPolicy, projectEvent?: (event: JsonObject) => JsonObject
): StudioAttemptRecorder {
  if (hasSqliteRunCore(index, events)) {
    const core = sqliteRunCore(index, events);
    return new StudioRunRecorder(core.index, core.events, owner, attempt, saveCheckpoints, projectEvent);
  }
  return new AsyncStudioRunRecorder(index, events, owner, attempt, saveCheckpoints, queuedPolicy, projectEvent);
}
