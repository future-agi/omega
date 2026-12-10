/**
 * How an orchestration script's agent() calls become lanes. The run driver only sees OrchestrationLaneLauncher;
 * tests inject a fake. The production launcher starts a normal background lane through the chat's background
 * runtime (visible in /tasks and /task, governed and budgeted like any other) and waits for it to settle.
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import { ownField } from "../own-fields.js";
import type { ChatBackgroundRuntime } from "./background-runtime.js";
import type { BackgroundTaskToolStartResult, BackgroundTaskToolStartSpec } from "./background-task-tool.js";
import type { ChatBackgroundTask } from "./background-tasks.js";
import { AGENT_DEFINITION_CHANGED, CHAT_BACKGROUND_SCRIPT_LANE_PROTOCOL, type ScriptLaneRefusalReason } from "./background-script-lane.js";
import type { OrchestrationRosterBinding } from "./orchestration-script-journal.js";

export interface OrchestrationLaneRequest {
  readonly runId: string;
  readonly stepId: string;
  readonly agentId: string;
  /** The agent definition used to compute the journaled step identity. */
  readonly agentFingerprint?: string;
  readonly prompt: string;
  readonly label?: string;
  /** The dispatchable roster, if the run has a roster-bound approval. */
  readonly approvedRoster?: OrchestrationRosterBinding;
  /** Re-checks automatic approval at model dispatch, after any gate wait. */
  readonly isPermissionApprovalRequired?: () => boolean;
}

export type OrchestrationLaneOutcome =
  | { readonly status: "succeeded"; readonly text: string; readonly laneTaskId?: string }
  | { readonly status: "failed" | "cancelled" | "stale"; readonly error: string; readonly laneTaskId?: string }
  | { readonly status: "refused"; readonly reason: ScriptLaneRefusalReason; readonly error: string; readonly dispatchAdmitted?: boolean }
  /** A running lane was left in place for a relaunch to adopt. */
  | { readonly status: "detached" }
  /** No lane started (for example, because the tool budget was exhausted). */
  | { readonly status: "deferred"; readonly reason: string };

type StartedLaneOutcome = Exclude<OrchestrationLaneOutcome, { readonly status: "deferred" }>;

export interface OrchestrationLaneAdoption {
  /** Live status of the prior lane, including a refusal that spent no dispatch slot. */
  readonly status: "running" | "done" | "refused_before_dispatch" | undefined;
  /** The reason for a refusal that spent no dispatch slot, if available. */
  readonly refusalReason?: ScriptLaneRefusalReason | undefined;
  /** Takes ownership of the selected lane and waits for it; cannot start a replacement. */
  adopt(signal: AbortSignal): Promise<StartedLaneOutcome>;
}

export interface OrchestrationLaneLauncher {
  launch(request: OrchestrationLaneRequest, signal: AbortSignal, options?: { readonly adoptExisting?: boolean; readonly attempt?: number }): Promise<OrchestrationLaneOutcome>;
  /** Looks up a lane for the exact journaled step and attempt without taking ownership. */
  findPriorLane?(stepId: string, attempt: number): OrchestrationLaneAdoption | undefined;
  /** Confirms a failed or cancelled lane in this chat for retry, without adopting it. Unindexed tasks require a unique match. */
  hasLocalTerminalLane?(stepId: string, attempt: number, allowUnindexed: boolean): boolean;
  /** True if `/scripts cancel` can count this launcher's lanes through the process-wide index. */
  readonly tracksScriptLanes?: true;
  /**
   * What an abort does to lanes in flight: `cancel` (the default) cancels them; `detach` leaves them running and
   * reports them detached, so a relaunch with the same runId adopts them instead of launching them again.
   */
  setAbortMode?(mode: "cancel" | "detach"): void;
}

/** Run-wide lane options from the tool call, applied to every lane the run starts. */
export interface OrchestrationLaneOptions {
  readonly runId: string;
  /** Host-only identity of the run's journal for adoption across chat runtimes. */
  readonly journalPath?: string;
  /** Tool calls each lane may make; absent, a lane uses the turn's shared allowance only. */
  readonly laneToolCalls?: number;
  /** Whether lanes start with the chat history. Default false: a lane sees only its prompt. */
  readonly carryHistory: boolean;
}

export type OrchestrationBackgroundRuntime =
  Pick<ChatBackgroundRuntime, "startBackgroundTaskFromTool" | "getBackgroundTasks"> & Partial<Pick<ChatBackgroundRuntime, "cancelBackgroundTask">>;

/** The read-only background start spec, with the script-lane origin and run-wide options when supplied. */
export function laneStartSpec(request: OrchestrationLaneRequest, lanes: OrchestrationLaneOptions | undefined): BackgroundTaskToolStartSpec {
  return {
    agentId: request.agentId,
    task: request.prompt,
    requireReadOnly: true,
    ...(request.agentFingerprint !== undefined ? { scriptAgentFingerprint: request.agentFingerprint } : {}),
    ...(request.approvedRoster !== undefined ? { approvedScriptRoster: request.approvedRoster } : {}),
    ...(request.isPermissionApprovalRequired !== undefined ? { isScriptPermissionApprovalRequired: request.isPermissionApprovalRequired } : {}),
    ...(lanes !== undefined
      ? {
          scriptLane: {
            protocol: CHAT_BACKGROUND_SCRIPT_LANE_PROTOCOL,
            runId: lanes.runId,
            stepId: request.stepId,
            ...(request.label !== undefined ? { label: request.label } : {})
          },
          carryHistory: lanes.carryHistory,
          ...(lanes.laneToolCalls !== undefined ? { maxToolCalls: lanes.laneToolCalls } : {})
        }
      : {})
  };
}

/** Identify a run across chats, even when its journal has not been created through a workspace alias. */
export function orchestrationLaneRunKey(runId: string, journalPath?: string): string {
  if (journalPath === undefined) return runId;
  let parent = path.resolve(journalPath);
  const tail: string[] = [];
  for (;;) {
    try {
      return `${runId}\0${path.join(realpathSync.native(parent), ...tail)}`;
    } catch {
      const ancestor = path.dirname(parent);
      if (parent === ancestor) return `${runId}\0${path.resolve(journalPath)}`;
      tail.unshift(path.basename(parent));
      parent = ancestor;
    }
  }
}

interface IndexedScriptLane {
  runtime: OrchestrationBackgroundRuntime | WeakRef<OrchestrationBackgroundRuntime>;
  owner: symbol;
  starting?: Promise<BackgroundTaskToolStartResult>;
  taskId?: string;
  attempt?: number;
}

// The journal key keeps separately scoped workspaces from adopting or cancelling each other's lanes.
const scriptLanes = new Map<string, Map<string, IndexedScriptLane>>();

function unindexLane(key: string, stepId: string, lane: IndexedScriptLane): void {
  const steps = scriptLanes.get(key);
  if (steps?.get(stepId) !== lane) return;
  steps.delete(stepId);
  if (steps.size === 0) scriptLanes.delete(key);
  completedLaneCollector.unregister(lane);
}

// A detached lane can finish before another chat adopts it. Keep its lookup while the original runtime is
// reachable, without keeping an entire closed chat alive just for its answer.
const completedLaneCollector = new FinalizationRegistry<{ key: string; stepId: string; lane: IndexedScriptLane }>(
  ({ key, stepId, lane }) => unindexLane(key, stepId, lane)
);

function indexLane(key: string, stepId: string, lane: IndexedScriptLane): void {
  const previous = scriptLanes.get(key)?.get(stepId);
  if (previous !== undefined) unindexLane(key, stepId, previous);
  const steps = scriptLanes.get(key) ?? new Map<string, IndexedScriptLane>();
  steps.set(stepId, lane);
  scriptLanes.set(key, steps);
}

function refusedBeforeDispatch(record: ChatBackgroundTask | undefined): boolean {
  return record?.status === "failed" && record.scriptLaneRefusal?.dispatchAdmitted === false;
}

function isRetryableTerminal(record: ChatBackgroundTask | undefined): boolean {
  return record?.status === "failed" || record?.status === "cancelled";
}

function watchLane(key: string, runId: string, stepId: string, lane: IndexedScriptLane, runtime: OrchestrationBackgroundRuntime, record: ChatBackgroundTask): void {
  const finished = () => {
    if (scriptLanes.get(key)?.get(stepId) !== lane) return;
    const keepAttempt = lane.attempt !== undefined && (record.status === "done" || isRetryableTerminal(record));
    const keepCrossChatAnswer = key !== runId && record.status === "done";
    if (!keepAttempt && !keepCrossChatAnswer) {
      unindexLane(key, stepId, lane);
      return;
    }
    lane.runtime = new WeakRef(runtime);
    completedLaneCollector.register(runtime, { key, stepId, lane }, lane);
  };
  void record.promise.then(finished, finished);
}

function matchesScriptStep(task: ChatBackgroundTask, runId: string, stepId: string): boolean {
  const ref = ownField(task, "scriptLane");
  return ref != null && ownField(ref, "protocol") === CHAT_BACKGROUND_SCRIPT_LANE_PROTOCOL &&
    ownField(ref, "runId") === runId && ownField(ref, "stepId") === stepId;
}

function findStepLane(runtime: OrchestrationBackgroundRuntime, runId: string, stepId: string): ChatBackgroundTask | undefined {
  return [...runtime.getBackgroundTasks()].reverse().find((task) =>
    (task.status === "running" || task.status === "done") && matchesScriptStep(task, runId, stepId));
}

function indexedLaneRuntime(lane: IndexedScriptLane): OrchestrationBackgroundRuntime | undefined {
  return lane.runtime instanceof WeakRef ? lane.runtime.deref() : lane.runtime;
}

function getIndexedRecord(lane: IndexedScriptLane, runtime: OrchestrationBackgroundRuntime, runId: string, stepId: string): ChatBackgroundTask | undefined {
  return lane.taskId === undefined
    ? findStepLane(runtime, runId, stepId)
    : runtime.getBackgroundTasks().find((task) => task.id === lane.taskId);
}

/** Running background task IDs, keyed by step ID within the run's canonical journal path. */
export function indexedOrchestrationLaneTaskIds(runId: string, journalPath: string): ReadonlyMap<string, string> {
  const ids = new Map<string, string>();
  for (const [stepId, lane] of scriptLanes.get(orchestrationLaneRunKey(runId, journalPath)) ?? []) {
    const runtime = indexedLaneRuntime(lane);
    if (runtime === undefined) continue;
    const task = getIndexedRecord(lane, runtime, runId, stepId);
    if (task?.status === "running") ids.set(stepId, task.id);
  }
  return ids;
}
/** Operator cancellation also targets lanes that have detached or have not been adopted by a relaunch. */
export function cancelIndexedOrchestrationLanes(runId: string, journalPath: string): number {
  let stopping = 0;
  for (const key of [orchestrationLaneRunKey(runId, journalPath), runId]) {
    for (const [stepId, lane] of scriptLanes.get(key) ?? []) {
      const runtime = indexedLaneRuntime(lane);
      if (runtime?.cancelBackgroundTask === undefined) continue;
      const record = getIndexedRecord(lane, runtime, runId, stepId);
      if (record?.status !== "running") continue;
      stopping += 1;
      // The runtime marks the record cancelled before awaiting its checkpoint. The command need not block on it.
      void runtime.cancelBackgroundTask(record.id, false).catch(() => undefined);
    }
  }
  return stopping;
}

/** Starts or adopts a script lane and waits for its outcome or for the run to stop. */
export function createBackgroundLaneLauncher(runtime: OrchestrationBackgroundRuntime, lanes?: OrchestrationLaneOptions): OrchestrationLaneLauncher {
  let abortMode: "cancel" | "detach" = "cancel";
  const owner = Symbol("script lane launcher");
  const key = lanes === undefined ? undefined : orchestrationLaneRunKey(lanes.runId, lanes.journalPath);
  const stoppedBeforeLaunch = (): OrchestrationLaneOutcome => abortMode === "detach"
    ? { status: "deferred", reason: "detached" }
    : { status: "cancelled", error: "the run was stopped before the lane started" };
  const takeLane = (runId: string, stepId: string, laneRuntime: OrchestrationBackgroundRuntime, record: ChatBackgroundTask, lane?: IndexedScriptLane): IndexedScriptLane | undefined => {
    if (lane !== undefined) lane.owner = owner;
    else if (key !== undefined) {
      lane = { runtime: laneRuntime, owner, taskId: record.id };
      indexLane(key, stepId, lane);
      watchLane(key, runId, stepId, lane, laneRuntime, record);
    }
    return lane;
  };
  const waitForLane = async (record: ChatBackgroundTask, laneRuntime: OrchestrationBackgroundRuntime, lane: IndexedScriptLane | undefined, signal: AbortSignal): Promise<StartedLaneOutcome> => {
    const id = record.id;
    if (record.status === "running") {
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        onAbort = () => resolve();
        signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        await Promise.race([record.promise.catch(() => undefined), aborted]);
        if (!signal.aborted && record.status === "running" && lane?.starting !== undefined) {
          // While a task is preparing, its record can still carry the runtime's placeholder promise.
          await Promise.race([lane.starting.catch(() => undefined), aborted]);
          if (!signal.aborted) await Promise.race([record.promise.catch(() => undefined), aborted]);
        }
        if (signal.aborted && record.status === "running") {
          if (abortMode === "detach" || (lane !== undefined && lane.owner !== owner)) return { status: "detached" };
          await laneRuntime.cancelBackgroundTask?.(id, false).catch(() => undefined);
          return { status: "cancelled", error: "the run was stopped", laneTaskId: id };
        }
      } finally {
        if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
      }
    }
    switch (record.status) {
      case "done":
        return { status: "succeeded", text: record.result ?? "", laneTaskId: id };
      case "failed":
        return record.scriptLaneRefusal === undefined
          ? { status: "failed", error: record.error ?? "the lane failed", laneTaskId: id }
          : { status: "refused", ...record.scriptLaneRefusal };
      case "cancelled":
        return { status: "cancelled", error: record.error ?? "the lane was cancelled", laneTaskId: id };
      case "stale":
        return { status: "stale", error: record.error ?? "the lane went stale", laneTaskId: id };
      default:
        return { status: "failed", error: "the lane did not settle", laneTaskId: id };
    }
  };
  return {
    ...(key !== undefined ? { tracksScriptLanes: true } : {}),
    setAbortMode(mode) {
      abortMode = mode;
    },
    findPriorLane(stepId, attempt) {
      if (lanes === undefined || key === undefined) return undefined;
      const { runId } = lanes;
      const lane = scriptLanes.get(key)?.get(stepId);
      if (lane?.attempt === undefined || lane.attempt !== attempt || lane.taskId === undefined) return undefined;
      const laneRuntime = indexedLaneRuntime(lane);
      if (laneRuntime === undefined || (key === runId && laneRuntime !== runtime)) return undefined;
      const record = getIndexedRecord(lane, laneRuntime, runId, stepId);
      if (record === undefined) return undefined;
      return {
        get status() {
          if (record.status === "running" || record.status === "done") return record.status;
          return refusedBeforeDispatch(record) ? "refused_before_dispatch" : undefined;
        },
        get refusalReason() {
          return refusedBeforeDispatch(record) ? record.scriptLaneRefusal?.reason : undefined;
        },
        adopt: (signal) => waitForLane(record, laneRuntime, takeLane(runId, stepId, laneRuntime, record, lane), signal)
      };
    },
    hasLocalTerminalLane(stepId, attempt, allowUnindexed) {
      if (lanes === undefined || key === undefined) return false;
      const lane = scriptLanes.get(key)?.get(stepId);
      if (lane !== undefined) {
        return lane.attempt === attempt && lane.taskId !== undefined && indexedLaneRuntime(lane) === runtime &&
          isRetryableTerminal(getIndexedRecord(lane, runtime, lanes.runId, stepId));
      }
      if (!allowUnindexed) return false;
      const matches = runtime.getBackgroundTasks().filter((task) => matchesScriptStep(task, lanes.runId, stepId));
      return matches.length === 1 && isRetryableTerminal(matches[0]);
    },
    async launch(request, signal, options) {
      if (signal.aborted) return stoppedBeforeLaunch();
      const { runId, stepId } = request;
      let lane: IndexedScriptLane | undefined;
      let laneRuntime = runtime;
      let record: ChatBackgroundTask | undefined;
      if (options?.adoptExisting !== false) {
        lane = key === undefined ? undefined : scriptLanes.get(key)?.get(stepId);
        const indexedRuntime = lane === undefined ? undefined : indexedLaneRuntime(lane);
        if (lane !== undefined && indexedRuntime !== undefined) {
          laneRuntime = indexedRuntime;
          record = getIndexedRecord(lane, laneRuntime, runId, stepId);
          if (record === undefined && lane.starting !== undefined) {
            // Preserve a pending start even when its task record is not exposed synchronously.
            lane.owner = owner;
            const started = await lane.starting.catch(() => undefined);
            if (started?.ok === true) record = getIndexedRecord(lane, laneRuntime, runId, stepId);
          }
        }
        if (record?.status !== "running" && record?.status !== "done") {
          if (signal.aborted) return stoppedBeforeLaunch();
          lane = undefined;
          laneRuntime = runtime;
          // A task restored in the same chat will not have an in-process index entry.
          record = findStepLane(runtime, runId, stepId);
        }
        if (record !== undefined) lane = takeLane(runId, stepId, laneRuntime, record, lane);
      }
      if (record === undefined) {
        if (signal.aborted) return stoppedBeforeLaunch();
        const starting = runtime.startBackgroundTaskFromTool(laneStartSpec(request, lanes));
        if (key !== undefined) {
          lane = { runtime, owner, starting, ...(options?.attempt !== undefined ? { attempt: options.attempt } : {}) };
          indexLane(key, stepId, lane);
        }
        let started: BackgroundTaskToolStartResult;
        try {
          started = await starting;
        } catch (error) {
          if (key !== undefined && lane !== undefined) unindexLane(key, stepId, lane);
          throw error;
        }
        if (lane !== undefined) delete lane.starting;
        if (!started.ok || started.id === undefined) {
          if (key !== undefined && lane !== undefined) unindexLane(key, stepId, lane);
          if (signal.aborted && abortMode === "detach") return { status: "deferred", reason: "detached" };
          if (started.reason === AGENT_DEFINITION_CHANGED && started.error !== undefined) return { status: "refused", reason: started.reason, error: started.error };
          if (started.deferred === true) return { status: "deferred", reason: started.reason ?? "deferred" };
          if (Object.hasOwn(started, "status") && started.status === "cancelled") return { status: "cancelled", error: started.reason ?? "cancelled", ...(started.id !== undefined ? { laneTaskId: started.id } : {}) };
          return { status: "failed", error: started.reason ?? "the lane did not start", ...(started.id !== undefined ? { laneTaskId: started.id } : {}) };
        }
        record = runtime.getBackgroundTasks().find((task) => task.id === started.id);
        if (record === undefined) {
          if (key !== undefined && lane !== undefined) unindexLane(key, stepId, lane);
          return { status: "failed", error: "the lane record is missing", laneTaskId: started.id };
        }
        if (key !== undefined && lane !== undefined) {
          lane.taskId = record.id;
          watchLane(key, runId, stepId, lane, runtime, record);
        }
      }
      return waitForLane(record, laneRuntime, lane, signal);
    }
  };
}
