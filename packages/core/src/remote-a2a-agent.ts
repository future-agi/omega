import { A2AHttpClient, type A2AClientRequestOptions, type A2AHttpClientOptions } from "./a2a-client.js";
import { canonicalJson } from "./canonical-json.js";
import { createId } from "./id.js";
import { ownField, regExpTest } from "./own-fields.js";
import { traceEvent } from "./tracing.js";
import type { AgentId, AgentSpec, BinaryPart, ContentPart, GuardrailOutcome, JsonObject, JsonValue, Message, RunInput, RunOutput, TraceSink } from "./types.js";

/** The A2A v1 calls a remote agent makes (send, follow, cancel). `A2AHttpClient` satisfies it; tests pass a stub. */
export interface RemoteA2aAgentClient {
  requestV1(method: "SendMessage" | "GetTask" | "CancelTask", params: JsonObject, options?: A2AClientRequestOptions): Promise<JsonValue>;
}

/** {@link remoteA2aAgent} options. Give `client`, or `clientOptions` to build an `A2AHttpClient` (card/url). */
/** Stored remote conversation state for one (agent, session, tenant) tuple. */
export interface RemoteA2aConversationSlot {
  readonly contextId?: string;
  readonly taskId?: string;
  readonly updatedAt?: number;
}

/**
 * Injectable conversation slot store for {@link remoteA2aAgent}. Pass a durable or shared store
 * (e.g. backed by a session store, database, or Redis) so remote `contextId` and pending `taskId`
 * survive process restarts and are shared across worker replicas.
 */
export interface RemoteA2aConversationStore {
  get(key: string): Promise<RemoteA2aConversationSlot | undefined> | RemoteA2aConversationSlot | undefined;
  set(key: string, slot: RemoteA2aConversationSlot): Promise<void> | void;
  delete?(key: string): Promise<void> | void;
}

/** Thrown when every in-process conversation slot is protected (pending task or in flight) and the cap is reached. */
export class RemoteA2aConversationLimitError extends Error {
  readonly code = "remote_a2a_conversation_limit";
  readonly agentId: AgentId;
  readonly maxConversations: number;
  constructor(agentId: AgentId, maxConversations: number) {
    super(`Remote A2A agent ${String(agentId)} reached its active conversation cap (${maxConversations}): all slots are in flight or awaiting input/auth. Configure a durable conversationStore or raise maxConversations.`);
    this.name = "RemoteA2aConversationLimitError";
    this.agentId = agentId;
    this.maxConversations = maxConversations;
  }
}

/** {@link remoteA2aAgent} options. Give `client`, or `clientOptions` to build an `A2AHttpClient` (card/url). */
export interface RemoteA2aAgentOptions {
  readonly id: AgentId;
  readonly name?: string;
  /** Shown to a handing-off model as the target's description. */
  readonly description?: string;
  readonly client?: RemoteA2aAgentClient;
  readonly clientOptions?: A2AHttpClientOptions;
  /**
   * Host-held request options (auth headers, timeout, policies) read on every call. They never enter the
   * spec, the run output or the trace.
   */
  readonly requestOptions?: () => A2AClientRequestOptions | Promise<A2AClientRequestOptions>;
  /**
   * Optional durable/shared store for remote conversation slots (`contextId` / pending `taskId`).
   * Without it, slots are kept in an in-process LRU map (lost on process restart and not shared across workers).
   */
  readonly conversationStore?: RemoteA2aConversationStore;
  /**
   * Maximum in-process conversation slots when `conversationStore` is omitted. Default 16384.
   * Pending (`INPUT_REQUIRED` / `AUTH_REQUIRED`) and in-flight slots are never evicted; if all slots
   * are protected at the cap, a new conversation throws {@link RemoteA2aConversationLimitError}.
   */
  readonly maxConversations?: number;
  /** Optional idle TTL in milliseconds for in-process conversation slots without a pending task. */
  readonly conversationTtlMs?: number;
  /**
   * Maximum total wall-clock time in milliseconds to follow a working remote task via `GetTask`,
   * independent of the per-request `timeoutMs`. When unset, falls back to the shorter of
   * `clientOptions.timeoutMs` and `requestOptions().timeoutMs` (default 120000 ms).
   */
  readonly followTimeoutMs?: number;
}

/** What a remote run records in `RunOutput.metadata.remoteA2a` and its `run.finished` trace event. */
export interface RemoteA2aRunRecord {
  readonly taskId?: string;
  readonly contextId?: string;
  readonly state?: string;
}

/** The ids of one remote run, for the gates the runtime runs around it. */
export interface RemoteRunIds { readonly runId: string; readonly traceId: string; readonly sessionId: string }

/**
 * What the runtime runs around a remote call, in a local run's order: input guardrails then `beforeAgent`
 * (`before`), and `afterAgent` then output guardrails (`after`). `blocked` ends the run with the guardrail's
 * message; `supplied` answers instead of the peer and still passes `after`.
 */
export interface RemoteRunGates {
  before(ids: RemoteRunIds, turn: RunInput["input"]): Promise<
    | { readonly kind: "send"; readonly turn: RunInput["input"] }
    | { readonly kind: "supplied"; readonly turn: RunInput["input"]; readonly answer: RunOutput["content"] }
    | { readonly kind: "blocked"; readonly answer: RunOutput["content"] }>;
  after(ids: RemoteRunIds, turn: RunInput["input"], answer: RunOutput["content"]): Promise<RunOutput["content"]>;
  /** Every guardrail outcome of the run so far. */
  outcomes(): readonly GuardrailOutcome[];
}

type RemoteRunner = (spec: AgentSpec, input: RunInput, signal: AbortSignal | undefined, trace: TraceSink, gates?: RemoteRunGates) => Promise<RunOutput>;

// Enumerable symbol: a spread copy of the spec keeps its runner; JSON (team graphs, spec files) drops it.
const REMOTE_RUNNER = Symbol("omega.remoteA2aAgent");
const DEFAULT_MAX_CONVERSATIONS = 16_384;

/** The in-process runner of a {@link remoteA2aAgent} spec, if `spec` is one. */
export function remoteAgentRunner(spec: AgentSpec): RemoteRunner | undefined {
  const runner = (spec as unknown as Record<symbol, unknown>)[REMOTE_RUNNER];
  return typeof runner === "function" ? runner as RemoteRunner : undefined;
}

/**
 * An `AgentSpec` whose runs are answered by a remote A2A v1 agent instead of a model, so the same id works
 * as a handoff target, a workflow agent node and a `defineTeam` member. Each run sends its input (text, and inline
 * media as `raw` parts) with `SendMessage`, follows a working task with `GetTask`, cancels it when the run aborts, and
 * answers with every part the peer sent: text, data as JSON text, inline files as media parts, a file by URL named only.
 * A conversation (agent, session and tenant ids) keeps the remote `contextId` across turns; a run without a `sessionId` starts a fresh one.
 * By default, conversation slots live in an in-process LRU map (default cap 16,384, refreshed on read; lost on restart
 * and not shared across processes). Pending (`INPUT_REQUIRED` / `AUTH_REQUIRED`) and in-flight slots are never evicted.
 * Pass `conversationStore` for restart-durable or multi-worker conversation state.
 */
export function remoteA2aAgent(options: RemoteA2aAgentOptions): AgentSpec {
  if (options.client === undefined && options.clientOptions === undefined) {
    throw new TypeError(`remoteA2aAgent ${String(options.id)} needs client or clientOptions.`);
  }
  const client: RemoteA2aAgentClient = options.client ?? new A2AHttpClient(options.clientOptions!);
  const externalStore = options.conversationStore;
  const maxConversations = typeof options.maxConversations === "number" && Number.isSafeInteger(options.maxConversations) && options.maxConversations > 0
    ? options.maxConversations : DEFAULT_MAX_CONVERSATIONS;
  const conversationTtlMs = typeof options.conversationTtlMs === "number" && Number.isFinite(options.conversationTtlMs) && options.conversationTtlMs >= 0
    ? options.conversationTtlMs : undefined;
  const contexts = new Map<string, RemoteA2aConversationSlot>();
  const inFlightKeys = new Map<string, number>();
  const isProtected = (k: string, entry: RemoteA2aConversationSlot): boolean =>
    entry.taskId !== undefined || (inFlightKeys.get(k) ?? 0) > 0;
  const runner: RemoteRunner = async (spec, input, signal, trace, gates) => {
    const runId = createId("run");
    const traceParent = ownField(input, "traceParent"), traceId = traceParent?.traceId ?? createId("trace");
    const explicitSessionId = ownField(input, "sessionId");
    const sessionId = explicitSessionId ?? createId("session");
    const ids: RemoteRunIds = { runId, traceId, sessionId };
    const metadata = ownField(input, "metadata");
    const handoffFrom = metadata === undefined ? undefined : ownField(metadata, "handoffFrom");
    const lineage = handoffFrom === undefined ? {} : { handoffFrom };
    const original = ownField(input, "input") ?? "";
    const key = explicitSessionId === undefined ? undefined
      : JSON.stringify([spec.id, explicitSessionId, ownField(input, "orgId") ?? null, ownField(input, "userId") ?? null, ownField(input, "workspaceId") ?? null]);
    const evictExpired = async (now: number): Promise<void> => {
      if (externalStore !== undefined || conversationTtlMs === undefined) return;
      for (const [k, entry] of [...contexts.entries()]) {
        if (isProtected(k, entry)) continue;
        if (entry.updatedAt !== undefined && now - entry.updatedAt > conversationTtlMs) {
          contexts.delete(k);
          await trace.record(traceEvent(traceId, runId, "remote_a2a.conversation_evicted", {
            agentId: spec.id, reason: "ttl_expired", maxConversations
          }));
        }
      }
    };
    const evictToCapacity = async (targetSize: number): Promise<boolean> => {
      if (externalStore !== undefined) return true;
      for (const [k, entry] of [...contexts.entries()]) {
        if (contexts.size <= targetSize) return true;
        if (isProtected(k, entry)) continue;
        contexts.delete(k);
        await trace.record(traceEvent(traceId, runId, "remote_a2a.conversation_evicted", {
          agentId: spec.id, reason: "lru_cap", maxConversations
        }));
      }
      return contexts.size <= targetSize;
    };
    const now = Date.now();
    await evictExpired(now);
    let read: RemoteA2aConversationSlot | undefined;
    if (key !== undefined) {
      if (externalStore !== undefined) {
        read = await externalStore.get(key);
      } else {
        read = contexts.get(key);
        if (read !== undefined) {
          // Refresh LRU order on read.
          contexts.delete(key);
          contexts.set(key, read);
        } else if (contexts.size >= maxConversations) {
          const freed = await evictToCapacity(maxConversations - 1);
          if (!freed) throw new RemoteA2aConversationLimitError(spec.id, maxConversations);
        }
      }
      inFlightKeys.set(key, (inFlightKeys.get(key) ?? 0) + 1);
    }
    const slot = read ?? {};
    // The slot this run stored, so a failure after storing can withdraw the task it would otherwise continue.
    let stored: RemoteA2aConversationSlot | undefined;
    const store = async (next: RemoteA2aConversationSlot): Promise<void> => {
      if (key === undefined) return;
      const stamped: RemoteA2aConversationSlot = { ...next, updatedAt: Date.now() };
      if (externalStore !== undefined) {
        await externalStore.set(key, stamped);
        stored = stamped;
        return;
      }
      if (contexts.get(key) !== read) return;
      contexts.delete(key);
      contexts.set(key, stamped);
      stored = stamped;
      if (contexts.size > maxConversations) {
        await evictToCapacity(maxConversations);
      }
    };
    let hidden: string[] = [];
    let asked = false;
    await trace.record(traceEvent(traceId, runId, "run.started", { agentId: spec.id, agentName: spec.name, sessionId, remote: "a2a", ...lineage, ...(traceParent !== undefined ? { traceParent: { ...traceParent } } : {}) }));
    try {
      const gate = gates === undefined ? { kind: "send" as const, turn: original } : await gates.before(ids, original);
      // The checked turn (a redacting input guardrail's result), never the caller's raw input once a gate ran.
      const turn = gate.kind === "blocked" ? original : gate.turn;
      let content: RunOutput["content"];
      let remoteA2a: JsonObject | undefined;
      if (gate.kind === "send") {
        const parts = inputParts(spec.id, gate.turn);
        const host = (await options.requestOptions?.()) ?? {};
        hidden = hiddenValues(ownField(host, "headers"));
        asked = true;
        const calls: A2AClientRequestOptions = { ...host, traceId, runId };
        // The remote task this run may leave running: the continued one, then the one the peer is still working on.
        let running = slot.taskId;
        let workingTaskId: string | undefined;
        let followed: string | undefined;
        let raw: JsonValue;
        try {
          raw = await client.requestV1("SendMessage", {
            message: {
              messageId: createId("a2a_msg"), role: "ROLE_USER", parts,
              ...(slot.contextId !== undefined ? { contextId: slot.contextId } : {}),
              ...(slot.taskId !== undefined ? { taskId: slot.taskId } : {})
            },
            configuration: { returnImmediately: true, acceptedOutputModes: ["text/plain", "application/json"] }
          }, { ...calls, ...(signal !== undefined ? { signal } : {}) });
          const work = workingTask(raw);
          if (work !== undefined) {
            running = work.id;
            workingTaskId = work.id;
            followed = work.contextId;
            raw = await followTask(
              client,
              spec.id,
              work,
              calls,
              signal,
              followWindow(options, host),
              perRequestTimeout(options.clientOptions, host)
            );
          }
        } catch (error) {
          // Once a remote task is actively working, any failure (abort, follow-window expiry, or transport error)
          // sends a best-effort CancelTask so the remote task is not left running orphaned.
          // An aborted run also cancels a continued task if one was in flight.
          const toCancel = workingTaskId ?? (signal?.aborted === true ? running : undefined);
          if (toCancel !== undefined) {
            await cancelTask(client, toCancel, calls);
            if (signal?.aborted === true) {
              throw signal.reason;
            }
            if (error instanceof Error && !Object.hasOwn(error, "taskId")) {
              Object.defineProperty(error, "taskId", { value: toCancel, enumerable: true, configurable: true });
            }
          }
          throw error;
        }
        const answer = remoteAnswer(spec.id, raw, followed);
        // An interrupted task (input or auth required) is continued by the next turn; any other ends. A message
        // answer without a contextId keeps the conversation's.
        const pending = answer.record.state === "TASK_STATE_INPUT_REQUIRED" || answer.record.state === "TASK_STATE_AUTH_REQUIRED";
        const contextId = answer.record.contextId ?? slot.contextId;
        await store({ ...(contextId !== undefined ? { contextId } : {}), ...(pending && answer.record.taskId !== undefined ? { taskId: answer.record.taskId } : {}) });
        content = answer.content;
        remoteA2a = answer.record as unknown as JsonObject;
      } else content = gate.answer;
      if (gate.kind !== "blocked" && gates !== undefined) content = await gates.after(ids, turn, content);
      const guardrails = gates?.outcomes() ?? [];
      await trace.record(traceEvent(traceId, runId, "run.finished", {
        agentId: spec.id, ...(remoteA2a !== undefined ? { remoteA2a } : {}), output: content as JsonValue, toolResults: 0, learningItems: 0, memoriesWritten: 0, ...lineage
      }));
      const messages: Message[] = gate.kind === "blocked" ? [{ role: "assistant", content }]
        : [...(ownField(input, "history") ?? []), { role: "user", content: turn }, { role: "assistant", content }];
      return {
        id: runId, agentId: spec.id, sessionId, content, messages, toolResults: [], learningItems: [], memoriesWritten: [], traceId,
        ...(guardrails.length > 0 ? { guardrails: [...guardrails] } : {}),
        ...(remoteA2a !== undefined ? { metadata: { remoteA2a } } : {})
      };
    } catch (error) {
      // A continued task that failed cannot be continued again: the next turn starts a new task in the same context.
      // A turn refused before the peer was asked leaves the task waiting for the next one.
      if (asked && slot.taskId !== undefined) await store(slot.contextId !== undefined ? { contextId: slot.contextId } : {});
      // A pending task this run stored, then failed after (afterAgent, an output guardrail): its question never
      // reached the caller, so the next turn must not answer it.
      if (key !== undefined && stored?.taskId !== undefined) {
        const cleared: RemoteA2aConversationSlot = { ...(stored.contextId !== undefined ? { contextId: stored.contextId } : {}), updatedAt: Date.now() };
        if (externalStore !== undefined) {
          await externalStore.set(key, cleared);
        } else if (contexts.get(key) === stored) {
          contexts.set(key, cleared);
        }
      }
      const message = hide(error instanceof Error ? error.message : String(error), hidden);
      await trace.record(traceEvent(traceId, runId, "run.failed", { agentId: spec.id, error: message }));
      throw error;
    } finally {
      if (key !== undefined) {
        const remaining = (inFlightKeys.get(key) ?? 1) - 1;
        if (remaining <= 0) inFlightKeys.delete(key);
        else inFlightKeys.set(key, remaining);
      }
    }
  };
  const spec: AgentSpec = {
    id: options.id,
    name: options.name ?? options.id,
    instructions: "Answered by a remote A2A agent.",
    model: "remote-a2a",
    tools: [],
    ...(options.description !== undefined ? { description: options.description } : {}),
    metadata: { remoteAgent: { kind: "remote-a2a" } }
  };
  Object.defineProperty(spec, REMOTE_RUNNER, { value: runner, enumerable: true });
  return spec;
}

/** At most this many parts go in one message, as the Omega A2A endpoint accepts. */
const MAX_MESSAGE_PARTS = 32;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;
const UNSAFE_NAME_CHARACTER = /[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u;

/** Standard base64 with its padding, as the A2A JSON form of `raw` bytes: no `data:` URL, file id or other text. */
function inlineBase64(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length % 4 === 0 && regExpTest(BASE64, value);
}

/**
 * The turn as A2A v1 parts. A text-only turn is one text part, its texts joined by newlines. Otherwise each text part
 * is `{ text }` and each image, audio, video or file part with inline base64 `data` is `{ raw, mediaType, filename }`.
 * A part given by URL or by a provider file reference, an event part, and a turn of more than 32 parts are refused
 * before any call; the refusal names the part by its index only.
 */
function inputParts(agentId: AgentId, input: RunInput["input"]): JsonObject[] {
  if (typeof input === "string") return [{ text: input }];
  const texts = input.map((part) => (ownField(part, "type") === "text" ? ownField(part, "text") : undefined));
  if (texts.every((text) => typeof text === "string")) return [{ text: texts.join("\n") }];
  if (input.length > MAX_MESSAGE_PARTS) {
    throw new TypeError(`Remote A2A agent ${agentId} sends at most ${MAX_MESSAGE_PARTS} parts in one turn.`);
  }
  return input.map((part, index): JsonObject => {
    const text = texts[index];
    if (typeof text === "string") return { text };
    const type = ownField(part, "type");
    const data = ownField(part, "data");
    const reference = ownField(part, "url") !== undefined || ownField(part, "file_id") !== undefined || ownField(part, "fileId") !== undefined;
    if ((type === "image" || type === "audio" || type === "video" || type === "file") && !reference && inlineBase64(data)) {
      const mediaType = ownField(part, "mimeType");
      const filename = ownField(part, "filename");
      return { raw: data, ...(typeof mediaType === "string" ? { mediaType } : {}), ...(typeof filename === "string" ? { filename } : {}) };
    }
    throw new TypeError(`Remote A2A agent ${agentId} cannot send part ${index} of this turn: it sends text, and image, audio, video or file content given inline, only.`);
  });
}

/** The host-held header values (and a credential after its scheme) that a recorded error must not show. */
function hiddenValues(headers: Record<string, string> | undefined): string[] {
  if (headers === undefined) return [];
  return Object.keys(headers).flatMap((name) => {
    const value = ownField(headers, name);
    if (typeof value !== "string" || value.length < 4) return [];
    const credential = value.includes(" ") ? value.slice(value.indexOf(" ") + 1).trim() : "";
    return credential.length >= 4 ? [value, credential] : [value];
  });
}

function hide(message: string, values: readonly string[]): string {
  return values.reduce((text, value) => text.split(value).join("[redacted]"), message);
}

function record(value: unknown): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
}

/** A peer-sent field, read only as an own property (never from Object.prototype). */
function field(value: JsonObject | undefined, key: string): JsonValue | undefined {
  return value === undefined ? undefined : ownField(value, key) as JsonValue | undefined;
}

function stringField(value: JsonObject | undefined, key: string): string | undefined {
  const found = field(value, key);
  return typeof found === "string" ? found : undefined;
}

/** A peer's media type as its lowercased type/subtype (parameters dropped), or undefined when it is not one. */
function mediaTypeOf(value: string | undefined): string | undefined {
  const essence = value?.split(";")[0]!.trim().toLowerCase();
  return essence !== undefined && regExpTest(MEDIA_TYPE, essence) ? essence : undefined;
}

/** A peer's file name, kept only when it is at most 255 characters with no control, format or line character. */
function fileNameOf(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 && [...value].length <= 255 && !regExpTest(UNSAFE_NAME_CHARACTER, value) ? value : undefined;
}

/** Image, audio and video by the media type's type; an SVG (which can load URLs) and anything else is a file. */
function binaryType(mediaType: string | undefined): BinaryPart["type"] {
  if (mediaType === undefined || mediaType === "image/svg+xml") return "file";
  const kind = mediaType.split("/")[0];
  return kind === "image" || kind === "audio" || kind === "video" ? kind : "file";
}

/**
 * The content of A2A v1 parts, in order. Text stays text; data becomes JSON text (`application/json`), and a sole
 * `{ output }` data part, as an Omega A2A endpoint sends a non-string output, becomes the output's JSON. Inline `raw`
 * bytes become an image, audio, video or file part by media type. A file by URL is never fetched and its URL is
 * never kept: it becomes a text line naming it. A part with none of these is left out; `raw` that is not base64 is refused.
 */
function partsContent(agentId: AgentId, parts: JsonValue | undefined): ContentPart[] {
  if (!Array.isArray(parts)) return [];
  const sole = parts.length === 1;
  return parts.flatMap((item): ContentPart[] => {
    const part = record(item);
    const text = stringField(part, "text");
    if (text !== undefined) return [{ type: "text", text }];
    if (part !== undefined && Object.hasOwn(part, "data")) {
      const data = field(part, "data");
      const wrapper = record(data);
      const output = sole && wrapper !== undefined && Object.keys(wrapper).length === 1 && Object.hasOwn(wrapper, "output")
        ? field(wrapper, "output") : data;
      return [{ type: "text", text: canonicalJson(output ?? null), mimeType: "application/json" }];
    }
    const mediaType = mediaTypeOf(stringField(part, "mediaType"));
    const filename = fileNameOf(stringField(part, "filename"));
    if (part !== undefined && Object.hasOwn(part, "raw")) {
      const raw = field(part, "raw");
      if (!inlineBase64(raw)) throw new Error(`Remote A2A agent ${agentId}: invalid_agent_response.`);
      return [{ type: binaryType(mediaType), data: raw, ...(mediaType !== undefined ? { mimeType: mediaType } : {}),
        ...(filename !== undefined ? { filename } : {}) }];
    }
    if (stringField(part, "url") !== undefined) {
      const named = [filename ?? "unnamed", ...(mediaType !== undefined ? [mediaType] : [])].join(", ");
      return [{ type: "text", text: `[unfetched file reference: ${named}]` }];
    }
    return [];
  });
}

/** Text-only content stays one string, its texts joined by newlines, as a text answer always was; otherwise the parts. */
function answerContent(parts: readonly ContentPart[]): RunOutput["content"] {
  const texts = parts.flatMap((part) => (part.type === "text" ? [part.text] : []));
  return texts.length === parts.length ? texts.join("\n") : [...parts];
}

const answeredStates = new Set(["TASK_STATE_COMPLETED", "TASK_STATE_INPUT_REQUIRED", "TASK_STATE_AUTH_REQUIRED"]);
const followedStates = new Set(["TASK_STATE_SUBMITTED", "TASK_STATE_WORKING"]);
/** GetTask polling backs off from the first wait, doubling to the cap, within the client timeout (default 120000 ms). */
const FOLLOW_FIRST_WAIT_MS = 250;
const FOLLOW_MAX_WAIT_MS = 5_000;
const FOLLOW_DEFAULT_MS = 120_000;
const CANCEL_TIMEOUT_MS = 5_000;

interface WorkingTask { readonly id: string; readonly contextId?: string; readonly state: string }

/** A SendMessage result that is a task the peer is still working on (submitted or working), with an id to follow. */
function workingTask(raw: JsonValue): WorkingTask | undefined {
  const result = record(raw);
  if (field(result, "message") !== undefined) return undefined;
  const task = record(field(result, "task"));
  const id = stringField(task, "id");
  const state = stringField(record(field(task, "status")), "state");
  if (id === undefined || state === undefined || !followedStates.has(state)) return undefined;
  const contextId = stringField(task, "contextId");
  return { id, state, ...(contextId !== undefined ? { contextId } : {}) };
}

/** The per-request timeout: the shorter of the client's `timeoutMs` (default 120000 ms) and the host's per-call one. */
function perRequestTimeout(clientOptions: A2AHttpClientOptions | undefined, host: A2AClientRequestOptions): number {
  const own = clientOptions === undefined ? undefined : ownField(clientOptions, "timeoutMs");
  const call = ownField(host, "timeoutMs");
  const window = Math.min(typeof own === "number" ? own : FOLLOW_DEFAULT_MS, typeof call === "number" ? call : Infinity);
  return Number.isFinite(window) && window > 0 ? window : FOLLOW_DEFAULT_MS;
}

/** The follow window: `followTimeoutMs` when configured, else the per-request timeout (default 120000 ms). */
function followWindow(options: RemoteA2aAgentOptions, host: A2AClientRequestOptions): number {
  const explicit = ownField(options, "followTimeoutMs");
  if (typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0) return explicit;
  return perRequestTimeout(options.clientOptions, host);
}

/** Waits `ms`, or rejects with the signal's reason once it aborts. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const stop = (): void => { clearTimeout(timer); reject(signal?.reason); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); resolve(); }, ms);
    if (signal?.aborted === true) stop();
    else signal?.addEventListener("abort", stop, { once: true });
  });
}

/** `work`, or the signal's abort reason as soon as it aborts, even from a client that ignores the signal. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    void work.then(
      (value) => { signal.removeEventListener("abort", stop); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", stop); reject(error); }
    );
  });
}

/**
 * Polls GetTask for a task the peer is still working on, under capped backoff, until it leaves the submitted and
 * working states; returns it as a SendMessage-shaped result. The run's signal and the follow window bound it.
 */
async function followTask(
  client: RemoteA2aAgentClient, agentId: AgentId, work: WorkingTask, calls: A2AClientRequestOptions,
  signal: AbortSignal | undefined, windowMs: number, requestTimeoutMs: number
): Promise<JsonValue> {
  const deadline = Date.now() + windowMs;
  let wait = FOLLOW_FIRST_WAIT_MS;
  let state = work.state;
  for (;;) {
    const left = deadline - Date.now();
    if (left <= 0) throw new Error(`Remote A2A agent ${agentId}: task ${work.id} still ${state} after ${windowMs} ms.`);
    await pause(Math.min(wait, left), signal);
    wait = Math.min(wait * 2, FOLLOW_MAX_WAIT_MS);
    const timeoutMs = Math.min(requestTimeoutMs, Math.max(1, Math.ceil(deadline - Date.now())));
    const task = record(await untilAborted(
      client.requestV1("GetTask", { id: work.id }, { ...calls, timeoutMs, ...(signal !== undefined ? { signal } : {}) }), signal));
    const polled = stringField(record(field(task, "status")), "state");
    // A reply for another task, or with no state, cannot be followed: refused instead of polled again.
    if (task === undefined || stringField(task, "id") !== work.id || polled === undefined) {
      throw new Error(`Remote A2A agent ${agentId}: invalid_agent_response.`);
    }
    if (!followedStates.has(polled)) return { task };
    state = polled;
  }
}

/** One best-effort CancelTask for an aborted run's task, on a fresh signal and a short deadline; a failure is dropped. */
async function cancelTask(client: RemoteA2aAgentClient, taskId: string, calls: A2AClientRequestOptions): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sent: Promise<unknown>;
  try {
    sent = client.requestV1("CancelTask", { id: taskId }, { ...calls, timeoutMs: CANCEL_TIMEOUT_MS, signal: controller.signal });
  } catch {
    return;
  }
  try {
    await Promise.race([
      sent.then(() => undefined, () => undefined),
      new Promise<void>((resolve) => { timer = setTimeout(resolve, CANCEL_TIMEOUT_MS); })
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/** The content of a v1 SendMessage result (a message, or a task's artifacts or status message). */
function remoteAnswer(agentId: AgentId, raw: JsonValue, followedContextId?: string): { content: RunOutput["content"]; record: RemoteA2aRunRecord } {
  const result = record(raw);
  const message = record(field(result, "message"));
  if (message !== undefined) {
    const contextId = stringField(message, "contextId");
    return { content: answerContent(partsContent(agentId, field(message, "parts"))), record: { ...(contextId !== undefined ? { contextId } : {}) } };
  }
  const task = record(field(result, "task"));
  if (task === undefined) throw new Error(`Remote A2A agent ${agentId}: invalid_agent_response.`);
  const status = record(field(task, "status"));
  const state = stringField(status, "state");
  const taskId = stringField(task, "id");
  if (state === undefined || !answeredStates.has(state)) throw new Error(`Remote A2A agent ${agentId}: task ${taskId ?? "(no id)"} ended ${state ?? "without a state"}.`);
  const list = field(task, "artifacts");
  const artifacts = Array.isArray(list) ? list.flatMap((artifact) => partsContent(agentId, field(record(artifact), "parts"))) : [];
  // An interrupted task's question (input or auth required) is in its status message, after any partial artifacts.
  const statusText = partsContent(agentId, field(record(field(status, "message")), "parts"));
  const interrupted = state === "TASK_STATE_INPUT_REQUIRED" || state === "TASK_STATE_AUTH_REQUIRED";
  const content = answerContent(artifacts.length === 0 ? statusText : interrupted ? [...artifacts, ...statusText] : artifacts);
  // A followed task's poll may leave out the contextId its SendMessage answer carried.
  const contextId = stringField(task, "contextId") ?? followedContextId;
  return {
    content,
    record: { ...(taskId !== undefined ? { taskId } : {}), ...(contextId !== undefined ? { contextId } : {}), state }
  };
}
