// A deployed agent's runs as a store: one immutable snapshot (messages, values, loading, error, run and resume ids,
// interrupt), replaced only on a change, with the `subscribe` / `getSnapshot` pair React's `useSyncExternalStore`
// takes. `@omega/sdk/react` wraps it in `useStream`; it imports no framework. A start is never retried: a refused one
// is the snapshot's error. A submit or join while a run streams closes that stream; only `stop` cancels a run.
// LangGraph's `submit(undefined, { command: { resume, update, goto } })` (or `resume(value)`) resumes the thread's waiting run
// through `runs.stream` and streams it into the same snapshot; the client refuses a bad command first.

import type { JsonObject, JsonValue } from "@omega/core";
import { connect } from "./client.js";
import { RemoteAgentError } from "./errors.js";
import type {
  RemoteAgentClient, RemoteClientLike, RemoteAssistantRef, RemoteCheckpointState, RemoteEventStream, RemoteInterrupt, RemoteRun, RemoteRunCommand, RemoteRunRequest,
  LangGraphStreamMode, RemoteStreamMode, RemoteStreamPart
} from "./types.js";

/** One model answer as it streams: the text pieces of one node's call and turn, joined in order. */
export interface RunStreamMessage {
  /** The run, node, call and turn it belongs to; stable while it streams. */
  readonly id: string;
  /** The run that streamed it. */
  readonly runId: string;
  /** The node whose model call it is. */
  readonly nodeId: string;
  /** The model that answered, when the server names it. */
  readonly model: string | null;
  /** The model call's turn, when the server names it. */
  readonly turn: number | null;
  /** The model call's id, when the server names it. */
  readonly callId: string | null;
  /** The text so far; a retraction empties it, and the pieces after it are the answer. */
  readonly text: string;
}

/** What the store holds: frozen, and replaced only when something in it changes. */
export interface RunStreamSnapshot {
  /** The model answers streamed so far, oldest first. */
  readonly messages: readonly RunStreamMessage[];
  /** The state at the last checkpoint streamed, or null before the first. */
  readonly values: JsonObject | null;
  /** A run is starting or streaming. */
  readonly isLoading: boolean;
  /** Why the last start, stream or cancel failed, or null. */
  readonly error: unknown;
  /** The thread the next run starts on, or null for a run on no thread. */
  readonly threadId: string | null;
  /** The run streamed last: keep it with `lastEventId` to `join` it again after a reload. */
  readonly runId: string | null;
  /** The id of the last frame read, to resume after. */
  readonly lastEventId: string | null;
  /** The pending interrupt of a run that stopped to wait for a person, or null (undefined with `frameView: "langgraph"`). */
  readonly interrupt: RemoteInterrupt | null;
  /**
   * Only with `frameView: "langgraph"`. `messages` is then LangGraph's `Message[]` (`{ type, content, id }`), read from
   * `values[messagesKey]` when the state holds it and built from the streamed answers otherwise; this keeps the
   * streamed model answers in the Omega shape.
   */
  readonly streamMessages?: readonly RunStreamMessage[];
  /** Only with `frameView: "langgraph"`: every waiting interrupt, each with `value` (the interrupt's `input`). */
  readonly interrupts?: readonly RemoteInterrupt[];
  /** Only with `frameView: "langgraph"`: a thread's state or history is being read (`switchThread`, mount). */
  readonly isThreadLoading?: boolean;
  /** Only with `frameView: "langgraph"` and `fetchStateHistory`: the thread's checkpoints, newest first. */
  readonly history?: readonly RemoteCheckpointState[];
}

/** What `reconnectOnMount` keeps a run in: `sessionStorage` when it exists, or any object with these three methods. */
export interface RunStreamStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** The entry or assistant runs use, the thread they start on, and the modes they stream in. */
export interface RunStreamStoreOptions {
  /** The assistant runs use; its entry is looked up once unless `entry` is given. */
  readonly assistant?: RemoteAssistantRef | string;
  /** The entry runs run. Default: the assistant's entry, else the server's default entry. */
  readonly entry?: string;
  /** The thread runs start on. Default: none until a run reports one, which later runs then use. */
  readonly threadId?: string;
  /** The modes runs stream in (default `messages` and `values`). */
  readonly streamMode?: readonly RemoteStreamMode[];
}

/**
 * What `createRunStreamStore` and `useStream` take with LangGraph's options: everything {@link RunStreamStoreOptions} has, a client that may be
 * left out (`apiUrl` and `apiKey` build one), the callbacks, `frameView`, and `streamMode` that also names LangGraph's `tools` and `lifecycle`
 * (refused by name before any request: this server has no frames for them).
 */
export interface LangGraphRunStreamStoreOptions extends Omit<RunStreamStoreOptions, "streamMode"> {
  /** LangGraph's name for `assistant`; give one of the two. */
  readonly assistantId?: string;
  /** Builds the client when none is passed (LangGraph's `apiUrl` and `apiKey`). */
  readonly apiUrl?: string;
  /** The bearer token for a client built from `apiUrl`. */
  readonly apiKey?: string;
  /**
   * `"langgraph"` makes the snapshot read as LangGraph's `useStream` does: `values` starts as `{}`, `messages` is
   * `Message[]`, `interrupt` is undefined or has `value`, `interrupts` and `isThreadLoading` exist, a submit with no
   * thread creates one first (`createThread`), and a thread's state is read when it is selected. Default `"omega"`.
   */
  readonly frameView?: "omega" | "langgraph";
  /** Create a thread on the first submit that has none, and keep using it. Default: true with `frameView: "langgraph"`. */
  readonly createThread?: boolean;
  /** The key of `values` that holds the messages with `frameView: "langgraph"` (default `"messages"`). */
  readonly messagesKey?: string;
  /** The state shown before the first checkpoint arrives (default `{}` with `frameView: "langgraph"`, else null). */
  readonly initialValues?: JsonObject;
  /** Also read the thread's checkpoint history when a thread is selected (`true`, or `{ limit }`). */
  readonly fetchStateHistory?: boolean | { readonly limit?: number };
  /** Keep the run in `storage` so that `reconnect()` (the hook calls it on mount) joins it after a reload. */
  readonly reconnectOnMount?: boolean | RunStreamStorage;
  /** Called with the thread's id when the store's thread becomes known or changes. */
  readonly onThreadId?: (threadId: string) => void;
  /** Called with the error a start, stream or cancel failed with (also in the snapshot). */
  readonly onError?: (error: unknown) => void;
  /** Called when a run's stream ends without an error; `state.values` is the last state streamed. */
  readonly onFinish?: (state: { readonly values: JsonObject | null }, run: { readonly run_id: string }) => void;
  /** Called once per run with `{ run_id, thread_id }` as soon as it is known. */
  readonly onCreated?: (run: { readonly run_id: string; readonly thread_id?: string }) => void;
  /** Called per `updates` frame; the store adds `updates` to the modes. */
  readonly onUpdateEvent?: (data: JsonValue, options: { readonly namespace: readonly string[] }) => void;
  /** Called per `custom` frame; the store adds `custom` to the modes. */
  readonly onCustomEvent?: (data: JsonValue, options: { readonly namespace: readonly string[] }) => void;
  /** Called per `checkpoints` frame; the store adds `checkpoints` to the modes. */
  readonly onCheckpointEvent?: (data: JsonValue, options: { readonly namespace: readonly string[] }) => void;
  /** Called per `tasks` frame; the store adds `tasks` to the modes. */
  readonly onTaskEvent?: (data: JsonValue, options: { readonly namespace: readonly string[] }) => void;
  /** Called per `debug` frame; the store adds `debug` to the modes. */
  readonly onDebugEvent?: (data: JsonValue, options: { readonly namespace: readonly string[] }) => void;
  /** Called by `stop()` after it closes the stream. */
  readonly onStop?: () => void;
  /** The modes runs stream in (default `messages` and `values`). */
  readonly streamMode?: readonly LangGraphStreamMode[];
}

/** A run request's fields besides its input, the start's thread and idempotency key, and LangGraph's per-submit options. */
export type RunStreamSubmitOptions = Omit<RemoteRunRequest, "input"> & {
  readonly threadId?: string;
  readonly idempotencyKey?: string;
  /** The modes this submit streams in, instead of the store's. */
  readonly streamMode?: LangGraphStreamMode | readonly LangGraphStreamMode[];
  /** Include nested graphs' frames (the client's `streamSubgraphs`). */
  readonly streamSubgraphs?: boolean;
  /** Accepted: a run the store streams is joined again with `join` or `reconnect()` after a drop. */
  readonly streamResumable?: boolean;
  /** The state to show at once, or a function of the current one; the next `values` frame replaces it. */
  readonly optimisticValues?: JsonObject | ((previous: JsonObject) => JsonObject);
  /** Called instead of the store's `onError` when this submit fails. */
  readonly onError?: (error: unknown) => void;
};
/** LangGraph's submit options the store refuses by name, before any request; `client.runs.fork` is the time-travel call. */
const REFUSED_SUBMIT = ["checkpoint", "config", "context", "feedbackKeys", "strictResume", "runId", "onCompletion"] as const;

/** LangGraph's command resume: the answer for the waiting interrupt of the store's thread (or `threadId`). */
export interface RunStreamCommandOptions {
  /** LangGraph's Command for the thread's waiting interrupt: `resume` answers it; `update` and `goto` steer the run that carries on. */
  readonly command: RemoteRunCommand;
  /** The thread to resume. Default: the store's thread. */
  readonly threadId?: string;
  /**
   * Sent with the interrupt's resolve, so a retried resolve of the same answer is answered once. It does not make two
   * resumes one: a second resume while one is in flight on the same thread shares the first instead.
   */
  readonly idempotencyKey?: string;
}

/** A framework-free store of a deployed agent's run stream, in the shape `useSyncExternalStore` takes. */
export interface RunStreamStore {
  /** Calls `listener` once after each change; returns the function that unsubscribes it. */
  subscribe(listener: () => void): () => void;
  /** The current snapshot: the same object until something changes. */
  getSnapshot(): RunStreamSnapshot;
  /** Starts a run with `input` and streams it; resolves when the stream ends and never rejects. */
  submit(input: JsonValue, options?: RunStreamSubmitOptions): Promise<void>;
  /** Resumes the thread's waiting run with `command` (resume, update, goto) and streams it; a bad command is refused by the client before any request. */
  submit(input: null | undefined, options: RunStreamCommandOptions): Promise<void>;
  /** `submit(undefined, { command: { resume: value } })`: answers the thread's waiting interrupt and streams the resumed run. */
  resume(value: JsonValue, options?: Omit<RunStreamCommandOptions, "command">): Promise<void>;
  /** Closes the stream and cancels its run, once; nothing when no run streams. */
  stop(): Promise<void>;
  /** Streams a run that already started, after `lastEventId` when given (as after a reload); from its start otherwise. */
  join(runId: string, lastEventId?: string): Promise<void>;
  /** Closes the stream and leaves its run going; the store stays usable. */
  close(): void;
}

/** The store `createRunStreamStore` returns for LangGraph's options: {@link RunStreamStore} and LangGraph's names for what a hook offers. */
export interface LangGraphRunStreamStore extends RunStreamStore {
  /** LangGraph's name for `join`. */
  joinStream(runId: string, lastEventId?: string): Promise<void>;
  /** The client the store streams through: the one passed, or the one built from `apiUrl`. */
  readonly client: RemoteAgentClient;
  /** Closes the stream, clears the snapshot and selects `threadId` (null: none); with `frameView: "langgraph"` or `fetchStateHistory` it reads the thread's state. */
  switchThread(threadId: string | null): Promise<void>;
  /** Reads the thread's state (and history with `fetchStateHistory`) into the snapshot; the store's thread unless `threadId` is given. */
  loadThread(threadId?: string): Promise<void>;
  /** Joins the run `reconnectOnMount` kept for the store's thread, from the last frame read; nothing when none is kept. */
  reconnect(): Promise<void>;
}

interface Follow { stream?: RemoteEventStream; runId?: string; stopped: boolean; cancelled: boolean; onError?: (error: unknown) => void }
type Patch = { -readonly [K in keyof RunStreamSnapshot]?: RunStreamSnapshot[K] };
const WAITING: ReadonlySet<string> = new Set(["waiting", "paused"]);
/** The mode each callback needs, added to the store's modes. */
const CALLBACK_MODES = [
  ["onUpdateEvent", "updates"], ["onCustomEvent", "custom"], ["onCheckpointEvent", "checkpoints"], ["onTaskEvent", "tasks"], ["onDebugEvent", "debug"]
] as const;
/** The options the store has no equivalent for, refused by name when the store is made. */
const REFUSED_OPTIONS: Readonly<Record<string, string>> = {
  onMetadataEvent: "the server sends no metadata events", onLangChainEvent: "the server sends no LangChain events",
  onToolEvent: "headless tools are not supported", tools: "headless tools are not supported", subagents: "subagents are not supported",
  throttle: "the snapshot is replaced per frame, so throttle in the component", queue: "submits are not queued: a submit while a run streams closes that stream",
  thread: "an external thread is not supported: pass threadId, or call switchThread", callerOptions: "pass a client, or apiUrl and apiKey",
  defaultHeaders: "pass a client made with connect(url, { defaultHeaders })"
};

const refused = (message: string): RemoteAgentError => new RemoteAgentError(null, "invalid_request", message);
const humanMessage = (index: number, content: JsonValue): JsonObject => ({ type: "human", id: `human-${index}`, content });

/** Creates a run stream store over `client`; nothing is sent until `submit` or `join`. */
export function createRunStreamStore(client: RemoteClientLike, options?: RunStreamStoreOptions): RunStreamStore;
/** With LangGraph's options (`apiUrl`, `assistantId`, `frameView`, the callbacks, ...) the client may be left out, and the store has LangGraph's names too. */
export function createRunStreamStore(client: undefined, options: LangGraphRunStreamStoreOptions): Omit<LangGraphRunStreamStore, "client"> & { readonly client: RemoteAgentClient };
/** With a client, the store keeps its type: arrays from the subpath client, pages from `connect()`. */
export function createRunStreamStore<C extends RemoteClientLike = RemoteAgentClient>(client: C | undefined, options: LangGraphRunStreamStoreOptions): Omit<LangGraphRunStreamStore, "client"> & { readonly client: C };
export function createRunStreamStore(client: RemoteClientLike | undefined, options: LangGraphRunStreamStoreOptions = {}): Omit<LangGraphRunStreamStore, "client"> & { readonly client: RemoteClientLike } {
  for (const [name, why] of Object.entries(REFUSED_OPTIONS)) {
    if ((options as Record<string, unknown>)[name] !== undefined) throw refused(`useStream does not support the ${name} option: ${why}.`);
  }
  if (options.frameView !== undefined && options.frameView !== "omega" && options.frameView !== "langgraph") throw refused('frameView is "omega" or "langgraph".');
  const messagesKey = options.messagesKey ?? "messages";
  if (options.messagesKey !== undefined && options.frameView !== "langgraph") throw refused('messagesKey needs frameView: "langgraph".');
  if (options.assistant !== undefined && options.assistantId !== undefined) throw refused("Pass assistant or assistantId, not both.");
  const api: RemoteClientLike = client ?? (() => {
    if (typeof options.apiUrl !== "string" || options.apiUrl === "") throw refused("useStream needs a client, or apiUrl (and apiKey).");
    return connect(options.apiUrl, { token: (Object.hasOwn(options, "apiKey") ? options.apiKey : undefined) ?? "" });
  })();
  const lg = options.frameView === "langgraph";
  const wantThread = options.createThread ?? lg;
  const given = options.assistantId ?? options.assistant;
  const preset = typeof given === "string" ? { id: given } : given;
  const extraModes = CALLBACK_MODES.filter(([callback]) => options[callback] !== undefined).map(([, mode]) => mode);
  const baseModes: readonly LangGraphStreamMode[] = options.streamMode ?? ["messages", "values"];
  // `tools` and `lifecycle` pass the type here and are refused by name by the client before any request (the casts below).
  const streamMode: readonly LangGraphStreamMode[] = [...baseModes, ...extraModes.filter((mode) => !baseModes.includes(mode))];
  const storage: RunStreamStorage | undefined = options.reconnectOnMount === undefined || options.reconnectOnMount === false ? undefined
    : options.reconnectOnMount === true ? (globalThis as { sessionStorage?: RunStreamStorage }).sessionStorage : options.reconnectOnMount;
  const keptKey = (thread: string | null): string => `omega:useStream:${thread ?? ""}`;
  const listeners = new Set<() => void>();
  const initialValues: JsonObject | null = options.initialValues ?? (lg ? {} : null);
  const humans: JsonObject[] = [];
  const base: RunStreamSnapshot = {
    messages: [], values: initialValues, isLoading: false, error: null, threadId: options.threadId ?? null, runId: null, lastEventId: null,
    interrupt: null
  };
  let state: RunStreamSnapshot = Object.freeze(lg
    ? { ...base, interrupt: undefined as unknown as null, streamMessages: [], interrupts: [], isThreadLoading: false, history: [] } : base);
  let current: Follow | undefined;
  let entry: Promise<string | undefined> | undefined;
  // LangGraph's Message[]: the state's own list, then the optimistic human messages it does not hold yet, or the streamed answers.
  const langgraphMessages = (snapshot: RunStreamSnapshot): readonly JsonValue[] => {
    const held = snapshot.values?.[messagesKey];
    const ids = new Set(Array.isArray(held) ? held.map((message) => (isRecord(message) ? message.id : undefined)) : []);
    const pending = humans.filter((message) => !ids.has(message.id));
    if (Array.isArray(held)) return [...held, ...pending];
    return [...humans, ...(snapshot.streamMessages ?? []).map((piece) => ({ type: "ai", id: piece.id, content: piece.text } as JsonObject))];
  };
  const withInterrupt = (interrupt: RemoteInterrupt | null | undefined): RemoteInterrupt | undefined =>
    interrupt === null || interrupt === undefined ? undefined : ({ ...interrupt, value: interrupt.input } as RemoteInterrupt);
  const set = (patch: Patch): void => {
    if (Object.entries(patch).every(([key, value]) => Object.is(state[key as keyof RunStreamSnapshot], value))) return;
    let next: RunStreamSnapshot = { ...state, ...patch };
    if (lg) {
      if ("interrupt" in patch) next = { ...next, interrupt: withInterrupt(patch.interrupt) as unknown as null };
      next = { ...next, messages: langgraphMessages(next) as unknown as readonly RunStreamMessage[] };
    }
    state = Object.freeze(next);
    for (const listener of [...listeners]) listener();
  };
  // The pieces of model answers are the snapshot's `messages` in the Omega view and `streamMessages` in LangGraph's.
  const pieces = (): readonly RunStreamMessage[] => (lg ? state.streamMessages ?? [] : state.messages);
  const piecesPatch = (list: readonly RunStreamMessage[]): Patch => (lg ? { streamMessages: list } : { messages: list });
  const fail = (error: unknown, own?: Follow): void => {
    set({ error });
    try { (own?.onError ?? options.onError)?.(error); } catch { /* a callback's own failure is not the run's */ }
  };
  const threadKnown = (threadId: string): Patch => {
    if (state.threadId === threadId) return {};
    try { options.onThreadId?.(threadId); } catch { /* a callback's own failure is not the run's */ }
    return { threadId };
  };
  // An assistant belongs to one entry, which a run names: look it up once (a failed lookup is tried on the next submit).
  const entryOf = (): Promise<string | undefined> => {
    if (options.entry !== undefined || preset === undefined) return Promise.resolve(options.entry);
    const lookup = entry ?? api.assistants.get(preset.id).then((assistant) => assistant.entryId,
      (error: unknown) => { entry = undefined; throw error; });
    entry = lookup;
    return lookup;
  };
  const cancelOnce = async (own: Follow): Promise<void> => {
    if (own.cancelled || own.runId === undefined) return;
    own.cancelled = true;
    await api.runs.cancel(own.runId).then(() => undefined, (error: unknown) => { fail(error, own); });
  };
  const keep = (runId: string, lastEventId: string | null, threadId: string | null): void => {
    try { storage?.setItem(keptKey(threadId), JSON.stringify({ runId, lastEventId })); } catch { /* storage may be full or refused */ }
  };
  const forget = (threadId: string | null): void => { try { storage?.removeItem(keptKey(threadId)); } catch { /* as above */ } };
  const apply = (part: RemoteStreamPart, own: Follow): void => {
    const frame: JsonObject = isRecord(part.data) ? part.data : {};
    const data: JsonObject = isRecord(frame.data) ? frame.data : {};
    const patch: Patch = part.id === undefined ? {} : { lastEventId: part.id };
    // The run's own graph only: a nested graph's values (a LangGraph subgraph's state) are not the run's state.
    const root = !Array.isArray(frame.ns) || frame.ns.length === 0;
    if (part.event === "values" && root && isRecord(data.values)) {
      patch.values = data.values;
      // The run's first state replaces the optimistic human messages (@langchain/langgraph-sdk 1.17.0 dist/ui/manager.js:448: its `values` event replaces the
      // stream values wholesale), so a server that rewrites message ids shows each one once.
      humans.length = 0;
    }
    const runId = typeof frame.runId === "string" ? frame.runId : own.runId ?? "";
    if (part.event === "messages" && typeof data.nodeId === "string") Object.assign(patch, piecesPatch(withPiece(pieces(), runId, data.nodeId, data)));
    set(patch);
    if (part.id !== undefined && own.runId !== undefined) keep(own.runId, part.id, state.threadId);
    const namespace = Array.isArray(frame.ns) ? frame.ns.map(String) : [];
    for (const [callback, mode] of CALLBACK_MODES) {
      if (part.event === mode) try { options[callback]?.(frame.data ?? null, { namespace }); } catch (error) { fail(error, own); }
    }
  };
  async function follow(own: Follow, open: () => Promise<RemoteEventStream & { readonly run?: RemoteRun }>, start: Patch,
    resumed = false): Promise<void> {
    current?.stream?.close();
    current = own;
    set({ isLoading: true, error: null, interrupt: null, ...(lg ? { interrupts: [] } : {}), ...start });
    let ended: unknown;
    let finished = false;
    try {
      const stream = await open();
      own.stream = stream;
      if (stream.run !== undefined) {
        own.runId = stream.run.id;
        const runId = own.runId;
        // A resumed run streams from its start: the server can keep the waiting run's id, so the pieces of that run
        // already shown are dropped before they arrive again, and the answered interrupt goes.
        const shown = pieces();
        const resumedPatch: Patch = !resumed ? {} : {
          interrupt: null, ...(lg ? { interrupts: [] } : {}), ...(shown.some((message) => message.runId === runId) ? piecesPatch(shown.filter((message) => message.runId !== runId)) : {})
        };
        const thread = stream.run.threadId === null ? {} : threadKnown(stream.run.threadId);
        if (current === own) set({ runId, lastEventId: null, ...thread, ...resumedPatch });
        if (current === own && options.onCreated !== undefined) {
          try { options.onCreated({ run_id: runId, ...(stream.run.threadId === null ? {} : { thread_id: stream.run.threadId }) }); } catch (error) { fail(error, own); }
        }
        if (current === own) keep(runId, null, state.threadId);
      }
      if (own.stopped || current !== own) { stream.close(); if (own.stopped) await cancelOnce(own); return; }
      for await (const part of stream) {
        if (own.stopped || current !== own) break;
        apply(part, own);
        if (part.event === "studio.end" && isRecord(part.data) && Object.hasOwn(part.data, "status")) ended = part.data.status;
      }
      if (own.stopped || current !== own || typeof ended !== "string") return;
      if (!WAITING.has(ended) && own.runId !== undefined) { forget(state.threadId); finished = true; }
      if (!WAITING.has(ended) || own.runId === undefined) return;
      const { interrupts } = await api.interrupts.list({ runId: own.runId });
      if (current === own) set({ interrupt: interrupts[0] ?? null, ...(lg ? { interrupts: interrupts.map((item) => withInterrupt(item) as RemoteInterrupt) } : {}) });
    } catch (error) {
      if (current === own && !own.stopped) fail(error, own);
    } finally {
      if (current === own) set({ isLoading: false });
      if (finished && current === own && own.runId !== undefined) {
        try { options.onFinish?.({ values: state.values }, { run_id: own.runId }); } catch (error) { fail(error, own); }
      }
    }
  }
  // A command resumes the thread instead of starting a run: no entry lookup, and only what the client checks is sent.
  // The pending interrupt stays until the resumed run opens, so a refused answer leaves the question in place. A second
  // resume of the same thread while one is in flight shares it rather than answering twice.
  let resuming: { readonly thread: string | undefined; readonly done: Promise<void> } | undefined;
  const resumeWith = (input: JsonValue | null | undefined, command: unknown, options: Record<string, unknown>): Promise<void> => {
    const { threadId, idempotencyKey, command: _command, ...fields } = options;
    const thread = (typeof threadId === "string" ? threadId : undefined) ?? state.threadId ?? undefined;
    if (resuming !== undefined && resuming.thread === thread) return resuming.done;
    const done = follow({ stopped: false, cancelled: false }, () => api.runs.stream(
      { ...(input === undefined ? {} : { input }), ...fields, command } as unknown as RemoteRunRequest,
      { streamMode: streamMode as readonly RemoteStreamMode[], ...(thread === undefined ? {} : { threadId: thread }),
        ...(idempotencyKey === undefined ? {} : { idempotencyKey: idempotencyKey as string }) }
    ), { interrupt: state.interrupt, ...(lg ? { interrupts: state.interrupts ?? [] } : {}) }, true);
    const own = { thread, done };
    resuming = own;
    void done.finally(() => { if (resuming === own) resuming = undefined; });
    return done;
  };
  const submit = (input: JsonValue | null | undefined, options: RunStreamSubmitOptions | RunStreamCommandOptions = {}): Promise<void> => {
    // The command is read once: what decides the route is what is sent.
    const command: unknown = isRecord(options) && Object.hasOwn(options, "command") ? (options as { command?: unknown }).command : undefined;
    return command !== undefined
      ? resumeWith(input, command, options as unknown as Record<string, unknown>)
      : startRun(input as JsonValue, options as RunStreamSubmitOptions);
  };
  const startRun = (input: JsonValue, submitted: RunStreamSubmitOptions = {}): Promise<void> => {
    const { threadId, idempotencyKey, streamMode: modes, streamSubgraphs, streamResumable: _resumable, optimisticValues, onError, ...fields } = submitted;
    const own: Follow = { stopped: false, cancelled: false, ...(typeof onError === "function" ? { onError } : {}) };
    const bad = REFUSED_SUBMIT.find((name) => (submitted as Record<string, unknown>)[name] !== undefined);
    if (bad !== undefined) {
      const refusal = refused(`submit does not support the ${bad} option. Nothing was sent. ` + (bad === "checkpoint"
        ? "Fork from a checkpoint with client.runs.fork(runId, { checkpointId })." : "See the LangGraph names page for what the client takes instead."));
      // A refused submit sends nothing, so a run that is streaming goes on: its snapshot keeps its state and shows no error.
      if (current !== undefined && state.isLoading) { try { (own.onError ?? options.onError)?.(refusal); } catch { /* a callback's own failure is not the run's */ } }
      else fail(refusal, own);
      return Promise.resolve();
    }
    const perSubmit = modes === undefined ? streamMode : [...(Array.isArray(modes) ? modes : [modes as LangGraphStreamMode]), ...extraModes.filter((mode) => !(Array.isArray(modes) ? modes : [modes]).includes(mode))];
    const start: Patch = {};
    if (optimisticValues !== undefined) {
      const previous = state.values ?? {};
      start.values = typeof optimisticValues === "function" ? optimisticValues(previous) : optimisticValues;
    }
    if (lg) {
      const content = isRecord(input) && Array.isArray(input[messagesKey]) ? undefined : input;
      if (content !== undefined && content !== null) humans.push(humanMessage(humans.length, content));
      else if (isRecord(input) && Array.isArray(input[messagesKey])) for (const message of input[messagesKey] as JsonValue[]) if (isRecord(message)) humans.push(message);
    }
    // The thread is read once, before any wait: a switchThread meanwhile supersedes this submit and sends nothing.
    let thread = threadId ?? state.threadId ?? undefined;
    return follow(own, async () => {
      const entryId = await entryOf();
      if (current !== own) throw new Error("superseded");
      if (thread === undefined && wantThread) {
        thread = (await api.threads.create()).id;
        if (current !== own) throw new Error("superseded");
        set(threadKnown(thread));
      }
      return api.runs.stream(
        { input, ...(entryId === undefined ? {} : { entry: entryId }), ...(preset === undefined ? {} : { preset }), ...fields },
        { streamMode: perSubmit as readonly RemoteStreamMode[], ...(streamSubgraphs === undefined ? {} : { streamSubgraphs }), ...(thread === undefined ? {} : { threadId: thread }),
          ...(idempotencyKey === undefined ? {} : { idempotencyKey }) }
      );
    }, start);
  };
  const join = (runId: string, lastEventId?: string): Promise<void> => {
    const kept = lastEventId === undefined ? pieces().filter((message) => message.runId !== runId) : pieces();
    return follow({ stopped: false, cancelled: false, runId }, () => Promise.resolve(api.runs.joinStream(runId, { streamMode: streamMode as readonly RemoteStreamMode[], ...(lastEventId === undefined ? {} : { lastEventId }) })),
      { runId, lastEventId: lastEventId ?? null, ...(kept.length === pieces().length ? {} : piecesPatch(kept)) });
  };
  let loads = 0;
  const loadThread = async (threadId: string | undefined = state.threadId ?? undefined): Promise<void> => {
    if (threadId === undefined || threadId !== state.threadId) return;
    const mine = ++loads;
    set({ ...(lg ? { isThreadLoading: true } : {}), error: null });
    try {
      const read = await api.threads.state(threadId);
      const history = options.fetchStateHistory === undefined || options.fetchStateHistory === false ? undefined
        : await api.threads.history(threadId, typeof options.fetchStateHistory === "object" && options.fetchStateHistory.limit !== undefined
          ? { limit: options.fetchStateHistory.limit } : {});
      if (mine !== loads) return;
      // A run that started meanwhile has newer values than the checkpoint read.
      const live = current !== undefined || state.runId !== null;
      set({ ...(read.state?.values == null || live ? {} : { values: read.state.values }), ...(history === undefined ? {} : { history: history.items }) });
    } catch (error) {
      if (mine === loads) fail(error);
    } finally {
      if (mine === loads) set(lg ? { isThreadLoading: false } : {});
    }
  };
  const switchThread = async (threadId: string | null): Promise<void> => {
    // The thread the store is on already: a switch would close its live stream and clear what it read.
    if (threadId === state.threadId) return;
    current?.stream?.close();
    current = undefined;
    loads += 1;
    humans.length = 0;
    const reset: RunStreamSnapshot = { ...state, messages: [], values: initialValues, isLoading: false, error: null, threadId, runId: null, lastEventId: null, interrupt: null };
    state = Object.freeze(lg ? { ...reset, interrupt: undefined as unknown as null, streamMessages: [], interrupts: [], history: [], isThreadLoading: false } : reset);
    if (threadId !== null) try { options.onThreadId?.(threadId); } catch { /* a callback's own failure is not the run's */ }
    for (const listener of [...listeners]) listener();
    if (threadId !== null && (lg || options.fetchStateHistory !== undefined)) await loadThread(threadId);
  };
  return {
    client: api,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getSnapshot: () => state,
    submit: submit as LangGraphRunStreamStore["submit"],
    resume: (value, options = {}) => submit(undefined, { ...options, command: { resume: value } }),
    stop: async () => {
      const own = current;
      if (own === undefined || own.stopped || !state.isLoading) return;
      own.stopped = true;
      own.stream?.close();
      set({ isLoading: false });
      forget(state.threadId);
      await cancelOnce(own);
      try { options.onStop?.(); } catch (error) { fail(error); }
    },
    join,
    joinStream: join,
    switchThread,
    loadThread,
    reconnect: async () => {
      let kept: unknown;
      try { kept = JSON.parse(storage?.getItem(keptKey(state.threadId)) ?? "null"); } catch { kept = null; }
      if (!isRecord(kept) || typeof kept.runId !== "string") return;
      const thread = state.threadId;
      await join(kept.runId, typeof kept.lastEventId === "string" ? kept.lastEventId : undefined);
      // A run that is finished or purged errors on join: forget it now, so the next mount does not join it and error again.
      if (state.error !== null && state.threadId === thread) forget(thread);
    },
    close: () => { current?.stream?.close(); current = undefined; set({ isLoading: false }); }
  };
}

/** `messages` with one more piece of a model answer (studio-protocol `StudioMessageData`): appended, or a retraction. */
function withPiece(messages: readonly RunStreamMessage[], runId: string, nodeId: string, data: JsonObject): readonly RunStreamMessage[] {
  const callId = typeof data.callId === "string" ? data.callId : null;
  const turn = typeof data.turn === "number" ? data.turn : null;
  const id = `${runId}:${nodeId}:${callId ?? ""}:${turn ?? ""}`;
  const at = messages.findIndex((message) => message.id === id);
  const before = at < 0 ? undefined : messages[at];
  const text = data.retracted === true ? "" : (before?.text ?? "") + (typeof data.text === "string" ? data.text : "");
  const next = { id, runId, nodeId, model: typeof data.model === "string" ? data.model : before?.model ?? null, turn, callId, text };
  return at < 0 ? [...messages, next] : messages.map((message, index) => (index === at ? next : message));
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
