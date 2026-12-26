// Stream modes and run policies: one concern, the run protocol's knobs. A run stream can be read raw (every
// stored event under its own kind) or in modes (`?streamMode=values,updates`): each stored event becomes zero
// or more frames tagged with their mode, each with the run, the seq of the event it came from and the
// namespace of the graph that produced it. A run request can say what happens when its thread is busy, when
// its last client goes away, how long to wait before it starts and how often its checkpoints are saved.
//
// Browser-safe: no Node or `@omega/core` imports at runtime.

import { parseStudioBreakpoints, type StudioBreakpoints } from "./breakpoints.js";
import { StudioProtocolError } from "./errors.js";
import { isJsonObject, type JsonObject, type JsonValue } from "./json.js";

/**
 * `values`: the full state at each checkpoint. `updates`: each finished node's output, one node per frame.
 * `messages`: model text as it streams, with the node it belongs to (the local content lane). `custom`: data the
 * graph's own code emits. `ui`: generative UI messages the graph's code pushed (`push_ui_message`, `typedUi`), each as a
 * `StudioUiMessage` or `StudioUiRemove`. `tasks`: node starts, retries and results. `checkpoints`: each checkpoint with its state.
 * `debug`: all of it, with state at checkpoints. `events`: every stored event as it is. `messages-tuple`: each streamed
 * model piece as LangGraph's `[message chunk, metadata]` pair. A Python LangGraph bridge entry's run gives LangGraph's own
 * payloads in `values`, `updates`, `messages`, `messages-tuple` and `custom` (STUDIO_LANGGRAPH_EVENT_KIND), and, when its
 * process advertises `nativeStreamModes`, in `tasks`, `checkpoints` and `debug` as well (the SDK's own masked debug parts).
 */
export type StudioStreamMode = "values" | "updates" | "messages" | "messages-tuple" | "custom" | "debug" | "events" | "tasks" | "checkpoints" | "ui";
export const STUDIO_STREAM_MODES: readonly StudioStreamMode[] = ["values", "updates", "messages", "messages-tuple", "custom", "debug", "events", "tasks", "checkpoints", "ui"];

/** What `?streamMode=` (and `subgraphs=`) on a run stream asks for. */
export interface StudioStreamModeRequest {
  readonly modes: readonly StudioStreamMode[];
  /** Include frames from nested graphs (workflow and map steps), each with its namespace. Default true. */
  readonly subgraphs: boolean;
}

/**
 * One mode frame (an SSE frame whose `event:` is its mode). `ns` is `[]` for the run's own graph and names the
 * steps leading to a nested graph (`["research", "deep"]`; a map item is `step[index]`). It is null on a custom
 * frame, whose emitting code does not say which graph it ran in. Only the last frame made from one stored
 * event carries the SSE `id:` (that event's seq), so resuming after it never loses a frame of that event.
 */
export interface StudioModeFrame<Data extends JsonValue = JsonValue> {
  readonly mode: StudioStreamMode;
  readonly runId: string;
  readonly seq: number;
  readonly ns: readonly string[] | null;
  readonly data: Data;
}

/**
 * `values` data: the workflow state the checkpoint recorded. For a LangGraph bridge entry, `values` is the graph's own
 * channel values as LangGraph streamed them, and `checkpointId` and `superstep` are null (the part names neither).
 */
export interface StudioValuesData { readonly checkpointId: string | null; readonly superstep: number | null; readonly values: JsonObject }
/**
 * `messages` data: one streamed piece of a model answer. `text` is null when the content lane is off. A frame with
 * `retracted: true` (and `text: null`) withdraws every earlier piece of the same `callId` and `turn`: they were a
 * draft (a live router route that failed part-way, or an answer a verifier refuted), so drop them; the pieces after
 * it are the answer. Joined that way, a node's pieces equal its stored output.
 */
export interface StudioMessageData {
  readonly nodeId: string; readonly text: string | null; readonly model: string | null; readonly turn: number | null; readonly callId: string | null;
  readonly retracted?: true;
  /**
   * A LangGraph bridge entry's piece only: LangGraph's message chunk (its `content` is `text`) and its metadata
   * (`langgraph_node`, `langgraph_step`, `tags`, ...). `nodeId` is then `langgraph_node`, `turn` is `langgraph_step`,
   * `callId` the chunk's id and `model` its `ls_model_name`.
   */
  readonly message?: JsonObject;
  readonly metadata?: JsonObject;
}
/** `messages-tuple` data: LangGraph's `[message chunk, metadata]` pair for one streamed model piece. */
export type StudioMessageTupleData = readonly [JsonObject, JsonObject];
/** `custom` data: what `emitStudioCustom(name, data)` sent. */
export interface StudioCustomData { readonly name: string; readonly data: JsonValue }

// Event kinds Studio itself stores in a run's log beside core's (every field of theirs is in `metadata`).
/** An event of a nested graph's run: `metadata.ns` is its namespace and `metadata.event` the event. */
export const STUDIO_SUBGRAPH_EVENT_KIND = "studio.subgraph";
/** Data the graph's code emitted with `emitStudioCustom`: `metadata.name` and `metadata.data`. */
export const STUDIO_CUSTOM_EVENT_KIND = "studio.custom";
/**
 * One part of a LangGraph bridge entry's own stream: `metadata.mode` (`values`, `updates` or `debug`), `metadata.ns` (LangGraph's
 * namespace, `[]` for the root graph) and `metadata.data` (the part as LangGraph emitted it).
 */
export const STUDIO_LANGGRAPH_EVENT_KIND = "studio.langgraph";

/** Parses `streamMode` (repeated, or comma-separated) and `subgraphs`; undefined when no mode is asked for. */
export function parseStudioStreamModes(params: URLSearchParams): StudioStreamModeRequest | undefined {
  const raw = params.getAll("streamMode").flatMap((value) => value.split(",")).map((value) => value.trim()).filter((value) => value !== "");
  const subgraphs = params.get("subgraphs");
  if (subgraphs !== null && subgraphs !== "true" && subgraphs !== "false") {
    throw invalid("subgraphs must be true or false", { parameter: "subgraphs" });
  }
  if (raw.length === 0) {
    if (params.has("streamMode") || subgraphs !== null) {
      throw invalid(`streamMode takes one or more of ${STUDIO_STREAM_MODES.join(", ")}`, { parameter: "streamMode" });
    }
    return undefined;
  }
  const unknown = raw.find((mode) => !(STUDIO_STREAM_MODES as readonly string[]).includes(mode));
  if (unknown !== undefined) {
    throw invalid(`streamMode ${JSON.stringify(unknown)} is not one of ${STUDIO_STREAM_MODES.join(", ")}`, { parameter: "streamMode", mode: unknown });
  }
  return { modes: [...new Set(raw)] as StudioStreamMode[], subgraphs: subgraphs !== "false" };
}

/**
 * What a run start does when its thread already has a run executing or queued: `reject` it (409 `thread_busy`),
 * `enqueue` it (it starts once the thread is free), `interrupt` the busy run (cancelled, kept) or `rollback` it
 * (cancelled and deleted). Without one, the new run runs beside the busy one.
 */
export type StudioMultitaskStrategy = "reject" | "enqueue" | "interrupt" | "rollback";
export const STUDIO_MULTITASK_STRATEGIES: readonly StudioMultitaskStrategy[] = ["reject", "enqueue", "interrupt", "rollback"];
/** When every client following a run goes away before it ends: `cancel` it, or let it `continue` (default). */
export type StudioOnDisconnect = "cancel" | "continue";
/** `sync` (default): every checkpoint is saved as it happens. `exit`: checkpoints are saved only when the run stops. */
export type StudioDurability = "sync" | "exit" | "async";
/**
 * A cron's stream fields: `streamMode` the modes asked for, `streamSubgraphs` whether frames of nested graphs are asked
 * for, `streamResumable` whether the stream may be resumed after a disconnect. A cron's create or update body names
 * them; each run it fires records them and reports them in its policy (`GET /runs/{id}`). They do not change a run's own
 * stream, whose modes come from the stream's query, and a run started directly does not take them in its body.
 */
export interface StudioRunStreamOptions {
  readonly streamMode?: readonly StudioStreamMode[];
  readonly streamSubgraphs?: boolean;
  readonly streamResumable?: boolean;
}
/** The stream fields of a cron's create and update body, which each firing's run records. */
export const STUDIO_RUN_STREAM_KEYS: readonly (keyof StudioRunStreamOptions)[] = ["streamMode", "streamSubgraphs", "streamResumable"];

/** A cancel `interrupt`s a run (cancelled, every checkpoint kept) or `rollback`s it (cancelled and deleted). */
export type StudioCancelAction = "interrupt" | "rollback";
export const STUDIO_CANCEL_ACTIONS: readonly StudioCancelAction[] = ["interrupt", "rollback"];
/**
 * The longest delayed start a run may ask for: 100 years (of 365.25 days). Not a product limit (LangGraph Platform's
 * `after_seconds` has none); a sanity ceiling because the start time is stored and shown as an ISO date, and a JavaScript
 * Date only reaches year 275760 (8.64e15 ms), past year 9999 `toISOString()` writes an expanded `+YYYYYY` year many
 * clients (e.g. Python's `datetime.fromisoformat`) refuse. 100 years stays a four-digit year until 9899.
 */
export const STUDIO_MAX_AFTER_SECONDS = 3_155_760_000;

/** Run-start fields of the run protocol (on `POST .../runs` and `POST /runs/{id}/rerun`). */
export interface StudioRunPolicy {
  readonly multitaskStrategy?: StudioMultitaskStrategy;
  readonly onDisconnect?: StudioOnDisconnect;
  /** Start no sooner than this many whole seconds from now (an integer >= 0; 0 is no delay); the run is `queued` until then. */
  readonly afterSeconds?: number;
  readonly durability?: StudioDurability;
}
export const STUDIO_RUN_POLICY_KEYS: readonly (keyof StudioRunPolicy)[] = ["multitaskStrategy", "onDisconnect", "afterSeconds", "durability"];

/**
 * Why Studio cancelled a run itself, when it did. `interrupted`: a multitask interrupt cancelled it to restart with new
 * input. `studio_restart_before_start`: Studio restarted (its queueing server was gone) before a delayed
 * (`afterSeconds`) run's start, so the run never started. `studio_restart_queued`: the same, for a queued run with no
 * delay (it waited for its thread or a run slot). A restart cancels a queued run only when the server runs with
 * `queuedRunsOnRestart: "cancel"`, or the run is an experiment row or its entry no longer loads; otherwise the next
 * server adopts the run and starts it. `superseded`: a decision with a state update, or a LangGraph run without an input, started
 * a new run that carries on for it (named by the policy's `supersededBy`). A run a user cancelled has no reason.
 */
export type StudioRunCancellationReason = "interrupted" | "studio_restart_before_start" | "studio_restart_queued" | "superseded";
/** Every `StudioRunCancellationReason`, for schemas and checks. */
export const STUDIO_RUN_CANCELLATION_REASONS: readonly StudioRunCancellationReason[] = [
  "interrupted", "studio_restart_before_start", "studio_restart_queued", "superseded"
];
/** The words a run view shows with `cancellationReason: "studio_restart_before_start"`. */
export const STUDIO_RESTART_BEFORE_START_MESSAGE = "Cancelled because Studio restarted before the delayed start";
/** The words a run view shows with `cancellationReason: "studio_restart_queued"`. */
export const STUDIO_RESTART_QUEUED_MESSAGE = "Cancelled because the server restarted before this run started.";

/** The policy a run was started with, as its view reports it. */
export interface StudioRunPolicyView extends StudioRunStreamOptions {
  readonly multitaskStrategy: StudioMultitaskStrategy | null;
  readonly onDisconnect: StudioOnDisconnect;
  readonly afterSeconds: number | null;
  readonly durability: StudioDurability;
  /** When a queued run may start (its delay), or null. */
  readonly startAfter: string | null;
  /** The run this one ran again ("Run again"), or null. */
  readonly rerunOf: string | null;
  /**
   * Why Studio itself cancelled this run (absent when a user cancelled it). `interrupted`: a multitask interrupt cancelled
   * it to restart with new input; status stays cancelled, not continuable. `studio_restart_before_start`: Studio
   * restarted before the delayed start. `studio_restart_queued`: Studio restarted before a queued run with no delay started.
   * `superseded`: a new run carries on for this one (named by `supersededBy`), after a decision with a state update or, for LangGraph, a run without an input.
   */
  readonly cancellationReason?: StudioRunCancellationReason;
  /** The run that carries on for this one, when it is `superseded`. */
  readonly supersededBy?: string;
  /** Why Studio cancelled the run, in words a person can read; present with either restart reason. */
  readonly cancellationMessage?: string;
  /** Present (true) when the run names a webhook or a webhook context; their values are never shown. */
  readonly webhook?: true;
  /** The run notices the run's attempts queued, oldest first: only on a server that sends run events. */
  readonly runEvents?: readonly StudioRunEventView[];
  /**
   * Why this server holds the run's notices (it has a run events address but no credential it can use), in words a
   * person can act on. Present while the run names a webhook or has a notice still waiting, on such a server only.
   */
  readonly runEventsHeld?: string;
}

/** One run notice as a run's view shows it: never its body, the webhook or the context. */
export interface StudioRunEventView {
  readonly noticeId: string;
  readonly attempt: number;
  readonly event: "run.completed" | "run.failed" | "run.waiting";
  /** `pending` until the run events route accepts it (`sent`), refuses it for good (`rejected`) or it is too old (`expired`). */
  readonly state: "pending" | "sent" | "rejected" | "expired";
  /** The last refusal or failure code, or null. */
  readonly code: string | null;
  /** What the route said of the run's own webhook once it accepted the notice (`none`, `targeted`, `unmatched`), or null. */
  readonly webhookStatus: string | null;
}

/** Body of `POST /runs/{id}/rerun`: a policy of its own, optional breakpoints, and `webhook: null` to send the rerun's result nowhere. */
export interface StudioRerunRequest extends StudioRunPolicy {
  readonly webhook?: null;
  readonly breakpoints?: StudioBreakpoints;
}

/** Validates the policy fields of a run request body (other fields are left to the run request parser). */
export function parseStudioRunPolicy(body: Record<string, unknown>): StudioRunPolicy {
  const { multitaskStrategy, onDisconnect, afterSeconds, durability } = body;
  if (multitaskStrategy !== undefined && !(STUDIO_MULTITASK_STRATEGIES as readonly unknown[]).includes(multitaskStrategy)) {
    throw invalidRun(`multitaskStrategy must be one of ${STUDIO_MULTITASK_STRATEGIES.join(", ")}`, "multitaskStrategy");
  }
  if (onDisconnect !== undefined && onDisconnect !== "cancel" && onDisconnect !== "continue") {
    throw invalidRun("onDisconnect must be cancel or continue", "onDisconnect");
  }
  if (afterSeconds !== undefined &&
    (typeof afterSeconds !== "number" || !Number.isInteger(afterSeconds) || afterSeconds < 0 || afterSeconds > STUDIO_MAX_AFTER_SECONDS)) {
    throw invalidRun(`afterSeconds must be an integer number of seconds from 0 (no delay) to ${STUDIO_MAX_AFTER_SECONDS}`, "afterSeconds");
  }
  if (durability !== undefined && durability !== "sync" && durability !== "exit" && durability !== "async") throw invalidRun("durability must be sync, exit or async", "durability");
  return {
    ...(multitaskStrategy === undefined ? {} : { multitaskStrategy: multitaskStrategy as StudioMultitaskStrategy }),
    ...(onDisconnect === undefined ? {} : { onDisconnect: onDisconnect as StudioOnDisconnect }),
    ...(afterSeconds === undefined ? {} : { afterSeconds: afterSeconds as number }),
    ...(durability === undefined ? {} : { durability: durability as StudioDurability })
  };
}

/**
 * Validates the stream fields of a cron body, or of the run a cron firing starts (`streamMode`: a non-empty list of
 * stream modes; `streamSubgraphs` and `streamResumable`: true or false). Refuses with 400 `invalid_run`, naming the field
 * in `details.field`.
 */
export function parseStudioRunStreamOptions(body: Record<string, unknown>): StudioRunStreamOptions {
  const { streamMode, streamSubgraphs, streamResumable } = body;
  if (Object.hasOwn(body, "streamMode")) {
    const known = Array.isArray(streamMode) && streamMode.length > 0
      && streamMode.every((mode) => typeof mode === "string" && (STUDIO_STREAM_MODES as readonly string[]).includes(mode));
    if (!known) throw invalidRun(`streamMode must be a non-empty list of ${STUDIO_STREAM_MODES.join(", ")}`, "streamMode");
  }
  if (Object.hasOwn(body, "streamSubgraphs") && typeof streamSubgraphs !== "boolean") throw invalidRun("streamSubgraphs must be true or false", "streamSubgraphs");
  if (Object.hasOwn(body, "streamResumable") && typeof streamResumable !== "boolean") throw invalidRun("streamResumable must be true or false", "streamResumable");
  return {
    ...(Object.hasOwn(body, "streamMode") ? { streamMode: [...(streamMode as StudioStreamMode[])] } : {}),
    ...(Object.hasOwn(body, "streamSubgraphs") ? { streamSubgraphs: streamSubgraphs as boolean } : {}),
    ...(Object.hasOwn(body, "streamResumable") ? { streamResumable: streamResumable as boolean } : {})
  };
}

/** The `action` of `POST /runs/{id}/cancel` (default `interrupt`). */
export function parseStudioCancelAction(params: URLSearchParams): StudioCancelAction {
  for (const key of params.keys()) if (key !== "action") throw invalid(`unknown cancel parameter ${key}`, { parameter: key });
  const action = params.get("action") ?? "interrupt";
  if (!(STUDIO_CANCEL_ACTIONS as readonly string[]).includes(action)) throw invalid("action must be interrupt or rollback", { parameter: "action" });
  return action as StudioCancelAction;
}

/** The query of `POST /runs/{id}/cancel`: the `action` and, optionally, `wait`. */
export interface StudioCancelRequest { readonly action: StudioCancelAction; readonly wait?: boolean }

/**
 * Parses `action` and `wait` of `POST /runs/{id}/cancel`. `wait` is exactly `true` or `false` and is absent when not
 * given (the blocking default); `wait=false` answers 202 once the run is signalled instead of when it stops.
 */
export function parseStudioCancelRequest(params: URLSearchParams): StudioCancelRequest {
  let wait: boolean | undefined;
  const rest = new URLSearchParams();
  for (const [key, value] of params) {
    if (key !== "wait") { rest.append(key, value); continue; }
    if (value !== "true" && value !== "false") throw invalid("wait must be true or false", { parameter: "wait" });
    if (wait !== undefined) throw invalid("wait may be given once", { parameter: "wait" });
    wait = value === "true";
  }
  return { action: parseStudioCancelAction(rest), ...(wait === undefined ? {} : { wait }) };
}

export type StudioBulkCancelRequest = { readonly action: StudioCancelAction; readonly reason?: string } &
  ({ readonly runIds: readonly string[] } | { readonly threadId: string; readonly status: "pending" | "running" | "all" });
export interface StudioBulkCancelResult { readonly cancelled: readonly string[]; readonly skipped: readonly string[] }

/** Strict shared preflight: serve must authorize exactly the selector Studio will execute. */
export function parseStudioBulkCancelRequest(value: unknown): StudioBulkCancelRequest {
  const bad = (path: string, message: string): never => { throw new StudioProtocolError("invalid_request", message, 400, { path }); };
  if (!isJsonObject(value)) return bad("$", "body must be an object");
  const ids = Object.hasOwn(value, "runIds"), thread = Object.hasOwn(value, "threadId");
  if (ids === thread) return bad("$", "provide exactly one of runIds or threadId");
  for (const key of Object.keys(value)) if (!(ids ? ["runIds", "action", ...RUN_CONTROL_BODY_KEYS] : ["threadId", "status", "action", ...RUN_CONTROL_BODY_KEYS]).includes(key)) bad(`$.${key}`, "unknown field");
  const action = Object.hasOwn(value, "action") ? value.action : "interrupt";
  if (action !== "interrupt" && action !== "rollback") return bad("$.action", "action must be interrupt or rollback");
  // A reason is checked as a run control body's (a body actor is dropped: the server derives it).
  const { reason } = withPath(() => parseStudioRunControlRequest(Object.hasOwn(value, "reason") ? { reason: value.reason } : {}).request);
  const why = reason === undefined ? {} : { reason };
  if (ids) {
    if (!Array.isArray(value.runIds) || value.runIds.length < 1 || value.runIds.length > 100) return bad("$.runIds", "provide 1 to 100 distinct run ids");
    const seen = new Set<string>();
    value.runIds.forEach((id, i) => {
      if (typeof id !== "string" || id.trim() === "" || /[\uD800-\uDFFF]/u.test(id) || seen.has(id)) bad(`$.runIds[${i}]`, "run id must be well-formed Unicode, nonblank and distinct");
      seen.add(id as string);
    });
    return { runIds: [...seen], action, ...why };
  }
  if (typeof value.threadId !== "string" || value.threadId.trim() === "" || /[\uD800-\uDFFF]/u.test(value.threadId)) return bad("$.threadId", "threadId must be well-formed Unicode and nonblank");
  const status = Object.hasOwn(value, "status") ? value.status : undefined;
  if (status !== "pending" && status !== "running" && status !== "all") return bad("$.status", "status must be pending, running or all");
  return { threadId: value.threadId, status, action, ...why };
}

/** A run control body's refusal as a bulk cancel's: the same field, and the JSON path the bulk body's refusals name. */
function withPath<T>(parse: () => T): T {
  try { return parse(); } catch (error) {
    if (error instanceof StudioProtocolError && error.details?.field === "reason") throw new StudioProtocolError(error.code, error.message, error.status, { field: "reason", path: "$.reason" });
    throw error;
  }
}

/** Body of `POST /runs/{id}/rerun`: a policy for replaying a run or rebuilding a Studio chat turn. */
export function parseStudioRerunRequest(value: unknown): StudioRerunRequest {
  if (value === undefined) return {};
  // A non-finite afterSeconds (JSON `1e400` parses to Infinity) is refused by name, not as a body that is not JSON.
  if (typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, "afterSeconds")) {
    parseStudioRunPolicy({ afterSeconds: (value as Record<string, unknown>).afterSeconds });
  }
  if (!isJsonObject(value)) throw invalidRun("rerun request must be a JSON object", "body");
  const unknown = Object.keys(value).find((key) => key !== "webhook" && key !== "breakpoints" && !(STUDIO_RUN_POLICY_KEYS as readonly string[]).includes(key));
  if (unknown !== undefined) {
    throw invalidRun(`rerun request cannot set ${unknown}: a rerun keeps the run's own input, entry and thread`, unknown);
  }
  // A rerun keeps the run's own webhook; it may only drop it.
  if (value.webhook !== undefined && value.webhook !== null) throw invalidRun("a rerun keeps the original run's webhook; set webhook to null to send none.", "webhook");
  const rawBreakpoints = Object.hasOwn(value, "breakpoints") ? value.breakpoints : undefined;
  const breakpoints = rawBreakpoints === undefined ? undefined : parseStudioBreakpoints(rawBreakpoints);
  const policy = parseStudioRunPolicy(value);
  return { ...(value.webhook === null ? { webhook: null } : {}), ...(breakpoints === undefined ? {} : { breakpoints }), ...policy };
}

const STUDIO_CUSTOM_HOOK = Symbol.for("omega.studio.custom");
type StudioCustomHook = (name: string, data: JsonValue) => boolean;

/**
 * Sends `data` under `name` to the `custom` stream mode of the Studio run executing this code (in a node,
 * a tool or a model function). Outside a Studio run it does nothing and returns false. Data must be JSON.
 */
export function emitStudioCustom(name: string, data: JsonValue): boolean {
  const hook = (globalThis as unknown as Record<symbol, StudioCustomHook | undefined>)[STUDIO_CUSTOM_HOOK];
  return typeof hook === "function" ? hook(name, data) : false;
}

/** Studio's executor installs the hook `emitStudioCustom` calls (one per process). */
export function installStudioCustomHook(hook: StudioCustomHook): void {
  (globalThis as unknown as Record<symbol, StudioCustomHook | undefined>)[STUDIO_CUSTOM_HOOK] = hook;
}

const invalid = (message: string, details: Record<string, unknown>) => new StudioProtocolError("invalid_request", message, 400, details);
const invalidRun = (message: string, field: string) => new StudioProtocolError("invalid_run", message, 400, { field });

/** The longest reason a run control body takes, in characters (RUN_CONTROL_REASON_LIMIT in run-control.ts). */
const RUN_CONTROL_BODY_REASON_LIMIT = 280;
/** The fields a run control body may carry: `reason`, and `actor` / `by`, which are dropped (the server derives the actor). */
const RUN_CONTROL_BODY_KEYS: readonly string[] = ["reason", "actor", "by"];

/** A parsed run control body: the request, and whether the body named an actor the server dropped (the route logs that once). */
export interface StudioRunControlBody {
  readonly request: { readonly reason?: string };
  readonly actorIgnored: boolean;
}

/**
 * The body of `POST /studio/v1/runs/{runId}/cancel`, `/pause`, and of `/resume` without a checkpointId: absent, `{}` or
 * `{ reason }`. The reason is at most 280 printable characters on one line (the rule of runControlReasonProblem, kept here so
 * this module stays free of `@omega/core` at runtime); a blank one reads as none. A body `actor` or `by` is dropped and
 * reported in `actorIgnored`: the actor comes from the authenticated identity. Anything else is 400 `invalid_request` with
 * `details.field`.
 */
export function parseStudioRunControlRequest(value: unknown): StudioRunControlBody {
  if (value === undefined || value === null) return { request: {}, actorIgnored: false };
  if (!isJsonObject(value)) throw invalid("A run control body must be a JSON object: {} or { reason }", { field: "body" });
  const unknown = Object.keys(value).find((key) => !RUN_CONTROL_BODY_KEYS.includes(key));
  if (unknown !== undefined) throw invalid(`A run control body takes only reason; ${unknown} is not a field`, { field: unknown });
  const actorIgnored = Object.hasOwn(value, "actor") || Object.hasOwn(value, "by");
  const reason = Object.hasOwn(value, "reason") ? value.reason : undefined;
  if (reason === undefined) return { request: {}, actorIgnored };
  if (typeof reason !== "string") throw invalid("reason must be a string", { field: "reason" });
  if ([...reason].length > RUN_CONTROL_BODY_REASON_LIMIT) throw invalid(`reason must be at most ${RUN_CONTROL_BODY_REASON_LIMIT} characters`, { field: "reason" });
  if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(reason)) throw invalid("reason must be printable text on one line", { field: "reason" });
  return { request: reason.trim() === "" ? {} : { reason }, actorIgnored };
}

/**
 * Whether a `POST /studio/v1/runs/{runId}/resume` body is a run control body (absent, `{}`, or only `reason`, `actor`, `by`)
 * rather than a decision resume, which names its `checkpointId`.
 */
export function isStudioRunControlBody(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  return isJsonObject(value) && Object.keys(value).every((key) => RUN_CONTROL_BODY_KEYS.includes(key));
}

/** `POST /studio/v1/runs/cancel`: the cancelled and skipped ids, plus the bulk cancel's run control record. */
export type StudioBulkCancelControlResult = StudioBulkCancelResult & { readonly control: import("./run-control.js").RunControlRecord };
/** A run control route's answer (`cancelRun`, `pauseRun`, a control `resumeRun`): the run view plus the record under `control`. */
export type StudioRunControlAnswer = import("./thread.js").StudioRunView & {
  readonly control: import("./run-control.js").StudioRunControl & import("./run-control.js").RunControlRecord;
};
