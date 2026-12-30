import { workerTraceReviewerNotes } from "../runs/executor.js";
// The parent's side of attempts running in the worker: one concern. Each attempt gets an id; its runner
// events arrive as calls the parent acknowledges only after the attempt's own `onEvent` (the durable
// recorder) took them, so the worker never runs ahead of what the parent has stored. An abort of the
// attempt's signal is sent to the worker; the worker going away fails the attempt with its exit error. A settled
// attempt keeps its `onEvent` and its own run id (from its `workflow.started` event) for `studio.subagent` events only (bounded), so a
// subagent's end that reaches the parent after the attempt is over is handed to the attempt's recorder, which keeps it aside
// (subagents/late-events.ts), when it names that run; an end that names another run is ignored.

import type { StudioAskedRunRecorder } from "../runs/asked-run-store.js";
import { ambientBridgeConfigurable } from "@omega/studio-adapter-bridge/ambient-configurable";
import {
  createId, type AgentWorkflowCheckpoint, type AgentWorkflowRunInput, type AgentWorkflowRunOutput, type AgentWorkflowStreamEvent,
  type OmegaWorkflowResumeOptions, type OmegaWorkflowRunOptions, type WorkflowBreakpoints, type WorkflowChildCheckpointStore
} from "@omega/core";
import { STUDIO_SUBAGENT_EVENT_KIND, StudioProtocolError, type StudioErrorCode } from "@omega/studio-protocol";
import type { StudioAttemptCallsOption } from "../runs/executor.js";
import type { StudioLateEventsOption } from "../runs/late-attempt.js";
import type { StudioAttemptCalls } from "../tool-approvals/attempt-scope.js";
import type { StudioChatHistoryOption } from "../chat/chat-app.js";
import { sharingParts } from "../runs/checkpoint-difference.js";
import { checkpointsInRow, checkpointTexts } from "../runs/checkpoint-rows.js";
import { withWholeCheckpoint } from "./checkpoint-delta.js";
import { applyStudioChildStoreCall } from "./child-store-channel.js";
import { StudioIpcRemoteError, type StudioIpc } from "./ipc.js";
import type {
  StudioParentCalls, StudioParentNotices, StudioWorkerCalls, StudioWorkerNotices, StudioWorkerResumePoint
} from "./messages.js";

export type StudioParentIpc = StudioIpc<StudioParentCalls, StudioWorkerCalls, StudioParentNotices, StudioWorkerNotices>;

/** One attempt as an app call made it: the entry, the input, the app options, and a resume point for resumes. */
export interface StudioRemoteAttempt {
  readonly entryId: string;
  readonly input: AgentWorkflowRunInput["input"];
  readonly options: (OmegaWorkflowRunOptions | OmegaWorkflowResumeOptions) & StudioAttemptCallsOption & StudioLateEventsOption & StudioChatHistoryOption;
  readonly from?: StudioWorkerResumePoint;
}

/** A new run's first event, with the entry and worker generation it started on. */
export interface StudioRemoteRunStarted {
  readonly runId: string;
  readonly entryId: string;
  readonly generation: number;
}

interface Inflight {
  readonly entryId: string;
  readonly generation: number;
  readonly onEvent: OmegaWorkflowRunOptions["onEvent"];
  readonly breakpoints: OmegaWorkflowRunOptions["breakpoints"];
  readonly announce: boolean;
  /** The run id of the attempt's own `workflow.started` event, once it is seen. */
  runId?: string;
  readonly calls: StudioAttemptCalls | undefined;
  readonly askedRuns: StudioAskedRunRecorder | undefined;
  readonly channel: StudioParentIpc;
  /** The attempt's child checkpoint store, which a worker that cannot open it calls through `childStore`. */
  readonly childStore: WorkflowChildCheckpointStore | undefined;
  /** The run's own checkpoints as this attempt has them: those it began with, and those its events carried, the last one `newest`. */
  readonly checkpoints: Map<string, AgentWorkflowCheckpoint>;
  newest: AgentWorkflowCheckpoint | undefined;
}

/** The most JSON (in UTF-16 units) of previous checkpoints a resume point carries whole: 64 Mi. The channel's messages are single texts. */
const PREVIOUS_CHECKPOINTS_MAX = 64 * 1024 * 1024;

/** The resume point as it is sent: a long run's previous checkpoints go as differences, which the worker reads back (worker/exec.ts). */
function sentResumePoint(from: StudioWorkerResumePoint): StudioWorkerResumePoint {
  if (!Array.isArray(from.previousCheckpoints) || checkpointsInRow(from.previousCheckpoints, PREVIOUS_CHECKPOINTS_MAX) !== undefined) return from;
  return { ...from, previousCheckpoints: [], previousCheckpointTexts: checkpointTexts(from.previousCheckpoints) };
}

/** The run with each checkpoint its worker only named (worker/exec.ts returnableRun) put back. */
function withCheckpoints(run: AgentWorkflowRunOutput, held: ReadonlyMap<string, AgentWorkflowCheckpoint>): AgentWorkflowRunOutput {
  if (!Array.isArray(run?.checkpoints) || run.checkpoints.every((checkpoint) => Object.hasOwn(checkpoint, "state"))) return run;
  return { ...run, checkpoints: run.checkpoints.map((checkpoint) => {
    if (Object.hasOwn(checkpoint, "state")) return checkpoint;
    const whole = held.get(checkpoint.id);
    if (whole === undefined) throw new Error(`The worker named a checkpoint of run ${run.id} that Studio does not have`);
    return whole;
  }) };
}

/** How many settled attempts keep their event hook for a late subagent end. */
const SETTLED_ATTEMPTS = 64;

export class StudioRemoteAttempts {
  private readonly inflight = new Map<string, Inflight>();
  private readonly settled = new Map<string, { readonly onEvent: OmegaWorkflowRunOptions["onEvent"]; readonly runId: string | undefined;
    readonly channel: StudioParentIpc; readonly askedRuns: StudioAskedRunRecorder | undefined }>();
  private readonly idle = new Set<() => void>();

  constructor(private readonly onRunStarted: (start: StudioRemoteRunStarted) => void, private readonly contentLane = true) {}

  get size(): number { return this.inflight.size; }

  /** Resolves once no attempt is in flight. */
  whenIdle(): Promise<void> {
    if (this.inflight.size === 0) return Promise.resolve();
    return new Promise((resolve) => { this.idle.add(resolve); });
  }

  /** Answers the worker's event calls on this channel. */
  bind(ipc: StudioParentIpc): void {
    ipc.handle("event", async ({ attempt, event, checkpointDelta }) => {
      const inflight = this.inflight.get(attempt);
      if (inflight === undefined) {
        const late = this.settled.get(attempt);
        if (late !== undefined && (event as { kind?: unknown }).kind === STUDIO_SUBAGENT_EVENT_KIND) {
          // Only an end that names the settled attempt's own run reaches the hook; any other is ignored.
          const named = (event as { workflowRunId?: unknown }).workflowRunId;
          if (late.runId !== undefined && named === late.runId) await late.onEvent?.(event as unknown as AgentWorkflowStreamEvent);
          return {};
        }
        throw new Error(`Studio has no attempt ${attempt} in flight`);
      }
      const runnerEvent = withWholeCheckpoint(event as unknown as AgentWorkflowStreamEvent, checkpointDelta, inflight.newest);
      if (inflight.runId === undefined && runnerEvent.kind === "workflow.started" && typeof runnerEvent.workflowRunId === "string") inflight.runId = runnerEvent.workflowRunId;
      if (runnerEvent.checkpoint !== undefined && (runnerEvent.path?.length ?? 0) === 0) {
        inflight.newest = sharingParts(inflight.newest, runnerEvent.checkpoint);
        inflight.checkpoints.set(inflight.newest.id, inflight.newest);
      }
      await inflight.onEvent?.(runnerEvent);
      if (inflight.announce && runnerEvent.kind === "workflow.started") {
        this.onRunStarted({ runId: runnerEvent.workflowRunId, entryId: inflight.entryId, generation: inflight.generation });
      }
      const source = inflight.breakpoints;
      return typeof source === "function" ? { breakpoints: source() } : {};
    });
    // An admitted child keeps its recorder available for events and descendants for the lifetime of its run.
    // The recent-attempt cache also covers a handle whose target starts after its sending child has settled.
    const openAsks = new Map<string, { record: StudioAskedRunRecorder; children: Set<string> }>();
    ipc.handle("askedRun", async ({ attempt, update }) => {
      if (update.kind === "start") {
        const active = this.inflight.get(attempt);
        const late = this.settled.get(attempt);
        const nested = Object.hasOwn(update, "nested") && update.nested === true;
        const recorder = active?.channel === ipc ? active.askedRuns : !nested ? undefined
          : openAsks.get(attempt)?.record ?? (late?.channel === ipc ? late.askedRuns : undefined);
        if (recorder === undefined || !await recorder(update)) return false;
        const open = openAsks.get(attempt) ?? { record: recorder, children: new Set<string>() };
        open.children.add(update.run.id);
        openAsks.set(attempt, open);
        return true;
      }
      const open = openAsks.get(attempt);
      if (open === undefined || !open.children.has(update.id)) return false;
      let kept = false;
      try { kept = await open.record(update); return kept; }
      finally {
        if (!kept || update.event.kind === "workflow.finished" || update.event.kind === "workflow.failed") {
          open.children.delete(update.id);
          if (open.children.size === 0) openAsks.delete(attempt);
        }
      }
    });
    // A worker whose store has no file sends its child checkpoint store calls here, to the store the attempt was started with.
    ipc.handle("childStore", async (call) => {
      const inflight = this.inflight.get(call.attempt);
      if (inflight === undefined) throw new Error(`Studio has no attempt ${call.attempt} in flight`);
      if (inflight.childStore === undefined) throw new Error(`Attempt ${call.attempt} has no child checkpoint store`);
      return applyStudioChildStoreCall(inflight.childStore, call);
    });
    // The attempt's ownership check (run-execution.ts `fence`): a throw tells the worker to stop before the next tool body.
    ipc.handle("attemptFence", async ({ attempt }) => {
      const inflight = this.inflight.get(attempt);
      if (inflight === undefined) throw new Error(`Studio has no attempt ${attempt} in flight`);
      await inflight.calls?.fence?.();
      return null;
    });
    // A tool call in the worker waits for a person: the attempt's channel (the server's registry) answers.
    ipc.handle("toolApproval", async ({ attempt, ask }) => {
      const inflight = this.inflight.get(attempt);
      if (inflight === undefined) throw new Error(`Studio has no attempt ${attempt} in flight`);
      if (inflight.calls === undefined) return { approved: false, reason: "Nobody can approve tool calls in this run." };
      return inflight.calls.askTool(ask);
    });
  }

  /** Runs one attempt in the worker behind `ipc` and resolves with the run as the worker returned it. */
  async run(ipc: StudioParentIpc, generation: number, attempt: StudioRemoteAttempt): Promise<AgentWorkflowRunOutput> {
    const id = createId("studio_worker_attempt");
    const { signal, onEvent, breakpoints, sessionId, userId, workspaceId, metadata, studioCalls, studioAskedRuns } = attempt.options;
    // Read only when the options hold it themselves: an inherited getter never runs (P-POLL).
    const traceParent = Object.hasOwn(attempt.options, "traceParent") ? attempt.options.traceParent : undefined;
    // The store the run's descendants write to, as a file the worker can open: only a store that names one (a SQLite store does).
    const childStore = Object.hasOwn(attempt.options, "childCheckpoints") ? attempt.options.childCheckpoints as { readonly location?: unknown } | undefined : undefined;
    const childCheckpointsLocation = childStore !== undefined && Object.hasOwn(childStore, "location") && typeof childStore.location === "string" ? childStore.location : undefined;
    const bridgeConfigurable = ambientBridgeConfigurable(), helperRun = currentHelperRun();
    // A store with no file (an in-memory Studio store) cannot be opened by the worker: say so, rather than drop the history.
    const childCheckpointsUnreachable = childStore !== undefined && childCheckpointsLocation === undefined;
    const named = Object.hasOwn(attempt.options, "childCheckpointsRunId") ? attempt.options.childCheckpointsRunId : undefined;
    const childCheckpointsRunId = typeof named === "string" && named !== "" ? named : undefined;
    const checkpoints = new Map((attempt.from?.previousCheckpoints ?? []).map((checkpoint) => [checkpoint.id, checkpoint]));
    this.inflight.set(id, { entryId: attempt.entryId, generation, onEvent, breakpoints, announce: attempt.from === undefined, calls: studioCalls, askedRuns: studioAskedRuns, channel: ipc, checkpoints, newest: attempt.from?.previousCheckpoints?.at(-1),
      childStore: Object.hasOwn(attempt.options, "childCheckpoints") ? attempt.options.childCheckpoints as WorkflowChildCheckpointStore | undefined : undefined });
    const abort = () => {
      const reason = signal?.reason as unknown;
      ipc.notify("abort", {
        attempt: id,
        reason: reason instanceof Error ? { name: reason.name, message: reason.message } : { name: "AbortError", message: String(reason) }
      });
    };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const reviewerNoteForms = workerTraceReviewerNotes();
      const running = ipc.call("run", {
        attempt: id, entryId: attempt.entryId, input: attempt.input,
        ...(helperRun === undefined ? {} : { runId: helperRun }),
        context: {
          ...(traceParent === undefined ? {} : { traceParent }),
          ...(sessionId === undefined ? {} : { sessionId }), ...(userId === undefined ? {} : { userId }),
          ...(workspaceId === undefined ? {} : { workspaceId }), ...(metadata === undefined ? {} : { metadata })
        },
        ...(typeof breakpoints === "function" ? { breakpoints: breakpoints() }
          : breakpoints === undefined ? {} : { breakpoints: breakpoints as WorkflowBreakpoints }),
        liveBreakpoints: typeof breakpoints === "function",
        ...(studioCalls !== undefined && Object.hasOwn(studioCalls, "fence") ? { fenced: true } : {}),
        ...(attempt.from === undefined ? {} : { from: sentResumePoint(attempt.from) }),
        ...(attempt.options.studioSessionRevision === undefined ? {} : { sessionRevision: attempt.options.studioSessionRevision }),
        // Read only when the options hold it themselves, like traceParent: never an inherited value.
        ...(Object.hasOwn(attempt.options, "studioChatHistory") && attempt.options.studioChatHistory !== undefined
          ? { chatHistory: attempt.options.studioChatHistory } : {}),
        ...(Object.hasOwn(attempt.options, "studioServerAuthUser") && attempt.options.studioServerAuthUser !== undefined
          ? { serverAuthUser: attempt.options.studioServerAuthUser } : {}),
        ...(Object.hasOwn(attempt.options, "studioAskHandles") && attempt.options.studioAskHandles !== undefined
          ? { askHandles: attempt.options.studioAskHandles } : {}),
        ...(Object.hasOwn(attempt.options, "studioOutputTruncationBytes") && attempt.options.studioOutputTruncationBytes !== undefined
          ? { outputTruncationBytes: attempt.options.studioOutputTruncationBytes } : {}),
        ...(reviewerNoteForms === undefined || reviewerNoteForms.length === 0 ? {} : { reviewerNoteForms }),
        // Either the host or the attempt can disable capture before traces reach worker-local sinks.
        contentLane: this.contentLane && !(Object.hasOwn(attempt.options, "studioContentLane") && attempt.options.studioContentLane === false),
        ...(studioAskedRuns === undefined ? {} : { recordAskedRuns: true }),
        ...(childCheckpointsLocation === undefined ? {} : { childCheckpointsLocation }),
        ...(childCheckpointsUnreachable ? { childCheckpointsUnreachable: true as const } : {}),
        ...(childCheckpointsRunId === undefined ? {} : { childCheckpointsRunId }),
        ...(bridgeConfigurable === undefined ? {} : { bridgeConfigurable }),
        checkpointDeltas: true
      });
      if (signal?.aborted === true) abort();
      return withCheckpoints(await running, checkpoints);
    } catch (error) {
      // A protocol error the worker raised keeps its code and status here.
      if (error instanceof StudioIpcRemoteError && error.name === "StudioProtocolError" && error.code !== undefined) {
        throw new StudioProtocolError(error.code as StudioErrorCode, error.message, error.status ?? 400, error.details);
      }
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
      const own = this.inflight.get(id)?.runId;
      this.inflight.delete(id);
      if (onEvent !== undefined || studioAskedRuns !== undefined) {
        // The attempt's own hook reaches the whole run, so it is kept only by the late one, until the run is stored.
        const late = Object.hasOwn(attempt.options, "studioLateEvents") ? attempt.options.studioLateEvents : undefined;
        if (onEvent !== undefined) late?.through(onEvent);
        this.settled.set(id, { onEvent: late?.onEvent ?? onEvent, runId: own, channel: ipc, askedRuns: studioAskedRuns });
        while (this.settled.size > SETTLED_ATTEMPTS) this.settled.delete(this.settled.keys().next().value!);
      }
      if (this.inflight.size === 0) for (const resolve of [...this.idle]) { this.idle.delete(resolve); resolve(); }
    }
  }
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { currentHelperRun } from "../subagents/running-helpers.js";
