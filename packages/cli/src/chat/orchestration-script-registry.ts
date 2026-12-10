/**
 * The session's live orchestration-script runs: what the progress chip draws and what `/scripts list` and
 * `/scripts cancel` read. Only the `run_orchestration_script` tool registers runs; a run leaves the registry when
 * its tool call returns, and finished or paused runs are read back from their journals on disk.
 */
import type { OrchestrationRunHandle, OrchestrationRunSnapshot } from "./orchestration-script-run.js";

export interface OrchestrationLiveRun {
  readonly runId: string;
  /** sha256 of the exact script bytes the run was approved for and started with. */
  readonly scriptSha256: string;
  /** Epoch milliseconds at which this tool call started the run. */
  readonly startedAtMs: number;
  /** The id of the `run_orchestration_script` call that started the run, so a chip can find its tool row. */
  readonly toolCallId?: string;
  /** The most recent `phase()` name, as data (render it escaped). */
  readonly phase?: string;
  /** The run's launcher registers its lanes in the process-wide index. */
  readonly tracksScriptLanes?: true;
  readonly snapshot: OrchestrationRunSnapshot;
}

export type OrchestrationRunRegistryEvent =
  | { readonly kind: "started"; readonly run: OrchestrationLiveRun }
  | { readonly kind: "progress"; readonly run: OrchestrationLiveRun }
  | { readonly kind: "settled"; readonly run: OrchestrationLiveRun };

export interface OrchestrationRunRegistry {
  /** Live runs in start order. */
  list(): readonly OrchestrationLiveRun[];
  get(runId: string): OrchestrationLiveRun | undefined;
  /**
   * Stops a live run: lanes in flight are cancelled (not detached) and the run settles as paused with reason
   * `cancelled`. Returns false when the run is not live in this session.
   */
  cancel(runId: string): boolean;
  /** Listener for start, progress and settle events; returns the unsubscribe function. */
  subscribe(listener: (event: OrchestrationRunRegistryEvent) => void): () => void;
}

/** The tool's side of the registry: register a started run, report progress, and remove it when it settles. */
export interface OrchestrationRunRegistryWriter extends OrchestrationRunRegistry {
  register(input: {
    readonly runId: string;
    readonly scriptSha256: string;
    readonly startedAtMs: number;
    readonly handle: OrchestrationRunHandle;
    readonly toolCallId?: string;
    readonly tracksScriptLanes?: true;
    /** Called by cancel() before the handle aborts, so the launcher cancels lanes instead of detaching them. */
    readonly onCancel?: () => void;
  }): void;
  progress(runId: string, update: { readonly phase?: string }): void;
  settle(runId: string, snapshot: OrchestrationRunSnapshot): void;
}

interface Entry {
  readonly runId: string;
  readonly scriptSha256: string;
  readonly startedAtMs: number;
  readonly handle: OrchestrationRunHandle;
  readonly toolCallId?: string;
  readonly tracksScriptLanes?: true;
  readonly onCancel?: () => void;
  phase?: string;
}

export function createOrchestrationRunRegistry(): OrchestrationRunRegistryWriter {
  const entries = new Map<string, Entry>();
  const listeners = new Set<(event: OrchestrationRunRegistryEvent) => void>();
  const view = (entry: Entry, snapshot: OrchestrationRunSnapshot = entry.handle.snapshot()): OrchestrationLiveRun => ({
    runId: entry.runId,
    scriptSha256: entry.scriptSha256,
    startedAtMs: entry.startedAtMs,
    ...(entry.toolCallId !== undefined ? { toolCallId: entry.toolCallId } : {}),
    ...(entry.phase !== undefined ? { phase: entry.phase } : {}),
    ...(entry.tracksScriptLanes === true ? { tracksScriptLanes: true } : {}),
    snapshot
  });
  const emit = (event: OrchestrationRunRegistryEvent): void => {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        // A drawing listener must not break the run.
      }
    }
  };
  return {
    list: () => [...entries.values()].map((entry) => view(entry)),
    get: (runId) => {
      const entry = entries.get(runId);
      return entry === undefined ? undefined : view(entry);
    },
    cancel: (runId) => {
      const entry = entries.get(runId);
      if (entry === undefined) return false;
      entry.onCancel?.();
      entry.handle.abort("cancelled");
      return true;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    register: (input) => {
      const entry: Entry = {
        runId: input.runId,
        scriptSha256: input.scriptSha256,
        startedAtMs: input.startedAtMs,
        handle: input.handle,
        ...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
        ...(input.tracksScriptLanes === true ? { tracksScriptLanes: true } : {}),
        ...(input.onCancel !== undefined ? { onCancel: input.onCancel } : {})
      };
      entries.set(input.runId, entry);
      emit({ kind: "started", run: view(entry) });
    },
    progress: (runId, update) => {
      const entry = entries.get(runId);
      if (entry === undefined) return;
      if (update.phase !== undefined) entry.phase = update.phase;
      emit({ kind: "progress", run: view(entry) });
    },
    settle: (runId, snapshot) => {
      const entry = entries.get(runId);
      if (entry === undefined) return;
      entries.delete(runId);
      emit({ kind: "settled", run: view(entry, snapshot) });
    }
  };
}
