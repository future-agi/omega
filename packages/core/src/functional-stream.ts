import { AsyncLocalStorage } from "node:async_hooks";
import { isFunctionalSuspended, type FunctionalInvokeOptions, type FunctionalInvokeResult } from "./functional-interrupt.js";
import type { WorkflowInvokeOptions } from "./functional-api.js";
import { ownField } from "./own-fields.js";
import type { RuntimeModelStreamEventHandler } from "./runtime.js";
import type { JsonValue, ModelStreamEvent } from "./types.js";
import { STREAM_MODES, unknownModeError, type StreamMode } from "./stream-modes.js";
import { withToolNodeProgress } from "./workflow-step-hooks.js";

/** What `entrypoint(...).stream` can yield: every `streamWorkflow` mode. */
export type EntrypointStreamMode = StreamMode;
/** One mode, or a non-empty list of modes; a repeated mode counts once. */
export type EntrypointStreamModeOption = EntrypointStreamMode | readonly EntrypointStreamMode[];

/** How many chunks `entrypoint(...).stream` holds unread before it aborts the run with `stream_buffer_full`. */
export const ENTRYPOINT_STREAM_BUFFER_LIMIT = 1024;

/** A task lifecycle event of the streamed invoke; `stepId` is the id `getState` reports for the task. */
export interface EntrypointTaskEvent {
  readonly name: string;
  readonly stepId: string;
  readonly status: "started" | "succeeded" | "failed";
  readonly result?: JsonValue;
}

/** The chunk each mode yields; every mode shares the `streamWorkflow` chunk shapes, with `path: [entrypointName]`. */
export interface EntrypointStreamChunks<Result> {
  /**
   * `{ path, nodeId: taskName, output: result }` per task finished in this invoke, then
   * `{ path, nodeId: entrypointName, output: value }`, or `{ path, nodeId: "__interrupt__", output: interrupts }` on a suspension.
   */
  readonly updates: { readonly path: readonly string[]; readonly nodeId: string; readonly output: unknown };
  /** `{ path, state }` once, with the value invoke resolved to as `state`, after previous state is saved. */
  readonly values: { readonly path: readonly string[]; readonly state: FunctionalInvokeResult<Result> };
  /** What `reportToolProgress` reported, in order. */
  readonly custom: JsonValue;
  /** Task started, succeeded and failed events. */
  readonly debug: EntrypointTaskEvent;
  /** What `reportModelStreamEvent` reported, with `nodeId` the task running it, or the entrypoint name in the body. */
  readonly messages: {
    readonly path: readonly string[];
    readonly nodeId: string;
    readonly event: ModelStreamEvent;
    readonly context: Parameters<RuntimeModelStreamEventHandler>[1];
  };
  /** `{ channel: "step", path, nodeId: taskName, status, stepId }` for each task started, succeeded and failed. */
  readonly tasks: {
    readonly channel: "step";
    readonly path: readonly string[];
    readonly nodeId: string;
    readonly status: EntrypointTaskEvent["status"];
    readonly stepId: string;
  };
  /** `{ channel: "checkpoint", path, superstep, completedNodeIds, nextNodeIds }` after each finished task and after previous state is saved. */
  readonly checkpoints: {
    readonly channel: "checkpoint";
    readonly path: readonly string[];
    readonly superstep: number;
    readonly completedNodeIds: readonly string[];
    readonly nextNodeIds: readonly string[];
  };
}

/** Chunk type for a `streamMode` option: bare for one mode, `{ mode, chunk }` for a list. */
export type EntrypointModeStream<O extends EntrypointStreamModeOption, Result> =
  O extends EntrypointStreamMode ? EntrypointStreamChunks<Result>[O]
    : O extends readonly (infer M extends EntrypointStreamMode)[]
      ? { [K in M]: { readonly mode: K; readonly chunk: EntrypointStreamChunks<Result>[K] } }[M] : never;

/** Invoke options plus the modes to yield. */
export type EntrypointStreamOptions<O extends EntrypointStreamModeOption> =
  WorkflowInvokeOptions & FunctionalInvokeOptions & { readonly streamMode?: O };

/** The `stream` method an entrypoint carries next to `invoke` and `getState`. */
export interface EntrypointStreamable<Input, Result> {
  /**
   * Runs one `invoke` and yields its progress by mode: `updates` (default), `values`, `custom`, `debug`, `messages`, `tasks` or `checkpoints`.
   *
   * - `streamMode` is one mode or a non-empty list of modes; a repeated mode counts once. At the call, before anything
   *   runs, an unknown mode throws the TypeError `streamWorkflow` throws.
   * - The run starts at the first `next()` and calls `invoke` once; invoke's validation, journal and previous-state
   *   saving are unchanged.
   * - `updates` yields `{ path: [entrypointName], nodeId: taskName, output: result }` for each task that finishes in
   *   this invoke (nested tasks included; tasks replayed from the journal yield nothing), then
   *   `{ path, nodeId: entrypointName, output: value }`; a suspension yields `{ path, nodeId: "__interrupt__", output: interrupts }` instead.
   * - `values` yields `{ path: [entrypointName], state }` once: `state` is the value invoke resolved to (the suspended
   *   envelope on a suspension), after previous state is saved.
   * - `custom` yields what `reportToolProgress` reports from the body and its tasks, in order.
   * - `debug` yields each task's started, succeeded and failed event.
   * - `messages` yields `{ path, nodeId, event, context }` for each model event a run reports through
   *   `reportModelStreamEvent` (pass it as the run's `onModelStreamEvent`); `nodeId` is the task that runs it, or the entrypoint name in the body.
   * - `tasks` yields `{ channel: "step", path, nodeId: taskName, status, stepId }` as each task starts, succeeds or fails;
   *   a task that suspends yields only started, and tasks replayed from the journal yield nothing.
   * - `checkpoints` yields `{ channel: "checkpoint", path, superstep, completedNodeIds, nextNodeIds }` (`superstep`
   *   counts from 0) after each finished task, then once after previous state is saved, before the final `updates` chunk.
   * - One mode yields bare chunks; a list yields `{ mode, chunk }` for the listed modes only. At the end the final
   *   `updates` chunk comes before `values`.
   * - invoke's rejection throws from the iterator after the queued chunks.
   * - `break`, `return()` or `Symbol.asyncDispose` aborts the run without waiting for it and drops queued chunks.
   *   Tasks check the signal at their boundary, and previous state is saved only when the body finished.
   * - At most `ENTRYPOINT_STREAM_BUFFER_LIMIT` (1024) chunks wait unread. The next push aborts the run, the queued
   *   chunks are delivered, then the iterator throws an `Error` with code `stream_buffer_full`.
   */
  stream<const O extends EntrypointStreamModeOption = "updates">(
    input: Input, options: EntrypointStreamOptions<O>
  ): AsyncGenerator<EntrypointModeStream<O, Result>, void, unknown>;
}

const EMPTY_MODES = "streamMode takes one mode or a non-empty list of modes.";

interface StreamListener {
  readonly entrypointName: string;
  /** The task whose body is running; absent in the entrypoint body. */
  readonly nodeId?: string;
  readonly notify: (event: EntrypointTaskEvent) => void;
  readonly message: (event: ModelStreamEvent, context: Parameters<RuntimeModelStreamEventHandler>[1], nodeId: string | undefined) => void;
  readonly saved: () => void;
}
const listeners = new AsyncLocalStorage<StreamListener>();

/** @internal Reports a task event to the stream of the entrypoint that runs it; does nothing without one. */
export function notifyEntrypointStream(entrypointName: string, event: EntrypointTaskEvent): void {
  const listener = listeners.getStore();
  if (listener === undefined || listener.entrypointName !== entrypointName) return;
  listener.notify(event.result === undefined ? event : { ...event, result: structuredClone(event.result) });
}

/** @internal Runs a task body so model events reported inside it carry the task name. */
export function withEntrypointTaskNode<T>(name: string, run: () => T): T {
  const listener = listeners.getStore();
  return listener === undefined ? run() : listeners.run({ ...listener, nodeId: name }, run);
}

/** @internal Reports that previous state was saved to the stream of the entrypoint that saved it. */
export function notifyEntrypointSaved(entrypointName: string): void {
  const listener = listeners.getStore();
  if (listener === undefined || listener.entrypointName !== entrypointName) return;
  listener.saved();
}

/**
 * Reports a model event to the `messages` stream of the entrypoint that runs the caller; does nothing outside a stream.
 * Pass it as a run's `onModelStreamEvent` from an entrypoint body or task: `app.run(input, { onModelStreamEvent: reportModelStreamEvent })`.
 */
export function reportModelStreamEvent(event: ModelStreamEvent, context: Parameters<RuntimeModelStreamEventHandler>[1]): void {
  const listener = listeners.getStore();
  if (listener === undefined) return;
  // A provider without stream() gives synthetic events that repeat the output; streamWorkflow leaves them out too.
  const metadata = ownField(event, "metadata");
  if (typeof metadata === "object" && metadata !== null && ownField(metadata, "synthetic") === true) return;
  listener.message(event, context, listener.nodeId);
}

function parseModes(options: unknown): { readonly modes: ReadonlySet<EntrypointStreamMode>; readonly list: boolean } {
  const given: unknown = typeof options === "object" && options !== null && Object.hasOwn(options, "streamMode")
    ? ownField(options, "streamMode") : undefined;
  // An explicit undefined means omitted; null and everything else that is not a mode or a list throws.
  const value = given === undefined ? "updates" : given;
  const requested: readonly unknown[] = typeof value === "string" ? [value] : Array.isArray(value) ? (value as readonly unknown[]).slice() : [value];
  // The same check and error as streamWorkflow; repeats count once.
  for (const mode of requested) {
    if (typeof mode !== "string" || !(STREAM_MODES as readonly string[]).includes(mode)) throw unknownModeError(mode);
  }
  if (requested.length === 0) throw new TypeError(EMPTY_MODES);
  return { modes: new Set(requested as readonly EntrypointStreamMode[]), list: Array.isArray(value) };
}

/** @internal Adds `stream` to an entrypoint handle; `stream` calls `handle.invoke`, not `this`. */
export function withEntrypointStream<Input, Result, H extends {
  invoke(input: Input, options: WorkflowInvokeOptions & FunctionalInvokeOptions): Promise<FunctionalInvokeResult<Result>>;
}>(name: string, handle: H): H & EntrypointStreamable<Input, Result> {
  const stream = (input: Input, options: EntrypointStreamOptions<EntrypointStreamModeOption>) => {
    const { modes, list } = parseModes(options);
    const source = ownField(options, "signal");
    const invokeOptions: Record<string, unknown> = {};
    for (const key of Object.keys(options)) if (key !== "streamMode") invokeOptions[key] = (options as unknown as Record<string, unknown>)[key];
    const controller = new AbortController();
    const abort = () => controller.abort(source?.reason);
    const detach = () => source?.removeEventListener("abort", abort);
    invokeOptions.signal = controller.signal;
    const queue: unknown[] = [];
    let wake: (() => void) | undefined;
    let done = false, closed = false, failed = false, failure: unknown, overflow: Error | undefined;
    const notifyWaiter = () => { wake?.(); wake = undefined; };
    const push = (mode: EntrypointStreamMode, chunk: unknown) => {
      if (closed || done || overflow !== undefined || !modes.has(mode)) return;
      if (queue.length >= ENTRYPOINT_STREAM_BUFFER_LIMIT) {
        overflow = Object.assign(
          new Error(`The entrypoint stream buffer holds ${ENTRYPOINT_STREAM_BUFFER_LIMIT} unread chunks; read faster or report less.`),
          { code: "stream_buffer_full" }
        );
        controller.abort(overflow);
        notifyWaiter();
        return;
      }
      queue.push(list ? { mode, chunk } : chunk);
      notifyWaiter();
    };
    const finish = () => { done = true; detach(); notifyWaiter(); };
    const close = () => {
      closed = true; queue.length = 0; detach();
      if (!done) controller.abort();
      done = true; notifyWaiter();
    };
    const run = async (): Promise<void> => {
      const completed: string[] = [];
      const running: string[] = [];
      let superstep = 0;
      const checkpoint = (final?: string) => push("checkpoints", {
        channel: "checkpoint", path: [name], superstep: superstep++,
        completedNodeIds: final === undefined ? completed.slice() : [...completed, final], nextNodeIds: running.slice()
      });
      const listener: StreamListener = {
        entrypointName: name,
        notify: (event) => {
          if (event.status === "started") running.push(event.stepId);
          else {
            const at = running.indexOf(event.stepId);
            if (at >= 0) running.splice(at, 1);
            if (event.status === "succeeded") completed.push(event.stepId);
          }
          push("tasks", { channel: "step", path: [name], nodeId: event.name, status: event.status, stepId: event.stepId });
          push("debug", event);
          if (event.status === "succeeded") {
            push("updates", { path: [name], nodeId: event.name, output: event.result === undefined ? undefined : structuredClone(event.result) });
          }
          if (event.status !== "started") checkpoint();
        },
        message: (event, context, nodeId) => push("messages", { path: [name], nodeId: nodeId ?? name, event, context }),
        saved: () => checkpoint(name)
      };
      const value = await listeners.run(listener, () => withToolNodeProgress(
        modes.has("custom") ? (update) => push("custom", update) : undefined,
        () => handle.invoke(input, invokeOptions as unknown as WorkflowInvokeOptions & FunctionalInvokeOptions)
      ));
      push("updates", isFunctionalSuspended(value)
        ? { path: [name], nodeId: "__interrupt__", output: value.interrupts }
        : { path: [name], nodeId: name, output: value });
      push("values", { path: [name], state: value });
    };
    const iterator = (async function* (): AsyncGenerator<unknown, void, unknown> { try {
      if (source?.aborted) abort();
      else source?.addEventListener("abort", abort, { once: true });
      // Observe rejection even if the consumer leaves while the body is still unwinding.
      void Promise.resolve().then(run).then(finish, (error: unknown) => { failed = true; failure = error; finish(); });
      while (!done || queue.length > 0) {
        if (queue.length > 0) yield queue.shift();
        else await new Promise<void>((resolve) => { wake = resolve; });
      }
      if (overflow !== undefined && !closed) throw overflow;
      if (failed && !closed) throw failure;
    } finally { close(); } })();
    return {
      next: iterator.next.bind(iterator),
      // A native generator queues return() behind next(); cancel and wake before joining that queue.
      return(value?: unknown) { close(); return iterator.return(value as undefined); },
      throw: iterator.throw.bind(iterator),
      async [Symbol.asyncDispose]() { close(); await iterator.return(undefined); },
      [Symbol.asyncIterator]() { return this; }
    };
  };
  return Object.assign(handle, { stream }) as unknown as H & EntrypointStreamable<Input, Result>;
}
