// Omega Agent Harness OS - SDK: deliver a process-table stop to the `main` running the process.
//
// The process table is the operator's control plane: `kill`, `stop`, `requestStop`, `fail`, the tree
// cascades, a budget kill and a preemption each change a row. This module subscribes once per harness to
// the kernel's committed transitions and turns each one that ends or reclaims a running process into an
// abort of that process's signal, with a typed reason. The agent process wrapper hands the signal to
// `main` as `ctx.signal` and to every command `ctx.exec` and `ctx.verify` start, so the sandbox provider
// ends the command; it resolves `start()` at the stop and refuses every later governed call with the
// same reason. A plain pause does not abort anything: it only makes the wrapper's governed calls wait.

import type { AgentProcessKernel, AgentProcessRecord, AgentProcessTransition } from "../../harness-os-process-kernel.js";
import { PROCESS_PREEMPTED_METADATA_KEY } from "../runtime/durable-process-kernel.js";
import { HarnessSdkError } from "./errors.js";

/**
 * Why a running agent process was told to stop, by the transition that did it: `killed` (a kill or a tree
 * kill), `budget_exceeded` (a kill with category `budget`: the wall-clock timer or a spend breach),
 * `stopped`, `process_failed` (`fail`, `markStale` or `markOrphans` failing it), `stop_requested` (a
 * `requestStop` or a tree stop request) and `preempted` (a pause carrying the preemption marker).
 */
export type AgentProcessStopCode =
  | "killed"
  | "budget_exceeded"
  | "stopped"
  | "process_failed"
  | "stop_requested"
  | "preempted";

/** A stop delivered to a running agent process. */
export interface AgentProcessStop {
  /** The error code `start()` and every later governed call report. */
  readonly code: AgentProcessStopCode;
  /** The process record right after the stopping transition (without `onTransition`: as read when the stop was delivered). */
  readonly record: AgentProcessRecord;
  /** The reason the transition recorded, when it has one. */
  readonly reason?: string;
}

const STOP_PHRASE: Readonly<Record<AgentProcessStopCode, string>> = {
  killed: "killed",
  budget_exceeded: "killed",
  stopped: "stopped",
  process_failed: "failed",
  stop_requested: "asked to stop",
  preempted: "preempted"
};

/** The stop a transition delivers, or `undefined` for one that leaves the running `main` alone. */
export function stopOfTransition(transition: AgentProcessTransition): AgentProcessStop | undefined {
  const { event, record } = transition;
  const base = { record, ...(event.reason !== undefined ? { reason: event.reason } : {}) };
  switch (transition.to) {
    case "killed":
      return { code: event.category === "budget" ? "budget_exceeded" : "killed", ...base };
    case "stopped":
      return { code: "stopped", ...base };
    case "failed":
      return { code: "process_failed", ...base };
    case "stopping":
      return { code: "stop_requested", ...base };
    case "paused":
      return event.metadata?.[PROCESS_PREEMPTED_METADATA_KEY] === true ? { code: "preempted", ...base } : undefined;
    default:
      return undefined;
  }
}

/**
 * The error a stop raises: the reason of the aborted signal, `start()`'s `error`, and later calls' throw.
 * Its message is `Agent process <id> <killed|stopped|failed|asked to stop|preempted>: <reason>.`
 */
export function stopError(processId: string, stop: AgentProcessStop): HarnessSdkError {
  const because = stop.reason !== undefined ? `: ${stop.reason}` : "";
  return new HarnessSdkError(stop.code, `Agent process ${processId} ${STOP_PHRASE[stop.code]}${because}.`, {
    processId,
    status: stop.record.status,
    ...(stop.reason !== undefined ? { reason: stop.reason } : {})
  });
}

/** One running process's view of the process table. */
export interface ProcessStopWatch {
  /** Aborted at the first stop, with that stop's {@link HarnessSdkError} as `reason`. */
  readonly signal: AbortSignal;
  /** The first stop delivered, if any. */
  stopped(): AgentProcessStop | undefined;
  /** Run `callback` once at the first stop, when it is delivered, or at once when already stopped. */
  onStop(callback: (stop: AgentProcessStop) => void): void;
  /** Resolves at this process's next transition, or when the watch is released or the harness wakes it. */
  nextChange(): Promise<void>;
  /** Stop watching; pending `nextChange()` promises resolve. */
  release(): void;
}

/** The per-harness registry of watched processes. */
export interface ProcessStopSignals {
  /** Watch one process. A process already stopped when the watch starts is delivered its stop at once. */
  watch(processId: string): ProcessStopWatch;
  /** Resolve every pending `nextChange()`, so calls waiting out a pause re-check (the harness stopped). */
  wake(): void;
  /** Unsubscribe from the kernel and release every watch. */
  dispose(): void;
}

interface WatchState {
  readonly controller: AbortController;
  stop?: AgentProcessStop;
  readonly callbacks: Array<(stop: AgentProcessStop) => void>;
  readonly waiters: Set<() => void>;
  /** Reading only (a kernel without `onTransition`): the last event replayed, and the timer that reads on. */
  seenSeq: number;
  timer?: ReturnType<typeof setInterval>;
}

/** How often a watch reads its process when the kernel has no `onTransition` to call it. */
const READ_EVERY_MS = 100;

/**
 * Subscribe to `kernel` and deliver stops to the processes a harness runs. A kernel without `onTransition`
 * is read instead: each watch replays its process's status moves at every `stopped()` call and every
 * 100 ms, so a stop arrives up to 100 ms late and `ctx.signal` aborts then.
 */
export function createProcessStopSignals(kernel: AgentProcessKernel): ProcessStopSignals {
  const watches = new Map<string, WatchState>();
  const wakeAll = (state: WatchState): void => {
    const waiters = [...state.waiters];
    state.waiters.clear();
    for (const resolve of waiters) resolve();
  };
  const deliver = (processId: string, state: WatchState, stop: AgentProcessStop): void => {
    if (state.stop !== undefined) return;
    state.stop = stop;
    state.controller.abort(stopError(processId, stop));
    for (const callback of state.callbacks.splice(0)) callback(stop);
  };
  const hear = (transition: AgentProcessTransition): void => {
    const state = watches.get(transition.processId);
    if (state === undefined) return;
    const stop = stopOfTransition(transition);
    if (stop !== undefined) deliver(transition.processId, state, stop);
    wakeAll(state);
  };
  const unsubscribe = typeof kernel.onTransition === "function" ? kernel.onTransition(hear) : undefined;
  // Without `onTransition`: replay the status moves logged since the last read, as the kernel would call them.
  const replay = (processId: string, state: WatchState): void => {
    const record = kernel.getProcess(processId);
    if (record === undefined) return;
    for (const event of record.events.filter((logged) => logged.seq > state.seenSeq)) {
      state.seenSeq = event.seq;
      const { fromStatus: from, toStatus: to } = event;
      if (from !== undefined && to !== undefined && from !== to) hear({ processId, from, to, event, record });
    }
  };
  const forget = (processId: string, state: WatchState): void => {
    if (state.timer !== undefined) clearInterval(state.timer);
    if (watches.get(processId) === state) watches.delete(processId);
    wakeAll(state);
  };

  return {
    watch(processId) {
      const state: WatchState = { controller: new AbortController(), callbacks: [], waiters: new Set(), seenSeq: -1 };
      watches.set(processId, state);
      // A stop that landed before the watch started (between spawn and here) is delivered now.
      const current = kernel.getProcess(processId);
      const last = current?.events[current.events.length - 1];
      if (current !== undefined && last?.toStatus === current.status && last.fromStatus !== undefined) {
        const stop = stopOfTransition({ processId, from: last.fromStatus, to: current.status, event: last, record: current });
        if (stop !== undefined) deliver(processId, state, stop);
      }
      if (unsubscribe === undefined) {
        state.seenSeq = last?.seq ?? -1;
        state.timer = setInterval(() => replay(processId, state), READ_EVERY_MS);
        state.timer.unref?.();
      }
      return {
        signal: state.controller.signal,
        stopped: () => {
          // Without `onTransition`, read now: a governed call must see a stop the timer has not read yet.
          if (state.timer !== undefined && watches.get(processId) === state) replay(processId, state);
          return state.stop;
        },
        onStop(callback) {
          if (state.stop !== undefined) callback(state.stop);
          else state.callbacks.push(callback);
        },
        nextChange: () =>
          watches.get(processId) === state ? new Promise<void>((resolve) => state.waiters.add(resolve)) : Promise.resolve(),
        release: () => forget(processId, state)
      };
    },
    wake() {
      for (const state of watches.values()) wakeAll(state);
    },
    dispose() {
      unsubscribe?.();
      for (const [processId, state] of [...watches]) forget(processId, state);
    }
  };
}
