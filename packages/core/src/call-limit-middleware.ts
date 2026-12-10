import { OmegaRunLimitExceededError, type RuntimeMiddleware, type RuntimeMiddlewareContext } from "./runtime-middleware.js";
import { createHash } from "node:crypto";
import { KeyValueStoreError, type ByteStore } from "./kv-stores.js";
import { ownField } from "./own-fields.js";
import { withModelCallRoom } from "./model-call-room.js";
import { withToolCallRoom } from "./tool-call-room.js";
import { withCallCounters } from "./call-counters.js";

/** Persistent thread counters. Keys encode kind, tool selector, org, workspace and session as JSON. */
export interface CallLimitStore {
  /** Read a nonnegative safe-integer count; undefined starts at zero. */
  get(key: string): Promise<number | undefined>;
  /** Persist the admitted count before the call proceeds. */
  set(key: string, count: number): Promise<void>;
  /**
   * Optional atomic admission for a store that can count across processes (a database transaction, Redis `INCR`).
   * When present, a thread admission calls it instead of `get` then `set`: it raises the count by one and answers
   * `{ admitted: true, count }` when the count was below `limit`, or leaves the count and answers `{ admitted: false, count }`.
   * `count` is a nonnegative safe integer: the new count when admitted, the current count when not.
   */
  reserve?(key: string, limit: number): Promise<{ readonly admitted: boolean; readonly count: number }>;
}
/** Limits count hook admissions, including calls a later hook or guard refuses. */
export interface CallLimitMiddlewareOptions {
  /** Positive safe-integer limit per context runId; absent means unlimited. */
  readonly runLimit?: number;
  /** Positive safe-integer limit across runs of a session within its org/workspace. */
  readonly threadLimit?: number;
  /**
   * What a refused call does. `finish` (the default) ends the run without sending the request: the run keeps its last answer
   * and returns `stopReason: "model_call_limit"`. `error` throws CallLimitExceededError. `end` throws OmegaRunLimitExceededError.
   */
  readonly exitBehavior?: "finish" | "error" | "end";
  /**
   * Thread store; defaults to a Map per middleware, which resets on restart. Sharing a store shares corresponding counts.
   * Use {@link callLimitStoreFromByteStore} for counts that survive restarts and are shared by workers.
   */
  readonly store?: CallLimitStore;
}
/** Tool limits optionally count just one exact tool name. */
export interface ToolCallLimitMiddlewareOptions extends Omit<CallLimitMiddlewareOptions, "exitBehavior"> {
  /** Omit to count all calls that reach beforeTool together. */
  readonly toolName?: string;
  /**
   * `continue` (the default) refuses the over-limit call with a failed tool result and the model keeps going. `error` throws
   * CallLimitExceededError. `end` throws OmegaRunLimitExceededError. `finish` is not available for tool limits.
   */
  readonly exitBehavior?: "continue" | "error" | "end";
}
/** Payload-free refusal thrown by either factory when exitBehavior is error. */
export class CallLimitExceededError extends Error {
  /** Create a refusal without including the request, session, or tool payload. */
  constructor() { super("Call limit reached."); this.name = "CallLimitExceededError"; }
}

const storeQueues = new WeakMap<CallLimitStore, Promise<void>>();
// The thread count each key had at the last store read in this process, per store, shared by every middleware that
// uses the store: the room hooks read it, so one instance sees the calls another admitted through the same store.
const storeThreadSeen = new WeakMap<CallLimitStore, Map<string, number>>();
// One object per store and thread key: the counter identity the room hooks compare (call-counters.ts).
const storeThreadCounters = new WeakMap<CallLimitStore, Map<string, object>>();

const adapters = new WeakMap<object, Map<string, CallLimitStore>>();
const COUNT_TEXT = /^(?:0|[1-9]\d{0,15})$/;

/**
 * A {@link CallLimitStore} on a byte store, so a `threadLimit` holds across restarts and across workers that share
 * the store: `SqliteByteStore`, `RedisByteStore` or `LocalFileStore`. Each count is stored as decimal text under
 * `<namespace>:<sha-256 of the key>`, so a long session id stays inside the byte store's key limit and no session id
 * is written to the store. The namespace defaults to `call-limits`. A stored value that is not a count throws a
 * `KeyValueStoreError` with code `corrupt_value`; a count that is not a nonnegative safe integer is refused with
 * `invalid_input`. The same byte store and namespace give the same adapter, so every middleware over it shares one
 * admission queue.
 *
 * Admissions through one adapter run one at a time. The byte stores have no compare-and-set, so two worker processes
 * that admit at the same moment can both read the same count and both pass; a limit holds exactly within one process
 * and can be exceeded by the number of workers racing at the limit across processes.
 */
export function callLimitStoreFromByteStore(store: ByteStore, options: { readonly namespace?: string } = {}): CallLimitStore {
  if (typeof store !== "object" || store === null || typeof store.mget !== "function" || typeof store.mset !== "function") {
    throw new TypeError("callLimitStoreFromByteStore needs a ByteStore.");
  }
  const requested = ownField(options, "namespace");
  const namespace = requested === undefined ? "call-limits" : requested;
  if (typeof namespace !== "string" || namespace.length < 1 || namespace.length > 200 || namespace.includes("\0") || /[\uD800-\uDFFF]/.test(namespace.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ""))) {
    throw new KeyValueStoreError("invalid_input", "construct");
  }
  let byNamespace = adapters.get(store);
  if (byNamespace === undefined) { byNamespace = new Map(); adapters.set(store, byNamespace); }
  const existing = byNamespace.get(namespace);
  if (existing !== undefined) return existing;
  const full = (key: string): string => `${namespace}:${createHash("sha256").update(key).digest("hex")}`;
  const adapter: CallLimitStore = {
    async get(key) {
      const [bytes] = await store.mget([full(key)]);
      if (bytes === undefined) return undefined;
      const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
      if (!COUNT_TEXT.test(text) || !Number.isSafeInteger(Number(text))) throw new KeyValueStoreError("corrupt_value", "mget");
      return Number(text);
    },
    async set(key, count) {
      if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0) throw new KeyValueStoreError("invalid_input", "mset");
      await store.mset([[full(key), new TextEncoder().encode(String(count))]]);
    }
  };
  byNamespace.set(namespace, adapter);
  return adapter;
}

/**
 * Limit beforeModel admissions. Run counters live with context.state; thread counters live in store.
 * The default, finish, ends the run gracefully and keeps its last answer; end throws OmegaRunLimitExceededError; error throws CallLimitExceededError.
 * Admissions sharing one store object serialize in-process; get/set cannot enforce cross-process atomicity.
 */
export function modelCallLimitMiddleware(options: CallLimitMiddlewareOptions): RuntimeMiddleware {
  return callLimit("model", options);
}
/**
 * Limit beforeTool admissions, not entire plans. Earlier calls may already have run when one is refused.
 * Runtime-owned tools and calls refused before this hook do not count. The default, continue, refuses the call with a
 * failed tool result; end and error throw as in modelCallLimitMiddleware; stores have the same in-process-only serialization guarantee.
 */
export function toolCallLimitMiddleware(options: ToolCallLimitMiddlewareOptions): RuntimeMiddleware {
  return callLimit("tool", options);
}

function callLimit(kind: "model" | "tool", options: { readonly runLimit?: number; readonly threadLimit?: number; readonly exitBehavior?: string; readonly toolName?: string; readonly store?: CallLimitStore }): RuntimeMiddleware {
  const graceful = kind === "model" ? "finish" : "continue";
  const { runLimit, threadLimit, exitBehavior = graceful, toolName } = options;
  for (const limit of [runLimit, threadLimit]) {
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new RangeError("Call limits must be positive safe integers.");
  }
  if (exitBehavior !== graceful && exitBehavior !== "end" && exitBehavior !== "error") throw new TypeError(`exitBehavior must be ${graceful}, end or error.`);
  if (toolName !== undefined && (typeof toolName !== "string" || toolName.length === 0)) throw new TypeError("toolName must be a non-empty string.");
  const memory = new Map<string, number>();
  const store: CallLimitStore = options.store ?? {
    async get(key) { return memory.get(key); },
    async set(key, count) { memory.set(key, count); }
  };
  const runs = new WeakMap<RuntimeMiddlewareContext["state"], Map<string, number>>();
  // The thread count each key had after the last admission or refusal through this store, for the room hooks.
  const threadSeen = storeThreadSeen.get(store) ?? new Map<string, number>();
  storeThreadSeen.set(store, threadSeen);
  // Own-field scope reads, and key text built from primitives, so inherited fields or toJSON cannot merge keys.
  const threadKey = (context: RuntimeMiddlewareContext): string => {
    const scope = (field: "orgId" | "workspaceId"): string | null => { const value: unknown = ownField(context, field); return typeof value === "string" ? value : null; };
    return `[${["call-limit", kind, toolName ?? null, scope("orgId"), scope("workspaceId"), context.sessionId ?? null].map((part) => JSON.stringify(part)).join(",")}]`;
  };
  const refusals = new WeakMap<RuntimeMiddlewareContext["state"], Map<string, CallLimitExceededError | OmegaRunLimitExceededError>>();
  const rethrow = (context: RuntimeMiddlewareContext): void => {
    const refusal = refusals.get(context.state)?.get(context.runId);
    if (refusal !== undefined) throw refusal;
  };
  /** Resolves true when the call is admitted and false when the graceful exit refuses it. */
  const admit = (context: RuntimeMiddlewareContext): Promise<boolean> => {
    if (runLimit === undefined && threadLimit === undefined) return Promise.resolve(true);
    const pending = (storeQueues.get(store) ?? Promise.resolve()).then(async () => {
      let counts = runs.get(context.state);
      if (counts === undefined) { counts = new Map(); runs.set(context.state, counts); }
      const run = counts.get(context.runId) ?? 0;
      const key = threadKey(context);
      const reserve = threadLimit === undefined || (runLimit !== undefined && run >= runLimit) ? undefined : ownField(store, "reserve");
      let reserved: { readonly admitted: boolean; readonly count: number } | undefined;
      if (typeof reserve === "function") {
        const answer: unknown = await Reflect.apply(reserve, store, [key, threadLimit]);
        const admitted = typeof answer === "object" && answer !== null ? ownField(answer, "admitted") : undefined;
        const counted = typeof answer === "object" && answer !== null ? ownField(answer, "count") : undefined;
        if (typeof admitted !== "boolean" || typeof counted !== "number" || !Number.isSafeInteger(counted) || counted < 0) throw new RangeError("Thread count must be a nonnegative safe integer.");
        reserved = { admitted, count: counted };
      }
      const thread = reserved !== undefined || threadLimit === undefined ? 0 : (await store.get(key)) ?? 0;
      if (!Number.isSafeInteger(thread) || thread < 0) throw new RangeError("Thread count must be a nonnegative safe integer.");
      // A refusal refreshes the count too, so the room hooks see a thread limit another instance or process reached.
      if (threadLimit !== undefined) threadSeen.set(key, reserved?.count ?? thread);
      const reached = runLimit !== undefined && run >= runLimit ? [runLimit, run + 1]
        : reserved !== undefined ? (reserved.admitted ? undefined : [threadLimit!, reserved.count + 1])
        : threadLimit !== undefined && thread >= threadLimit ? [threadLimit, thread + 1] : undefined;
      if (reached !== undefined) {
        if (exitBehavior === graceful) return false;
        if (exitBehavior === "error") throw new CallLimitExceededError();
        const error = new OmegaRunLimitExceededError({
          code: kind === "model" ? "OMEGA_MODEL_CALL_LIMIT" : "OMEGA_TOOL_CALL_LIMIT",
          limit: reached[0]!, attempted: reached[1]!, turn: context.turn,
          ...(kind === "tool" ? { toolName: toolName ?? "*" } : {})
        });
        error.message = "Call limit reached; this call was not started.";
        throw error;
      }
      if (threadLimit !== undefined && reserved === undefined) await store.set(key, thread + 1);
      if (threadLimit !== undefined) threadSeen.set(key, reserved?.count ?? thread + 1);
      counts.set(context.runId, run + 1);
      return true;
    });
    storeQueues.set(store, pending.then(() => {}, () => {}));
    return pending;
  };
  // The room is what this run may still send: the run limit less its count, and the thread limit less the last count seen.
  const room = (context: RuntimeMiddlewareContext): number | undefined => {
    const run = runLimit === undefined ? undefined : runLimit - (runs.get(context.state)?.get(context.runId) ?? 0);
    const seen = threadLimit === undefined ? undefined : threadSeen.get(threadKey(context));
    const thread = seen === undefined ? undefined : threadLimit! - seen;
    return run === undefined ? thread : thread === undefined ? run : Math.min(run, thread);
  };
  // Tool room, read without store I/O: the run limit less this run's count, and the thread limit less the thread count.
  // The default store is read in memory; a custom store's count is the one last read through that store in this process
  // (by any middleware sharing it), so a count not read yet reports no room.
  const toolRoom = (context: RuntimeMiddlewareContext, name: string): number | undefined => {
    if (toolName !== undefined && name !== toolName) return undefined;
    if (refusals.get(context.state)?.has(context.runId) === true) return 0;
    const run = runLimit === undefined ? undefined : runLimit - (runs.get(context.state)?.get(context.runId) ?? 0);
    if (threadLimit === undefined) return run;
    const key = threadKey(context);
    const seen = options.store === undefined ? memory.get(key) ?? 0 : threadSeen.get(key);
    const thread = seen === undefined ? 0 : threadLimit - seen;
    return run === undefined ? thread : Math.min(run, thread);
  };
  // The counters one admitted call adds to: this instance's run count and the store's thread count for the key.
  const runCounter = {};
  const counters = (context: RuntimeMiddlewareContext, name?: string): readonly object[] => {
    if (kind === "tool" && toolName !== undefined && name !== toolName) return [];
    const found: object[] = runLimit === undefined ? [] : [runCounter];
    if (threadLimit !== undefined) {
      const key = threadKey(context);
      const byKey = storeThreadCounters.get(store) ?? new Map<string, object>();
      storeThreadCounters.set(store, byKey);
      const counter = byKey.get(key) ?? {};
      byKey.set(key, counter);
      found.push(counter);
    }
    return found;
  };
  return withCallCounters(kind === "model"
    ? withModelCallRoom({ name: "model-call-limit", beforeModel: async (_request, context) => (await admit(context)) ? undefined : { limit: "finish" } }, room)
    : withToolCallRoom({ name: "tool-call-limit", beforeTool: async (call, context) => {
      rethrow(context);
      if (toolName === undefined || call.name === toolName) {
        try { if (!(await admit(context))) return { limit: "refuse" }; }
        catch (error) {
          if (error instanceof CallLimitExceededError || error instanceof OmegaRunLimitExceededError) {
            let terminal = refusals.get(context.state);
            if (terminal === undefined) { terminal = new Map(); refusals.set(context.state, terminal); }
            terminal.set(context.runId, terminal.get(context.runId) ?? error);
            rethrow(context);
          }
          throw error;
        }
      }
      // A nested refusal may become a failed registry result; the outer afterTool must still reject.
    }, afterTool: (_result, context) => rethrow(context) }, toolRoom), counters);
}
