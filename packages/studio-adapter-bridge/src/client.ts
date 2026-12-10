// Talking to one agent process over omega-bridge/1: one concern. Every request goes to 127.0.0.1 on the port the
// process was started with, carries its bearer token and nothing else, and follows no redirect. A run is read as a
// text/event-stream: each event's name is the frame kind and its data one JSON value. Closing the stream cancels the
// run too (the protocol says so); the explicit cancel route is also called, best effort.

import type { JsonValue } from "@omega/core";
import type { BridgeSubgraphCheckpointsResult } from "./subgraph-checkpoints.js";
import {
  BRIDGE_DESCRIBE_ROUTE, BRIDGE_HEALTH_ROUTE, BRIDGE_RUNS_ROUTE, BridgeProtocolError, boundedLine, bridgeCancelRoute, bridgeThreadCancelRoute, bridgeThreadRoute,
  bridgeHistoryRoute, bridgeSubgraphsRoute, BRIDGE_SUBGRAPH_DEPTH_MAX, parseSubgraphState, bridgeReplayRoute, bridgeSeedRoute, BRIDGE_SEED_BODY_MAX, BRIDGE_SEED_SUPERSTEPS_MAX, BRIDGE_SEED_UPDATES_MAX, isCheckpointNamespace, isReplayNamespace, parseChildren, parseDescription, parseFrame, isBridgeThreadId, parseHistory, parseThreadStates, isBridgeCheckpointId,
  BRIDGE_STORE_SEARCH_ROUTE, isStoreSearchRequest, parseStoreSearch, type BridgeStoreSearchRequest, type BridgeStoreSearchResult,
  BRIDGE_STORE_NAMESPACES_ROUTE, BRIDGE_STORE_ITEM_ROUTE, isStoreNamespacesRequest, isStoreItemRequest, parseStoreNamespaces, parseStoreItem,
  type BridgeStoreNamespacesRequest, type BridgeStoreNamespacesResult, type BridgeStoreItemRequest, type BridgeStoreItemResult,
  BRIDGE_STORE_OP_ROUTE, isStoreOpRequest, parseStoreOp, type BridgeStoreOpRequest, type BridgeStoreOpResult,
  type BridgeDescription, type BridgeForgetRequest, type BridgeChildrenResult, type BridgeFrame, type BridgeHistoryResult, type BridgePendingInterruptsResult, BRIDGE_PENDING_INTERRUPTS_ROUTE, parsePendingInterrupts, type BridgeSubgraphStateResult, type BridgeReplayRequest, type BridgeRunRequest, type BridgeThreadStatesOptions, type BridgeThreadStatesResult,
  type BridgeStateEditContinueRequest, type BridgeSeedResult, type BridgeSeedSuperstep
} from "./protocol.js";

/** Where the process listens and what it must be shown. Both are minted at each start. */
export interface BridgeConnection {
  readonly port: number;
  readonly token: string;
}

/** The longest run of event-stream text without a line end that is accepted. */
const MAX_PENDING_TEXT = 8 * 1024 * 1024;
/** Store read replies (search, namespaces, item; refusals included) are bounded before decoding/parsing. */
const MAX_STORE_SEARCH_BYTES = 1024 * 1024;
const QUICK_MS = 3_000;
/** The process waits up to 30 s for a cancelled run to settle; a little longer here, so its answer is heard. */
const ROLLBACK_WAIT_MS = 35_000;
/** What a thread rollback request settled: `unknown` is never a refusal, as the process may still restore the thread. */
export type BridgeRollbackOutcome = "accepted" | "refused" | "unknown";
/** With no caller signal, a run or replay stream that sends no bytes (comments included) for this long is aborted. */
export const BRIDGE_STREAM_IDLE_MS = 600_000;
type IdleGuard = { readonly signal: AbortSignal; readonly touch: () => void; readonly pause: () => void; readonly expired: () => boolean };

export type BridgeFetch = (input: string, init: RequestInit) => Promise<Response>;
export type BridgeThreadCopyResult = { readonly status: "copied"; readonly threadId: string }
  | { readonly status: "busy" | "unsupported" | "target_exists" | "source_empty" | "not_dispatched" | "ambiguous"
    /** Fork only: the checkpoint is unknown, foreign or a subgraph's; the thread holds subgraphs or pause markers; the id was malformed. */
    | "checkpoint_not_found" | "subgraph_unsupported" | "markers_unsupported" | "invalid" };
export interface BridgeThreadCopyApp {
  /** False means not dispatched/busy; ambiguity requires a durable deletion fence and retry. */
  readonly forgetBridgeThread?: (threadId: string) => Promise<boolean | "ambiguous">;
  readonly copyBridgeThread?: (sourceThreadId: string, targetThreadId: string) => Promise<BridgeThreadCopyResult>;
  /** A new thread holding only the root checkpoint and its ancestry (threadFork); never a whole copy. */
  readonly forkBridgeThread?: (sourceThreadId: string, targetThreadId: string, checkpointId: string) => Promise<BridgeThreadCopyResult>;
}
/** Native seeding of an EMPTY thread (no run), through the same in-process/worker app seam. */
export interface BridgeThreadSeedApp {
  readonly seedBridgeThread?: (threadId: string, supersteps: readonly BridgeSeedSuperstep[]) => Promise<BridgeSeedResult>;
}
/** The entry's own Store for HTTP store routes, available through the same in-process/worker app seam. */
export interface BridgeStoreApp {
  readonly bridgeStore?: (request: BridgeStoreOpRequest) => Promise<BridgeStoreOpResult>;
}
/** Read-only native root history, available through the same in-process/worker app seam. */
export interface BridgeThreadHistoryApp {
  /** `checkpointNs`: a subgraph namespace (`node:task`, nested with `|`) read from the native graph instead of the root. */
  readonly readBridgeHistory?: (threadId: string, limit: number, checkpointNs?: string) => Promise<BridgeHistoryResult>;
  /** A ROOT checkpoint's declared-subgraph checkpoints (native root id in); only entries describing subgraphReplay. */
  readonly readBridgeSubgraphCheckpoints?: (threadId: string, rootCheckpointId: string) => Promise<BridgeSubgraphCheckpointsResult>;
  /** Native LangGraph ThreadState rows of the root namespace (the same /history route, snapshot: true). */
  readonly readBridgeThreadStates?: (threadId: string, limit: number, options?: BridgeThreadStatesOptions) => Promise<BridgeThreadStatesResult>;
}

/** Read-only native child states of one root checkpoint, available through the same in-process/worker app seam. */
export interface BridgeThreadSubgraphsApp {
  readonly readBridgeSubgraphs?: (threadId: string, checkpointId: string, depth: number) => Promise<BridgeSubgraphStateResult>;
}

/** Read-only ids of the interrupts pending at a thread's native HEAD, through the same in-process/worker app seam. */
export interface BridgePendingInterruptsApp {
  readonly readBridgePendingInterrupts?: (threadId: string) => Promise<BridgePendingInterruptsResult>;
}

export class BridgeClient {
  private readonly connection: BridgeConnection;
  private readonly send: BridgeFetch;
  private readonly streamIdleMs: number;

  constructor(connection: BridgeConnection, send: BridgeFetch = (input, init) => fetch(input, init), options: { readonly streamIdleMs?: number } = {}) {
    this.connection = connection;
    this.send = send;
    this.streamIdleMs = options.streamIdleMs ?? BRIDGE_STREAM_IDLE_MS;
  }

  /** The caller's signal; with none, one that aborts once the stream has sent nothing for streamIdleMs (paused while a frame is out). */
  private idle(signal: AbortSignal | undefined): IdleGuard {
    if (signal !== undefined) return { signal, touch: () => undefined, pause: () => undefined, expired: () => false };
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const pause = (): void => { clearTimeout(timer); };
    const touch = (): void => {
      pause();
      timer = setTimeout(() => controller.abort(new BridgeProtocolError(`the bridge stream sent nothing for ${String(this.streamIdleMs / 1000)} s; ` +
        "pass an AbortSignal to run() or replay() to control how long to wait")), this.streamIdleMs);
    };
    touch();
    return { signal: controller.signal, touch, pause, expired: () => controller.signal.aborted };
  }

  private url(route: string): string {
    return `http://127.0.0.1:${String(this.connection.port)}${route}`;
  }

  private request(route: string, init: { readonly method: string; readonly body?: string; readonly accept: string; readonly signal?: AbortSignal }): Promise<Response> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.connection.token}`, accept: init.accept };
    if (init.body !== undefined) headers["content-type"] = "application/json";
    return this.send(this.url(route), {
      method: init.method, headers, redirect: "error",
      ...(init.body === undefined ? {} : { body: init.body }),
      ...(init.signal === undefined ? {} : { signal: init.signal })
    });
  }

  /** GET /omega-bridge/v1/health: true once it answers 200. */
  async healthy(): Promise<boolean> {
    try {
      const response = await this.request(BRIDGE_HEALTH_ROUTE, { method: "GET", accept: "application/json", signal: AbortSignal.timeout(QUICK_MS) });
      await response.body?.cancel().catch(() => undefined);
      return response.status === 200;
    } catch { return false; }
  }

  /** GET /omega-bridge/v1/describe, validated. */
  async describe(timeoutMs: number = 30_000): Promise<BridgeDescription> {
    const response = await this.request(BRIDGE_DESCRIBE_ROUTE, { method: "GET", accept: "application/json", signal: AbortSignal.timeout(timeoutMs) });
    const text = await response.text();
    if (response.status !== 200) throw new BridgeProtocolError(`describe answered ${String(response.status)}: ${boundedLine(text, [], 120)}`);
    let value: unknown;
    try { value = JSON.parse(text) as unknown; } catch { throw new BridgeProtocolError("describe did not answer with JSON"); }
    return parseDescription(value);
  }

  /**
   * POST /omega-bridge/v1/runs, then each known frame of its event stream as it arrives. Aborting `signal` closes the
   * stream; the caller decides what the run became.
   */
  async *run(request: BridgeRunRequest, signal: AbortSignal | undefined): AsyncGenerator<BridgeFrame> {
    const guard = this.idle(signal);
    // An expired idle guard wins over whatever its abort made fail (a stalled refusal body included).
    try { yield* this.runStream(request, guard); } catch (error) { throw guard.expired() ? guard.signal.reason : error; } finally { guard.pause(); }
  }

  private async *runStream(request: BridgeRunRequest, guard: IdleGuard): AsyncGenerator<BridgeFrame> {
    const response = await this.request(BRIDGE_RUNS_ROUTE, {
      method: "POST", body: JSON.stringify(request), accept: "text/event-stream", signal: guard.signal
    });
    if (response.status !== 200 || response.body === null) {
      const text = await response.text().catch(() => "");
      // Preserve structured no-execution admission refusals, including existing-run resumes, without matching diagnostic text.
      if (response.status === 409) {
        let body: unknown;
        try { body = JSON.parse(text) as unknown; } catch { /* Not a structured refusal. */ }
        if (body !== null && typeof body === "object" && Object.hasOwn(body, "error")
            && (body as Record<string, unknown>).error === "thread_busy") {
          yield { kind: "error", code: "thread_busy", message: "The bridge thread is busy" };
          return;
        }
      }
      // A kept stateless pause answered after its 7 days: the child deleted it (410). A visible status, with fixed text.
      if (response.status === 410) {
        let body: unknown;
        try { body = JSON.parse(text) as unknown; } catch { /* Not a structured refusal. */ }
        if (body !== null && typeof body === "object" && Object.hasOwn(body, "error") && (body as Record<string, unknown>).error === "pause_expired") {
          yield { kind: "error", code: "pause_expired", message: "This kept pause expired and was deleted." };
          return;
        }
      }
      throw new BridgeProtocolError(`the run was refused with ${String(response.status)}: ${boundedLine(text, [], 120)}`);
    }
    // A kept stateless run names its thread on the response head, before any event: it is the run's first frame.
    const keptThread = response.headers.get("Omega-Bridge-Thread-Id");
    if (keptThread !== null) {
      if (!isBridgeThreadId(keptThread)) throw new BridgeProtocolError("the run's thread id header is not a plain token");
      guard.pause();
      yield { kind: "thread", threadId: keptThread };
      guard.touch();
    }
    for await (const item of eventStream(response.body, guard.touch)) {
      let data: unknown;
      try { data = JSON.parse(item.data) as unknown; } catch { throw new BridgeProtocolError(`a ${boundedLine(item.event, [], 40)} frame is not JSON`); }
      const frame = parseFrame(item.event, data);
      if (frame === undefined) continue;
      guard.pause();
      yield frame;
      guard.touch();
    }
  }

  /** Read-only bridge-owned entry Store; old children and caller-owned stores report unsupported. */
  async searchStore(request: BridgeStoreSearchRequest, timeoutMs: number = 30_000): Promise<BridgeStoreSearchResult> {
    const reply = await this.storeRead(BRIDGE_STORE_SEARCH_ROUTE, request, isStoreSearchRequest, "store_search_unsupported", timeoutMs);
    // Only an item read can answer not-found.
    return reply.status === "reply" ? parseStoreSearch(reply.value, request) : reply as BridgeStoreSearchResult;
  }

  /** Read-only namespace listing of the bridge-owned entry Store, under the same bounds as {@link searchStore}. */
  async listStoreNamespaces(request: BridgeStoreNamespacesRequest, timeoutMs: number = 30_000): Promise<BridgeStoreNamespacesResult> {
    const reply = await this.storeRead(BRIDGE_STORE_NAMESPACES_ROUTE, request, isStoreNamespacesRequest, "store_read_unsupported", timeoutMs);
    return reply.status === "reply" ? parseStoreNamespaces(reply.value, reply.sent as BridgeStoreNamespacesRequest) : reply as BridgeStoreNamespacesResult;
  }

  /** Read-only get of one item of the bridge-owned entry Store; `not-found` when the namespace holds no such key. */
  async getStoreItem(request: BridgeStoreItemRequest, timeoutMs: number = 30_000): Promise<BridgeStoreItemResult> {
    const reply = await this.storeRead(BRIDGE_STORE_ITEM_ROUTE, request, isStoreItemRequest, "store_read_unsupported", timeoutMs, true);
    return reply.status === "reply" ? parseStoreItem(reply.value, reply.sent as BridgeStoreItemRequest) : reply as BridgeStoreItemResult;
  }

  /**
   * One HTTP-store operation (put, get, delete, search, namespaces) on the entry's own Store, the one its runs use.
   * Old children, caller-owned stores and non-LangGraph entries report `unsupported`.
   */
  async storeOp(request: BridgeStoreOpRequest & { readonly entryId: string }, timeoutMs: number = 30_000): Promise<BridgeStoreOpResult> {
    const reply = await this.storeRead(BRIDGE_STORE_OP_ROUTE, request, isStoreOpRequest, "store_op_unsupported", timeoutMs, true, true);
    if (reply.status === "reply") return parseStoreOp(reply.value, reply.sent as BridgeStoreOpRequest & { readonly entryId: string });
    return reply;
  }

  private async storeRead(
    route: string, request: unknown, validate: (value: unknown) => boolean, unsupported: string, timeoutMs: number, item = false, codes = false
  ): Promise<{ readonly status: "reply"; readonly value: unknown; readonly sent: unknown } | { readonly status: "not-found" | "unsupported" | "too-large" | "invalid" | "failed" | "timeout" } | { readonly status: "refused"; readonly code: string }> {
    if (!validate(request)) return { status: "invalid" };
    // Serialize once, then validate that data-only snapshot and send exactly those bytes: a caller's getter
    // may answer the validation read and the stringify read differently (lens #2761 P2).
    // The reply is checked against that same data-only snapshot, never the caller's object again.
    let wire: string, sent: unknown;
    try {
      wire = JSON.stringify(request);
      sent = JSON.parse(wire) as unknown;
      if (!validate(sent)) return { status: "invalid" };
    } catch { return { status: "invalid" }; }
    try {
      const response = await this.request(route, {
        method: "POST", body: wire, accept: "application/json", signal: AbortSignal.timeout(timeoutMs)
      });
      let text = "";
      if (response.body !== null) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let bytes = 0;
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) { text += decoder.decode(); break; }
            bytes += chunk.value.byteLength;
            if (bytes > MAX_STORE_SEARCH_BYTES) return { status: "too-large" };
            text += decoder.decode(chunk.value, { stream: true });
          }
        } finally {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
      }
      let value: unknown;
      try { value = JSON.parse(text) as unknown; } catch { value = undefined; }
      const error = value !== null && typeof value === "object" && Object.hasOwn(value, "error") ? (value as Record<string, unknown>).error : undefined;
      if (response.status === 200) return { status: "reply", value, sent };
      // Store operations name a payload-free refusal code (for example store_value_unsupported).
      if (codes && response.status === 400 && typeof error === "string" && /^store_[a-z_]{1,64}$/.test(error) && error !== "store_op_invalid_request") {
        return { status: "refused", code: error };
      }
      if (codes && response.status === 504) return { status: "timeout" };
      if (response.status === 400) return { status: "invalid" };
      if (response.status === 413) return { status: "too-large" };
      if (item && response.status === 404 && error === "store_item_not_found") return { status: "not-found" };
      if (response.status === 404 || response.status === 405) return { status: "unsupported" };
      if (response.status === 409 && error === unsupported) return { status: "unsupported" };
    } catch { /* Keep child/transport diagnostics private. */ }
    return { status: "failed" };
  }

  /** Read history only when the described entry has checkpointReplay === "idle-root-sdk-v1" or stateEdit === "native-update-only-v1"; replay only with checkpointReplay. */
  /** Root ThreadState rows on the history route; the default history request and its five-key rows stay unchanged. */
  async threadStates(entryId: string, threadId: string, limit: number, options: BridgeThreadStatesOptions = {}, timeoutMs: number = 30_000): Promise<BridgeThreadStatesResult> {
    const { checkpointId, before } = options;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 || (checkpointId !== undefined && !isBridgeCheckpointId(checkpointId))
      || (before !== undefined && !isBridgeCheckpointId(before)) || (checkpointId !== undefined && before !== undefined)) return { status: "invalid" };
    try {
      const response = await this.request(bridgeHistoryRoute(threadId), {
        method: "POST", body: JSON.stringify({ entryId, limit, snapshot: true, ...(checkpointId === undefined ? {} : { checkpoint_id: checkpointId }),
          ...(before === undefined ? {} : { before }) }),
        accept: "application/json", signal: AbortSignal.timeout(timeoutMs)
      });
      const value: unknown = await response.json().catch(() => undefined);
      if (response.status === 200) return parseThreadStates(value, entryId, threadId, limit);
      if (response.status === 400) return { status: "invalid" };
      if (response.status === 413) return { status: "too-large" };
      if (response.status === 409 && value !== null && typeof value === "object" && Object.hasOwn(value, "error")) {
        const error = (value as Record<string, unknown>).error;
        if (error === "thread_busy") return { status: "busy" };
        if (error === "checkpoint_history_unsupported") return { status: "unsupported" };
      }
    } catch { /* Transport and parsing diagnostics must not expose child response contents. */ }
    return { status: "failed" };
  }

  async history(entryId: string, threadId: string, limit: number, timeoutMs: number = 30_000, checkpoint_ns?: string, anchors: boolean = false): Promise<BridgeHistoryResult> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100
      || (checkpoint_ns !== undefined && !isCheckpointNamespace(checkpoint_ns))
      // Anchors name the root checkpoint a SUBGRAPH ran from: only a declared child namespace has one.
      || (anchors && (checkpoint_ns === undefined || checkpoint_ns === ""))) return { status: "invalid" };
    try {
      const response = await this.request(bridgeHistoryRoute(threadId), {
        method: "POST", body: JSON.stringify({ entryId, limit, ...(checkpoint_ns === undefined ? {} : { checkpoint_ns }), ...(anchors ? { anchors: true } : {}) }),
        accept: "application/json", signal: AbortSignal.timeout(timeoutMs)
      });
      const value: unknown = await response.json().catch(() => undefined);
      if (response.status === 200) return parseHistory(value, entryId, threadId, limit, checkpoint_ns, anchors);
      if (response.status === 400) return { status: "invalid" };
      if (response.status === 413) return { status: "too-large" };
      if (response.status === 409 && value !== null && typeof value === "object" && Object.hasOwn(value, "error")) {
        const error = (value as Record<string, unknown>).error;
        if (error === "thread_busy") return { status: "busy" };
        if (error === "checkpoint_history_unsupported") return { status: "unsupported" };
      }
    } catch { /* Transport and parsing diagnostics must not expose child response contents. */ }
    return { status: "failed" };
  }

  /** Read the interrupt ids pending at the thread's native HEAD; only when the described entry has pendingInterrupts === "head-v1". */
  async pendingInterrupts(entryId: string, threadId: string, timeoutMs: number = 30_000): Promise<BridgePendingInterruptsResult> {
    if (typeof threadId !== "string" || threadId.trim() === "") return { status: "invalid" };
    try {
      const response = await this.request(BRIDGE_PENDING_INTERRUPTS_ROUTE, {
        method: "POST", body: JSON.stringify({ entryId, thread_id: threadId }), accept: "application/json", signal: AbortSignal.timeout(timeoutMs)
      });
      const value: unknown = await response.json().catch(() => undefined);
      if (response.status === 200) return parsePendingInterrupts(value);
      if (response.status === 400) return { status: "invalid" };
      if (response.status === 404) return { status: "unsupported" };
      if (response.status === 409 && value !== null && typeof value === "object" && Object.hasOwn(value, "error")) {
        const error = (value as Record<string, unknown>).error;
        if (error === "thread_busy") return { status: "busy" };
        if (error === "pending_interrupts_unsupported") return { status: "unsupported" };
      }
    } catch { /* Transport and parsing diagnostics must not expose child response contents. */ }
    return { status: "failed" };
  }

  /**
   * The declared child states under one ROOT checkpoint (native get_state(subgraphs=True)), nested to `depth` levels.
   * Same entry gate as history; a child created at run time is not reported.
   */
  async subgraphState(entryId: string, threadId: string, checkpointId: string, depth: number, timeoutMs: number = 30_000): Promise<BridgeSubgraphStateResult> {
    if (!Number.isInteger(depth) || depth < 1 || depth > BRIDGE_SUBGRAPH_DEPTH_MAX || checkpointId.trim() === "") return { status: "invalid" };
    try {
      const response = await this.request(bridgeSubgraphsRoute(threadId), {
        method: "POST", body: JSON.stringify({ entryId, checkpointId, depth }), accept: "application/json", signal: AbortSignal.timeout(timeoutMs)
      });
      const value: unknown = await response.json().catch(() => undefined);
      if (response.status === 200) return parseSubgraphState(value, entryId, threadId, checkpointId, depth);
      if (response.status === 400) return { status: "invalid" };
      if (response.status === 413) return { status: "too-large" };
      if (response.status === 409 && value !== null && typeof value === "object" && Object.hasOwn(value, "error")) {
        const error = (value as Record<string, unknown>).error;
        if (error === "thread_busy") return { status: "busy" };
        if (error === "subgraph_state_unsupported") return { status: "unsupported" };
      }
    } catch { /* Transport and parsing diagnostics must not expose child response contents. */ }
    return { status: "failed" };
  }

  /** The declared child namespaces a ROOT checkpoint's tasks carry (history route `childrenOf`); never any values. */
  async historyChildren(entryId: string, threadId: string, rootCheckpointId: string, timeoutMs: number = 30_000): Promise<BridgeChildrenResult> {
    if (typeof rootCheckpointId !== "string" || rootCheckpointId.trim() === "") return { status: "invalid" };
    try {
      const response = await this.request(bridgeHistoryRoute(threadId), {
        method: "POST", body: JSON.stringify({ entryId, limit: 1, childrenOf: rootCheckpointId }),
        accept: "application/json", signal: AbortSignal.timeout(timeoutMs)
      });
      const value: unknown = await response.json().catch(() => undefined);
      if (response.status === 200) return parseChildren(value, entryId, threadId);
      if (response.status === 400) return { status: "invalid" };
      if (response.status === 413) return { status: "too-large" };
      if (response.status === 409 && value !== null && typeof value === "object" && Object.hasOwn(value, "error")) {
        const error = (value as Record<string, unknown>).error;
        if (error === "thread_busy") return { status: "busy" };
        if (error === "checkpoint_history_unsupported") return { status: "unsupported" };
      }
    } catch { /* Transport and parsing diagnostics must not expose child response contents. */ }
    return { status: "failed" };
  }

  /**
   * Replay requires described checkpointReplay === "idle-root-sdk-v1", never stateEdit alone (caller check, not an HTTP guard).
   * A 409 outcome is the generator's return value: inspect next(), not just for-await.
   * onAccepted runs after HTTP 200 headers, before consuming any execution frame; refusals never call it.
   * Like run(), abort closes the stream; cancel(runId) is the explicit best-effort cancellation request.
   */
  async *replay(threadId: string, request: BridgeReplayRequest, signal: AbortSignal | undefined,
    onAccepted?: () => void | Promise<void>): AsyncGenerator<BridgeFrame, { readonly status: "busy" | "unsupported" } | void> {
    const guard = this.idle(signal);
    try { return yield* this.replayStream(threadId, request, guard, onAccepted); } catch (error) { throw guard.expired() ? guard.signal.reason : error; } finally { guard.pause(); }
  }

  private async *replayStream(threadId: string, request: BridgeReplayRequest, guard: IdleGuard,
    onAccepted?: () => void | Promise<void>): AsyncGenerator<BridgeFrame, { readonly status: "busy" | "unsupported" } | void> {
    const { entryId, runId, checkpointId, traceparent, contentLane, configurable, context, checkpointIdentity, pauseMarker, recursionLimit,
      durability, streamModes, interruptBefore, interruptAfter, nativeStreams, serverAuthUser, taskStatus, checkpoint_ns } = request;
    if (checkpoint_ns !== undefined && !isReplayNamespace(checkpoint_ns)) return { status: "unsupported" };
    return yield* this.checkpointStream(bridgeReplayRoute(threadId), { entryId, runId, checkpointId, traceparent, contentLane,
      ...(checkpoint_ns === undefined ? {} : { checkpoint_ns }),
      ...(configurable === undefined ? {} : { configurable }), ...(context === undefined ? {} : { context }),
      ...(recursionLimit === undefined ? {} : { recursionLimit }),
      ...(durability === undefined ? {} : { durability }), ...(streamModes === undefined ? {} : { streamModes }),
      ...(interruptBefore === undefined ? {} : { interruptBefore }), ...(interruptAfter === undefined ? {} : { interruptAfter }),
      ...(nativeStreams === undefined ? {} : { nativeStreams }),
      ...(checkpointIdentity === undefined ? {} : { checkpointIdentity }), ...(pauseMarker === undefined ? {} : { pauseMarker }), ...(serverAuthUser === undefined ? {} : { serverAuthUser }), ...(taskStatus === undefined ? {} : { taskStatus }) }, guard, "checkpoint replay", "checkpoint_replay_unsupported", onAccepted);
  }

  /** Requires described stateEditContinue === "idle-root-sdk-v1". Never retries or
   * falls back to a plain run: an interrupted transport may already have committed
   * the edit. Busy/unsupported are generator return values, just as for replay().
   */
  async *updateAndContinue(threadId: string, request: BridgeStateEditContinueRequest, signal: AbortSignal | undefined): AsyncGenerator<BridgeFrame, { readonly status: "busy" | "unsupported" } | void> {
    const { entryId, runId, checkpointId, values, asNode, traceparent, contentLane, configurable, context, pauseMarker, recursionLimit, serverAuthUser, taskStatus } = request;
    const body = { entryId, runId, threadId, input: {}, previous: null, history: [],
      resume: { __omega_command__: { update: values, checkpoint_id: checkpointId, continue: true,
        ...(asNode === undefined ? {} : { as_node: asNode }) } }, checkpointIdentity: true, traceparent, contentLane,
      ...(configurable === undefined ? {} : { configurable }), ...(context === undefined ? {} : { context }),
      ...(recursionLimit === undefined ? {} : { recursionLimit }),
      ...(pauseMarker === undefined ? {} : { pauseMarker }), ...(serverAuthUser === undefined ? {} : { serverAuthUser }), ...(taskStatus === undefined ? {} : { taskStatus }) };
    const guard = this.idle(signal);
    try {
      return yield* this.checkpointStream(BRIDGE_RUNS_ROUTE, body, guard, "state edit continuation", "state_edit_continue_unsupported");
    } catch (error) { throw guard.expired() ? guard.signal.reason : error; } finally { guard.pause(); }
  }

  /** onAccepted runs after HTTP 200 headers, before consuming any execution frame; refusals never call it. */
  private async *checkpointStream(route: string, body: unknown, guard: IdleGuard, label: string, unsupported: string,
    onAccepted?: () => void | Promise<void>): AsyncGenerator<BridgeFrame, { readonly status: "busy" | "unsupported" } | void> {
    const response = await this.request(route, {
      method: "POST", body: JSON.stringify(body), accept: "text/event-stream", signal: guard.signal
    });
    if (response.status === 409) {
      const value: unknown = await response.json().catch(() => undefined);
      const error = value !== null && typeof value === "object" && Object.hasOwn(value, "error") ? (value as Record<string, unknown>).error : undefined;
      if (error === "thread_busy") return { status: "busy" };
      if (error === unsupported) return { status: "unsupported" };
    }
    if (response.status !== 200 || response.body === null) {
      await response.body?.cancel().catch(() => undefined);
      throw new BridgeProtocolError(`${label} was refused with ${String(response.status)}`);
    }
    try {
      // Headers are admission, not an execution frame. Studio can publish a cancellable run id before a slow node yields.
      guard.pause();
      await onAccepted?.();
      guard.touch();
      for await (const item of eventStream(response.body, guard.touch)) {
        let data: unknown;
        try { data = JSON.parse(item.data) as unknown; } catch { throw new BridgeProtocolError(`a ${boundedLine(item.event, [], 40)} frame is not JSON`); }
        const frame = parseFrame(item.event, data);
        if (frame === undefined) continue;
        guard.pause();
        yield frame;
        guard.touch();
        if (frame.kind === "final" || frame.kind === "error" || frame.kind === "cancelled" || frame.kind === "interrupt") return;
      }
    } finally {
      await response.body.cancel().catch(() => undefined);
    }
  }

  /** POST /omega-bridge/v1/runs/{id}/cancel, best effort: a process that already ended the run may refuse it. */
  async cancel(runId: string): Promise<void> {
    try {
      const response = await this.request(bridgeCancelRoute(runId), { method: "POST", body: "{}", accept: "application/json", signal: AbortSignal.timeout(QUICK_MS) });
      await response.body?.cancel().catch(() => undefined);
    } catch { /* the stream is closed either way, which also cancels the run */ }
  }

  /**
   * POST threads/{threadId}/runs/{runId}/cancel?action=rollback&wait=true: the process cancels the run, restores the
   * thread's checkpoints to before it, and answers 202 once the run has settled (`accepted`). A definite refusal comes
   * before the process changed anything (`refused`: 400, 404, or 409 run_finishing / rollback_unsupported). Anything
   * else is `unknown`: 409 thread_busy (the process set the rollback flag, but the run did not settle in its own 30 s
   * wait, so it restores the thread once the run stops), another status, a timeout or a network error after the
   * request may have landed.
   */
  async rollbackOnThread(threadId: string, runId: string): Promise<BridgeRollbackOutcome> {
    try {
      const response = await this.request(bridgeThreadCancelRoute(threadId, runId, "rollback", true), {
        method: "POST", body: "{}", accept: "application/json", signal: AbortSignal.timeout(ROLLBACK_WAIT_MS)
      });
      if (response.status === 202 || response.status === 400 || response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        return response.status === 202 ? "accepted" : "refused";
      }
      const body: unknown = response.status === 409 ? await response.json().catch(() => undefined) : await response.body?.cancel().catch(() => undefined);
      const error = body !== null && typeof body === "object" && !Array.isArray(body) && Object.hasOwn(body, "error") ? (body as { error: unknown }).error : undefined;
      return error === "run_finishing" || error === "rollback_unsupported" ? "refused" : "unknown";
    } catch { return "unknown"; }
  }

  /** Seed an EMPTY thread natively (LangGraph threads.create supersteps). Sent once, never retried. Only an exact
   * acknowledgement is "seeded"; a 5xx, a malformed reply or a lost one is "ambiguous" (delete the bridge thread). */
  async seed(entryId: string, threadId: string, supersteps: readonly BridgeSeedSuperstep[], timeoutMs: number = 30_000): Promise<BridgeSeedResult> {
    if (!Array.isArray(supersteps) || supersteps.length < 1 || supersteps.length > BRIDGE_SEED_SUPERSTEPS_MAX
      || supersteps.some(step => !Array.isArray(step.updates) || step.updates.length < 1 || step.updates.length > BRIDGE_SEED_UPDATES_MAX)) {
      return { status: "invalid" };
    }
    const body = JSON.stringify({ entryId, supersteps });
    if (Buffer.byteLength(body) > BRIDGE_SEED_BODY_MAX) return { status: "too_large" };
    try {
      const response = await this.request(bridgeSeedRoute(threadId), {
        method: "POST", body, accept: "application/json", signal: AbortSignal.timeout(timeoutMs)
      });
      const value: unknown = await response.json().catch(() => undefined);
      if (value === null || typeof value !== "object" || Array.isArray(value)) return { status: "ambiguous" };
      const reply = value as Record<string, unknown>;
      const own = (name: string): unknown => (Object.hasOwn(reply, name) ? reply[name] : undefined);
      if (response.status === 200) {
        const next = own("next");
        const keys = Object.keys(reply).sort().join(",");
        if (keys === "checkpointId,entryId,next,status,threadId,values" && own("status") === "seeded" && own("entryId") === entryId
          && own("threadId") === threadId && typeof own("checkpointId") === "string" && own("checkpointId") !== ""
          && Array.isArray(next) && next.every(item => typeof item === "string")) {
          return { status: "seeded", checkpointId: own("checkpointId") as string, next: [...next] as string[], values: own("values") as JsonValue };
        }
        return { status: "ambiguous" };
      }
      const error = own("error");
      if (response.status === 413 && error === "thread_seed_too_large") return { status: "too_large" };
      if (response.status === 400 && error === "invalid_thread_seed_request") return { status: "invalid" };
      if (response.status === 422 && error === "invalid_thread_seed") return { status: "invalid" };
      if (response.status === 409 && error === "thread_busy") return { status: "busy" };
      if (response.status === 409 && error === "thread_not_empty") return { status: "not_empty" };
      if (response.status === 409 && error === "thread_seed_unsupported") return { status: "unsupported" };
    } catch { /* A timeout or disconnect is not evidence that the child did not write. */ }
    return { status: "ambiguous" };
  }

  /** Unknown settlement (including an invalid acknowledgement) requires durable target cleanup. */
  async copy(entryId: string, sourceThreadId: string, targetThreadId: string, checkpointId?: string): Promise<BridgeThreadCopyResult> {
    try {
      const response = await this.request(`${bridgeThreadRoute(sourceThreadId)}/copy`, {
        method: "POST", body: JSON.stringify({ entryId, targetThreadId, ...(checkpointId === undefined ? {} : { checkpointId }) }), accept: "application/json", signal: AbortSignal.timeout(30_000)
      });
      const value: unknown = await response.json();
      if (value !== null && typeof value === "object" && !Array.isArray(value)) {
        const ack = value as Record<string, unknown>;
        const own = (name: string): unknown => (Object.hasOwn(ack, name) ? ack[name] : undefined);
        if (response.status === 200 && own("status") === "copied" && own("threadId") === targetThreadId) return { status: "copied", threadId: targetThreadId };
        if (checkpointId !== undefined && response.status === 400) return { status: "invalid" };
        if (response.status === 409) {
          const error = own("error");
          if (checkpointId !== undefined) {
            if (error === "checkpoint_not_found") return { status: "checkpoint_not_found" };
            if (error === "thread_fork_subgraph_unsupported") return { status: "subgraph_unsupported" };
            if (error === "thread_fork_markers_unsupported") return { status: "markers_unsupported" };
          }
          if (error === "thread_busy") return { status: "busy" };
          if (error === "thread_copy_unsupported") return { status: "unsupported" };
          if (error === "thread_copy_target_exists") return { status: "target_exists" };
          // A definite answer: the source thread never ran in this process, so there was nothing to copy and no target was made.
          if (error === "thread_copy_source_empty") return { status: "source_empty" };
        }
      }
    } catch { /* Timeout/disconnect is not evidence that the child stopped copying. */ }
    return { status: "ambiguous" };
  }

  /** DELETE one entry's thread; omit entryId only for legacy catalog-wide forget. 404/405 mean no stored state. */
  async forget(threadId: string, entryId?: string): Promise<boolean> {
    try {
      const response = await this.request(bridgeThreadRoute(threadId), {
        method: "DELETE", accept: "application/json", signal: AbortSignal.timeout(QUICK_MS),
        ...(entryId === undefined ? {} : { body: JSON.stringify({ entryId } satisfies BridgeForgetRequest) })
      });
      await response.body?.cancel().catch(() => undefined);
      return response.ok || response.status === 404 || response.status === 405;
    } catch { return false; }
  }

  /** Studio deletion's strict acknowledgement: true only for a completed 200 {status: "forgotten"}, false for 409
   * thread_busy, otherwise "ambiguous" (pending, malformed, 404/405 or a lost reply); forget() keeps legacy absence. */
  async forgetOutcome(threadId: string, entryId?: string): Promise<boolean | "ambiguous"> {
    try {
      const response = await this.request(bridgeThreadRoute(threadId), {
        method: "DELETE", ...(entryId === undefined ? {} : { body: JSON.stringify({ entryId }) }),
        accept: "application/json", signal: AbortSignal.timeout(QUICK_MS)
      });
      const body: unknown = await response.json();
      if (body !== null && typeof body === "object" && !Array.isArray(body)) {
        if (response.status === 409 && Object.hasOwn(body, "error") && (body as { error: unknown }).error === "thread_busy") return false;
        if (response.status === 200 && Object.hasOwn(body, "status") && (body as { status: unknown }).status === "forgotten") return true;
      }
      return "ambiguous";
    } catch { return "ambiguous"; }
  }
}

/** One event of a text/event-stream: its name (`message` when it names none) and its data lines joined. */
export interface BridgeStreamEvent {
  readonly event: string;
  readonly data: string;
}

/** Parses a text/event-stream (comments and `id:`/`retry:` fields are skipped); `activity` runs on every chunk of bytes. */
export async function* eventStream(body: ReadableStream<Uint8Array>, activity?: () => void): AsyncGenerator<BridgeStreamEvent> {
  const decoder = new TextDecoder();
  const reader = body.getReader();
  let pending = "";
  let event = "message";
  let data: string[] = [];
  try {
    for (;;) {
      const chunk = await reader.read();
      if (!chunk.done) activity?.();
      pending += chunk.done ? decoder.decode() : decoder.decode(chunk.value, { stream: true });
      // A last line without its line end still counts once the stream has ended.
      if (chunk.done && pending !== "" && !pending.endsWith("\n")) pending += "\n";
      for (let end = pending.indexOf("\n"); end >= 0; end = pending.indexOf("\n")) {
        let line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line === "") {
          if (data.length > 0) yield { event, data: data.join("\n") };
          event = "message";
          data = [];
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const name = colon < 0 ? line : line.slice(0, colon);
        let rest = colon < 0 ? "" : line.slice(colon + 1);
        if (rest.startsWith(" ")) rest = rest.slice(1);
        if (name === "event") event = rest;
        else if (name === "data") data.push(rest);
      }
      if (pending.length > MAX_PENDING_TEXT) throw new BridgeProtocolError("the run's event stream sent a line longer than 8 MiB");
      if (chunk.done) break;
    }
    if (data.length > 0) yield { event, data: data.join("\n") };
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/**
 * Polls health until the process answers 200, it exits, or `timeoutMs` passes. Resolves true when ready; false when
 * it exited or the time ran out (the caller says which).
 */
export async function waitUntilReady(client: BridgeClient, options: {
  readonly timeoutMs: number; readonly exited: () => boolean; readonly intervalMs?: number;
}): Promise<boolean> {
  const deadline = Date.now() + options.timeoutMs;
  for (;;) {
    if (options.exited()) return false;
    if (await client.healthy()) return true;
    if (options.exited() || Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 200));
  }
}
