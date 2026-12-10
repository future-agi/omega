import type { OmegaApp, OmegaAppRunOptions, OmegaRunValue, OmegaWorkflowRunOptions } from "./framework.js";
import { ownField } from "./own-fields.js";
import type { RuntimeModelStreamEventHandler, RuntimeToolResultContext, RuntimeTurnCommittedHandler } from "./runtime.js";
import type { JsonObject, JsonValue, ModelStreamEvent, RunOutput, RuntimeContext, ToolCall, ToolResult } from "./types.js";
import type { AgentWorkflowCheckpoint, AgentWorkflowRunOutput, AgentWorkflowStepResult, AgentWorkflowStreamEvent } from "./workflow.js";
import { currentStreamWriterScope, withToolNodeProgress, type WorkflowStepHooks, type WorkflowToolNodeHookContext } from "./workflow-step-hooks.js";

type ModelContext = Parameters<RuntimeModelStreamEventHandler>[1];
type Turn = Parameters<RuntimeTurnCommittedHandler>[0];
type Checkpoint = { readonly turn: Turn; readonly context: RuntimeContext };

/** Existing run-hook payloads, tagged by channel; tool stream presentations are distinct from plans/results. */
export type RunStreamEvent =
  | { readonly channel: "message"; readonly event: ModelStreamEvent; readonly context: ModelContext }
  | { readonly channel: "tool"; readonly kind: "stream"; readonly event: ModelStreamEvent; readonly context: ModelContext }
  | { readonly channel: "tool"; readonly kind: "call"; readonly call: ToolCall; readonly context: RuntimeContext & { readonly turn: number } }
  | { readonly channel: "tool"; readonly kind: "result"; readonly result: ToolResult; readonly context: RuntimeToolResultContext }
  | { readonly channel: "progress"; readonly update: JsonValue }
  | ({ readonly channel: "step" } & Checkpoint)
  | ({ readonly channel: "interrupt"; readonly error: unknown } & Checkpoint)
  | { readonly channel: "final"; readonly output: RunOutput };

/** Channels selectable on agent and workflow streams; omitting channels selects all. */
export type Channel = RunStreamEvent["channel"] | "state" | "checkpoint";
/** Runner payloads with the enclosing node-id chain (root: []); map items share their parent node path. */
export type WorkflowStreamEvent = { readonly path: readonly string[] } & (
  | { readonly channel: "step"; readonly nodeId: string; readonly status: "started" | AgentWorkflowStepResult["status"] }
  | { readonly channel: "state"; readonly nodeId: string; readonly output: AgentWorkflowStepResult["output"] }
  | { readonly channel: "checkpoint"; readonly superstep: number; readonly completedNodeIds: readonly string[]; readonly nextNodeIds: readonly string[] }
  | { readonly channel: "interrupt"; readonly nodeId?: string; readonly event: AgentWorkflowStreamEvent }
  | { readonly channel: "final"; readonly output: AgentWorkflowRunOutput }
);

/**
 * Lazily runs one app invocation, buffering existing hook events in arrival order. Consume promptly.
 * Model tool-call fragments/presentations use tool/stream; plans use tool/call; ordered results use tool/result.
 * Progress is run-scoped JSON (tools can include their own correlation ids); step means a committed model turn.
 * Approval checkpoint + rejection ends with interrupt, not final; other failures throw after queued events.
 * Caller hooks retain their return values and failure semantics. Breaking iteration aborts the run;
 * tools must cooperate with their signal. No app-wide listeners or runtime configuration are changed.
 * Only message events retain the model presentation policy: tool results, checkpoints and final output
 * are the original diagnostic/return payloads, not a new publication-safe projection.
 */
export function streamRun(
  app: Pick<OmegaApp, "run">, agentName: string, input: OmegaRunValue, options: OmegaAppRunOptions & { readonly channels?: readonly Channel[] } = {}
): AsyncGenerator<RunStreamEvent, void, unknown> {
  // Match app.run's options-over-input signal precedence, then give the run our cancellable child.
  const source = options.signal ?? (typeof input === "object" && !Array.isArray(input) ? input.signal : undefined);
  return streamEvents<RunStreamEvent>(source, options.channels, (emit, signal) => {
    let checkpointFailed = false;
    let pending: Checkpoint | undefined;
    return withToolNodeProgress(
      (update) => emit({ channel: "progress", update }),
      () => app.run(agentName, input, {
        ...options, signal,
        onModelStreamEvent(event, context) {
          if (event.kind === "model.stream.tool_call" || event.kind === "model.stream.tool_call_delta") {
            emit({ channel: "tool", kind: "stream", event, context });
          } else emit({ channel: "message", event, context });
          return options.onModelStreamEvent?.(event, context);
        },
        onToolPlan(calls, context) {
          for (const call of calls) emit({ channel: "tool", kind: "call", call, context });
          return options.onToolPlan?.(calls, context);
        },
        onToolResult(result, context) {
          emit({ channel: "tool", kind: "result", result, context });
          return options.onToolResult?.(result, context);
        },
        onTurnCommitted(turn, context) {
          emit({ channel: "step", turn, context });
          return options.onTurnCommitted?.(turn, context);
        },
        async onToolApprovalPending(turn, context) {
          try { await options.onToolApprovalPending?.(turn, context); }
          catch (error) { checkpointFailed = true; throw error; }
          pending = { turn, context };
        }
      })
    ).then((output) => {
      emit({ channel: "final", output });
    }, (error: unknown) => {
      if (pending !== undefined && !checkpointFailed && !signal.aborted) {
        emit({ channel: "interrupt", ...pending, error });
      } else throw error;
    });
  });
}

// LangGraph-named stream modes for `streamWorkflow`, shared with entrypoint(...).stream (functional-stream.ts).
export type { StreamMode } from "./stream-modes.js";
import { STREAM_MODES, unknownModeError, type StreamMode } from "./stream-modes.js";
// The modes live in stream-modes.ts so the `export *` of this module in index.ts keeps STREAM_MODES internal.
type StateEvent = Extract<WorkflowStreamEvent, { readonly channel: "state" }>;
type CheckpointEvent = Extract<WorkflowStreamEvent, { readonly channel: "checkpoint" }>;
type StepEvent = Extract<WorkflowStreamEvent, { readonly channel: "step" }>;
type MessageEvent = { readonly channel: "message"; readonly path: readonly string[]; readonly nodeId: string; readonly event: JsonObject };
type ProgressEvent = { readonly channel: "progress"; readonly update: JsonValue; readonly path?: readonly string[]; readonly nodeId?: string };
/** A node's committed channel write, as a state graph's checkpoint records it (`null`: the node wrote none). */
type ChannelWrite = { readonly nodeId: string; readonly output: JsonValue };
/** The mode sources' state event: the run it belongs to, and whether its graph declares `state`. */
type StateSource = StateEvent & { readonly runId: string; readonly stateful: boolean };
/** The mode sources' checkpoint event: the run it belongs to, a copy of its shared channels and its committed writes. */
type CheckpointSource = CheckpointEvent & { readonly runId: string; readonly shared?: JsonObject; readonly writes?: readonly ChannelWrite[]; readonly detail?: CheckpointDetail };
/** What a `checkpoints` chunk adds to the checkpoint event, as the deployed server's `checkpoints` frames name it. */
type CheckpointDetail = {
  readonly checkpointId: string; readonly phase: AgentWorkflowCheckpoint["phase"];
  readonly next: readonly string[]; readonly completed: readonly string[]; readonly values: JsonObject;
};
/** A `checkpoints` chunk: the checkpoint event, plus the id a resume or fork takes, its phase and its saved state. */
export type CheckpointChunk = CheckpointEvent & CheckpointDetail;
/** One pause of a run: the value it waits on (`null` for a breakpoint) and the id its answer is addressed by. */
export interface InterruptItem { readonly value: JsonValue; readonly id: string }
/** The chunk `updates` and `values` end with when a run pauses, as LangGraph sends it. */
export interface InterruptChunk { readonly __interrupt__: readonly InterruptItem[] }
type ModeSourceEvent = Exclude<WorkflowStreamEvent, { readonly channel: "state" | "checkpoint" }> | StateSource | CheckpointSource | MessageEvent | ProgressEvent;
/** Chunk payload of each stream mode. */
export interface StreamModeChunks {
  /**
   * The committed state of one run, once per superstep, when its first checkpoint for that superstep is recorded.
   * On a graph that declares `state`, `state` is the shared channel state (a copy); otherwise it is the run's
   * committed node outputs, keyed by node id. Map items and child runs that share a path each have their own.
   */
  readonly values: { readonly path: readonly string[]; readonly superstep: number; readonly state: Readonly<Record<string, AgentWorkflowStepResult["output"]>> } | InterruptChunk;
  /**
   * One entry per completed node. On a graph that declares `state`, `output` is the node's committed channel write
   * (`null` when the node wrote none), sent once, when the checkpoint that closes its superstep is recorded: the
   * `after_superstep` checkpoint, or the `failed` or `waiting` checkpoint that ends the run there. A waiting superstep
   * that defers its barrier (a child stopped inside it) commits nothing yet: its writes are sent when a resume completes
   * that superstep. A node whose write did not reduce, or that did not succeed, sends none. Copies of a checkpoint
   * recorded while a child runs send nothing. On other graphs, `output` is the node's output, sent when the node finishes.
   * A run that pauses ends with an `{ __interrupt__: [{ value, id }] }` chunk (see `InterruptChunk`), here and in `values`.
   */
  readonly updates: Pick<StateEvent, "path" | "nodeId" | "output"> | InterruptChunk;
  /** Step starts and finishes plus checkpoints. */
  readonly debug: StepEvent | CheckpointEvent;
  /** Model stream events of agent steps, as the `workflow.model.stream` events carry them (content summarized as the trace records it). */
  readonly messages: Pick<MessageEvent, "path" | "nodeId" | "event">;
  /**
   * What tools report with `reportToolProgress`, or write with `getStreamWriter()`, while the workflow runs, in order. A single
   * mode yields the bare value; a list yields `{ mode, chunk, path, nodeId }`, naming the enclosing graphs and the emitting node.
   */
  readonly custom: JsonValue;
  /** A checkpoint event with its `checkpointId`, `phase`, `next`, `completed` and saved `values`. */
  readonly checkpoints: CheckpointChunk;
  /** Node starts and finishes. */
  readonly tasks: StepEvent;
}
/** The `streamMode` option: one mode, or a list of modes. */
export type StreamModeOption = StreamMode | readonly StreamMode[];
/** Chunk type for a `streamMode` option: bare for one mode, `{ mode, chunk }` for a list. */
export type WorkflowModeStream<O extends StreamModeOption> =
  O extends StreamMode ? StreamModeChunks[O]
    : O extends readonly (infer M extends StreamMode)[] ? { [K in M]: { readonly mode: K; readonly chunk: StreamModeChunks[K] } & (K extends "custom" ? Partial<ChunkMeta> : unknown) }[M] : never;

/** What a chunk adds to the `{ mode, chunk }` form: the emitting node of a `custom` chunk. */
type ChunkMeta = { readonly path: readonly string[]; readonly nodeId?: string };
function modeChunks(modes: ReadonlySet<StreamMode>): (event: ModeSourceEvent) => [StreamMode, unknown, ChunkMeta?][] {
  const committed = new Map<string, Record<string, AgentWorkflowStepResult["output"]>>();
  const lastSuperstep = new Map<string, number>();
  const paused = new Map<string, InterruptItem>();
  return (event) => {
    const out: [StreamMode, unknown, ChunkMeta?][] = [];
    // The root's own pauses (a child's wait is lifted onto its step), sent after everything else the run produced.
    if (event.channel === "interrupt") {
      if (event.path.length === 0) for (const item of interruptItems(event.event)) paused.set(item.id, item);
      return out;
    }
    if (event.channel === "final") {
      if (event.output.status === "waiting" && paused.size > 0) {
        const chunk: InterruptChunk = { __interrupt__: [...paused.values()] };
        if (modes.has("updates")) out.push(["updates", chunk]);
        if (modes.has("values")) out.push(["values", chunk]);
      }
      return out;
    }
    if (event.channel === "progress") {
      if (modes.has("custom")) out.push(event.path === undefined ? ["custom", event.update] : ["custom", event.update, { path: event.path, ...(event.nodeId !== undefined ? { nodeId: event.nodeId } : {}) }]);
      return out;
    }
    if (event.channel === "message") {
      if (modes.has("messages")) out.push(["messages", { path: event.path, nodeId: event.nodeId, event: event.event }]);
      return out;
    }
    // Keyed by run: map items and child runs that share a path keep their own outputs and supersteps.
    if (event.channel === "state") {
      if (modes.has("updates") && !event.stateful) out.push(["updates", { path: event.path, nodeId: event.nodeId, output: event.output }]);
      const state = committed.get(event.runId) ?? {};
      state[event.nodeId] = event.output; committed.set(event.runId, state);
    }
    if (event.channel === "step") {
      if (modes.has("tasks")) out.push(["tasks", event]);
      if (modes.has("debug")) out.push(["debug", event]);
    }
    if (event.channel === "checkpoint") {
      const { path, superstep, completedNodeIds, nextNodeIds } = event;
      if (modes.has("updates")) for (const write of event.writes ?? []) out.push(["updates", { path, nodeId: write.nodeId, output: write.output }]);
      // The chunk carries the public checkpoint fields only, not what the mode sources added.
      const checkpoint: CheckpointEvent = { channel: "checkpoint", path, superstep, completedNodeIds, nextNodeIds };
      if (modes.has("checkpoints")) out.push(["checkpoints", event.detail === undefined ? checkpoint : { ...checkpoint, ...event.detail }]);
      if (modes.has("debug")) out.push(["debug", checkpoint]);
      if (modes.has("values") && lastSuperstep.get(event.runId) !== superstep) {
        lastSuperstep.set(event.runId, superstep);
        out.push(["values", { path, superstep, state: event.shared ?? { ...(committed.get(event.runId) ?? {}) } }]);
      }
    }
    return out;
  };
}

/** Lazily streams a workflow definition as app.runWorkflow accepts it, including nested nodes and checkpoints.
 * Paths contain enclosing node ids, not the current node; final is the root result, including waiting/failed runs.
 * Raw outputs are diagnostic. Filtering skips no execution or hooks; leaving aborts the run. */
export function streamWorkflow(app: Pick<OmegaApp, "runWorkflow">, workflow: Parameters<OmegaApp["runWorkflow"]>[0], input: Parameters<OmegaApp["runWorkflow"]>[1], options?: OmegaWorkflowRunOptions & { readonly channels?: readonly Channel[] | undefined }): AsyncGenerator<WorkflowStreamEvent, void, unknown>;
/** With `streamMode`, yields LangGraph-style chunks: a single mode yields bare chunks, a list yields `{ mode, chunk }`.
 * An unknown mode throws a TypeError before the run starts; `channels`, when also given, wins and selects raw events. */
export function streamWorkflow<const O extends StreamModeOption>(app: Pick<OmegaApp, "runWorkflow">, workflow: Parameters<OmegaApp["runWorkflow"]>[0], input: Parameters<OmegaApp["runWorkflow"]>[1], options: OmegaWorkflowRunOptions & { readonly channels?: undefined; readonly streamMode: O }): AsyncGenerator<WorkflowModeStream<O>, void, unknown>;
export function streamWorkflow(app: Pick<OmegaApp, "runWorkflow">, workflow: Parameters<OmegaApp["runWorkflow"]>[0], input: Parameters<OmegaApp["runWorkflow"]>[1], options: OmegaWorkflowRunOptions & { readonly channels?: readonly Channel[]; readonly streamMode?: StreamModeOption }): AsyncGenerator<unknown, void, unknown>;
export function streamWorkflow(app: Pick<OmegaApp, "runWorkflow">, workflow: Parameters<OmegaApp["runWorkflow"]>[0], input: Parameters<OmegaApp["runWorkflow"]>[1], options: OmegaWorkflowRunOptions & { readonly channels?: readonly Channel[] | undefined; readonly streamMode?: StreamModeOption | undefined } = {}): AsyncGenerator<any, void, any> {
  // Own property only; the run options are copied without reading the key, so an inherited value is not read.
  const streamMode = Object.hasOwn(options, "streamMode") ? (options as { readonly streamMode?: StreamModeOption }).streamMode : undefined;
  const runOptions = { ...options };
  Reflect.deleteProperty(runOptions, "streamMode");
  const list = streamMode === undefined ? undefined : typeof streamMode === "string" ? [streamMode] : [...streamMode];
  if (list !== undefined) for (const mode of list) {
    if (!STREAM_MODES.includes(mode)) throw unknownModeError(mode);
  }
  if (list === undefined || options.channels !== undefined) return rawWorkflowStream(app, workflow, input, runOptions, undefined) as AsyncGenerator<WorkflowStreamEvent, void, unknown>;
  const source = rawWorkflowStream(app, workflow, input, runOptions, new Set(list)) as AsyncGenerator<ModeSourceEvent, void, unknown>;
  const select = modeChunks(new Set(list));
  const tagged = typeof streamMode !== "string";
  const mapped = (async function* () {
    for await (const event of source) {
      for (const [mode, chunk, meta] of select(event)) yield tagged ? { mode, chunk, ...meta } : chunk;
    }
  })();
  const finish = mapped.return.bind(mapped);
  return Object.assign(mapped, {
    async return(value?: unknown) { await source.return(undefined); return finish(value as undefined); },
    async [Symbol.asyncDispose]() { await source.return(undefined); await finish(undefined); }
  });
}
/** The run's events; with `modes` (the mode sources), also the sources those modes read, and state and checkpoint events with their run. */
function rawWorkflowStream(app: Pick<OmegaApp, "runWorkflow">, workflow: Parameters<OmegaApp["runWorkflow"]>[0], input: Parameters<OmegaApp["runWorkflow"]>[1], options: OmegaWorkflowRunOptions & { readonly channels?: readonly Channel[] | undefined }, modes: ReadonlySet<StreamMode> | undefined): AsyncGenerator<WorkflowStreamEvent | ModeSourceEvent, void, unknown> {
  return streamEvents<WorkflowStreamEvent | ModeSourceEvent>(options.signal, options.channels, (emit, signal) => {
    const stateful = statefulGraphs(workflow);
    // A tool node's report names its node, and its run's path (learned from the run's own events, which come first).
    const runPaths = new Map<string, readonly string[]>();
    const callerHooks = Object.hasOwn(options, "stepHooks") ? options.stepHooks : undefined;
    const progressHooks = modes === undefined ? undefined : withProgressHook(callerHooks, (ctx, update) => {
      // A run whose events this stream does not get (a nested run with `subgraphs: false`) streams no chunk.
      const path = runPaths.get(ctx.workflowRunId);
      if (path !== undefined) emit({ channel: "progress", update, path, nodeId: ctx.node.id });
      callerHooks?.onToolNodeProgress?.(ctx, update);
    });
    return withToolNodeProgress(
      modes !== undefined ? (update) => { const scope = currentStreamWriterScope(); emit(scope === undefined ? { channel: "progress", update } : { channel: "progress", update, path: scope.path, nodeId: scope.nodeId }); } : undefined,
      () => app.runWorkflow(workflow, input, {
      // Omega streams nested runs unless the caller's own option says `false`.
      ...options, signal, subgraphs: !(Object.hasOwn(options, "subgraphs") && options.subgraphs === false),
      // Own property only, as the `...options` spread copies it. Without one, the runner gets hooks with no prototype:
      // it reads `stepHooks` off the object it is given, which would otherwise answer with an inherited one.
      ...(progressHooks !== undefined ? { stepHooks: progressHooks as NonNullable<OmegaWorkflowRunOptions["stepHooks"]> }
        : Object.hasOwn(options, "stepHooks") ? {} : { stepHooks: Object.create(null) as NonNullable<OmegaWorkflowRunOptions["stepHooks"]> }),
      onEvent(event) {
        const path = event.path ?? [], nodeId = event.nodeId;
        if (modes !== undefined && (event.kind !== "workflow.model.stream" || !runPaths.has(event.workflowRunId))) runPaths.set(event.workflowRunId, path); // a forwarded token's path ends in its tool/member segments
        if (modes !== undefined && event.kind === "workflow.model.stream" && nodeId !== undefined && event.modelStream !== undefined)
          emit({ channel: "message", path, nodeId, event: event.modelStream });
        if (nodeId !== undefined && (event.kind === "workflow.step.started" || event.kind === "workflow.step.finished" || event.kind === "workflow.step.failed")) {
          emit({ channel: "step", path, nodeId, status: event.step?.status ?? "started" });
          if (event.kind === "workflow.step.finished") {
            const output = event.step?.output;
            emit(modes === undefined ? { channel: "state", path, nodeId, output }
              : { channel: "state", path, nodeId, output, runId: event.workflowRunId, stateful: stateful(path) });
          }
        }
        if (event.kind === "workflow.step.waiting" || (event.kind === "workflow.waiting" && event.metadata?.breakpoint !== undefined))
          emit({ channel: "interrupt", path, ...(nodeId !== undefined ? { nodeId } : {}), event });
        // A nested run's checkpoint arrives as workflow.subgraph.checkpointed; the channel carries both, told apart by path.
        if ((event.kind === "workflow.checkpointed" || event.kind === "workflow.subgraph.checkpointed") && event.checkpoint !== undefined) {
          const { superstep, completedNodeIds, nextNodeIds } = event.checkpoint;
          emit(modes === undefined ? { channel: "checkpoint", path, superstep, completedNodeIds, nextNodeIds }
            : { channel: "checkpoint", path, superstep, completedNodeIds, nextNodeIds, runId: event.workflowRunId, ...checkpointReads(event.checkpoint, modes, stateful(path)) });
        }
        return options.onEvent?.(event);
      }
    })).then((output) => { emit({ channel: "final", path: [], output }); });
  });
}

/**
 * The caller's step hooks with `onToolNodeProgress` replaced. Every other hook is read from the caller's object when the
 * runner reads it, inherited ones and later changes included, and runs with that object as `this`; the caller's object
 * is not written, so frozen hooks work.
 */
function withProgressHook(callerHooks: WorkflowStepHooks | undefined, onToolNodeProgress: (ctx: WorkflowToolNodeHookContext, update: JsonValue) => void): WorkflowStepHooks {
  return new Proxy(Object.create(null) as WorkflowStepHooks, {
    get(_target, key) {
      if (key === "onToolNodeProgress") return onToolNodeProgress;
      if (callerHooks === undefined || callerHooks === null) return undefined;
      const value: unknown = Reflect.get(callerHooks, key);
      return typeof value === "function" ? (...args: unknown[]) => Reflect.apply(value, callerHooks, args) as unknown : value;
    },
    has(_target, key) { return key === "onToolNodeProgress" || (callerHooks !== undefined && callerHooks !== null && key in callerHooks); }
  });
}

/**
 * What `values` and `updates` read from one checkpoint, copied when it is recorded: the shared channels when the
 * graph declares `state` (`values`), and on a state graph each node's committed write (`updates`) from a checkpoint
 * that closes its superstep (`closesSuperstep`).
 */
function checkpointReads(checkpoint: AgentWorkflowCheckpoint, modes: ReadonlySet<StreamMode>, stateful: boolean): Pick<CheckpointSource, "shared" | "writes"> {
  const shared = modes.has("values") ? ownField(checkpoint.state, "state") : undefined;
  const writes = modes.has("updates") && stateful && closesSuperstep(checkpoint) ? channelWrites(checkpoint.state) : undefined;
  const detail = modes.has("checkpoints") ? checkpointDetail(checkpoint) : undefined;
  return { ...(isJsonObject(shared) ? { shared: structuredClone(shared) } : {}), ...(writes !== undefined ? { writes } : {}), ...(detail !== undefined ? { detail } : {}) };
}

/** The saved checkpoint as the deployed server's `checkpoints` frame reports it; the scheduling input of a goto is not state. */
function checkpointDetail(checkpoint: AgentWorkflowCheckpoint): CheckpointDetail {
  const { gotoRuns: _list, gotoRun: _marker, ...values } = structuredClone(checkpoint.state);
  return { checkpointId: checkpoint.id, phase: checkpoint.phase, next: [...checkpoint.nextNodeIds], completed: [...checkpoint.completedNodeIds], values };
}

/** The pauses one root event announces: a waiting approval or wait step (a map's or child's several waits too), or a breakpoint. */
function interruptItems(event: AgentWorkflowStreamEvent): InterruptItem[] {
  const breakpoint = event.kind === "workflow.waiting" && isJsonObject(event.metadata) ? ownField(event.metadata, "breakpoint") : undefined;
  if (isJsonObject(breakpoint)) {
    const id = ownField(breakpoint, "checkpointId");
    return typeof id === "string" ? [{ value: null, id }] : [];
  }
  const waiting = event.kind === "workflow.step.waiting" ? event.step?.waiting : undefined;
  if (!isJsonObject(waiting)) return [];
  const pending = ownField(waiting, "pending");
  const states = Array.isArray(pending) ? pending.filter(isJsonObject) : [waiting];
  return states.flatMap((state) => {
    const kind = ownField(state, "kind");
    // A child's breakpoint can sit beside a sibling's wait in one pending list; it is addressed by its checkpoint.
    const key = kind === "approval" ? ownField(state, "approvalId") : kind === "wait" ? ownField(state, "resumeKey") ?? event.nodeId
      : kind === "breakpoint" ? ownField(state, "checkpointId") : undefined;
    return typeof key === "string" ? [{ value: kind === "breakpoint" ? null : ownField(state, "input") ?? null, id: key }] : [];
  });
}

/**
 * Whether a checkpoint is the one record of its own superstep's state barrier, so its writes are sent once. The
 * runner rebuilds the barrier each superstep before it records `after_superstep`, `failed` or `waiting`, except for
 * a wait that defers it (own `deferredChildBarrier`), which keeps the previous superstep's. A `finished` checkpoint
 * carries the last superstep's barrier again, and a copy recorded while a child runs (own `inFlightChildRuns`)
 * re-sends the last checkpoint: neither is read.
 */
function closesSuperstep(checkpoint: AgentWorkflowCheckpoint): boolean {
  const state = checkpoint.state;
  if (Object.hasOwn(state, "inFlightChildRuns")) return false;
  const phase = checkpoint.phase;
  return phase === "after_superstep" || phase === "failed" || (phase === "waiting" && !Object.hasOwn(state, "deferredChildBarrier"));
}

/** Each node's committed channel write in this superstep, in reduction order, from the checkpoint's state barrier. */
function channelWrites(state: JsonObject): ChannelWrite[] {
  const barrier = ownField(state, "stateBarrier");
  const contributions = isJsonObject(barrier) ? ownField(barrier, "contributions") : undefined;
  if (!Array.isArray(contributions)) return [];
  return contributions.flatMap((entry) => {
    if (!isJsonObject(entry)) return [];
    const nodeId = ownField(entry, "nodeId"), update = ownField(entry, "update");
    return typeof nodeId === "string" ? [{ nodeId, output: update === undefined ? null : structuredClone(update) }] : [];
  });
}

/**
 * Whether the graph at a path declares `state` channels, read from the definition as the runner reads it: the root
 * graph, then each enclosing `workflow` or `map` step's `config.workflow`. It is known before a node finishes, so a
 * graph without `state` keeps its step-finish `updates`. A path it cannot follow reads as a graph without `state`.
 */
function statefulGraphs(workflow: Parameters<OmegaApp["runWorkflow"]>[0]): (path: readonly string[]) => boolean {
  const known = new Map<string, boolean>();
  const root: unknown = Array.isArray(ownField(workflow, "nodes")) ? workflow : ownField(workflow, "workflow");
  return (path) => {
    const key = JSON.stringify(path);
    let found = known.get(key);
    if (found === undefined) {
      let graph = root;
      for (const id of path) graph = childGraph(graph, id);
      const declaration = isObject(graph) ? ownField(graph, "state") : undefined;
      found = isObject(declaration) && ownField(declaration, "channels") !== undefined;
      known.set(key, found);
    }
    return found;
  };
}

function childGraph(graph: unknown, nodeId: string): unknown {
  const nodes = isObject(graph) ? ownField(graph, "nodes") : undefined;
  if (!Array.isArray(nodes)) return undefined;
  const node = (nodes as readonly unknown[]).find((entry) => isObject(entry) && ownField(entry, "id") === nodeId);
  const config = isObject(node) ? ownField(node, "config") : undefined;
  return isObject(config) ? ownField(config, "workflow") : undefined;
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function isJsonObject(value: unknown): value is JsonObject {
  return isObject(value) && !Array.isArray(value);
}
function streamEvents<E extends { readonly channel: Channel }>(source: AbortSignal | undefined, channels: readonly Channel[] | undefined, start: (emit: (event: E) => void, signal: AbortSignal) => Promise<void>): AsyncGenerator<E, void, unknown> {
  const controller = new AbortController();
  const abort = () => controller.abort(source?.reason);
  const detach = () => source?.removeEventListener("abort", abort);
  const queue: E[] = [];
  let wake: (() => void) | undefined;
  let done = false, closed = false, failed = false, failure: unknown;
  const emit = (event: E) => {
    if (closed || done || (channels !== undefined && !channels.includes(event.channel))) return;
    queue.push(event); wake?.(); wake = undefined;
  };
  const finish = () => { done = true; detach(); wake?.(); wake = undefined; };
  const close = () => {
    closed = true; queue.length = 0; detach();
    if (!done) controller.abort();
    done = true; wake?.(); wake = undefined;
  };
  const iterator = (async function* (): AsyncGenerator<E, void, unknown> { try {
    if (source?.aborted) abort();
    else source?.addEventListener("abort", abort, { once: true });
    // Observe rejection even if the consumer leaves while a provider or tool is still unwinding.
    void Promise.resolve().then(() => start(emit, controller.signal)).then(finish, (error: unknown) => { failed = true; failure = error; finish(); });
    while (!done || queue.length > 0) {
      if (queue.length > 0) yield queue.shift()!;
      else await new Promise<void>((resolve) => { wake = resolve; });
    }
    if (failed && !closed) throw failure;
  } finally { close(); } })();
  return {
    next: iterator.next.bind(iterator),
    // A native generator queues return() behind next(); cancel and wake before joining that queue.
    return(value) { close(); return iterator.return(value); },
    throw: iterator.throw.bind(iterator),
    async [Symbol.asyncDispose]() { close(); await iterator.return(undefined); },
    [Symbol.asyncIterator]() { return this; }
  };
}
