// Threads and the versioned run requests: one concern. A thread groups the runs of one entry. Its status and
// state are never stored: they are derived from its runs (its status by `studioShownThread`, shown-status.ts).
// A stateful run belongs to a thread; a stateless run belongs to none and creates no thread.

import { refuseProviderFileId } from "./provider-file-id.js";
import { refuseMcpServers } from "./mcp-refusal.js";
import { filterBoundsError, filterWithinBounds } from "./filter-bounds.js";
import { StudioProtocolError } from "./errors.js";
import { isJsonObject, type JsonObject, type JsonValue } from "./json.js";
import { STUDIO_ENTRY_ID_PATTERN } from "./manifest.js";
import type { StudioAskOutcome } from "./calls.js";
import type { StudioChatPosition } from "./chat.js";
import type { RunOutputFile } from "@omega/core/run-output-files";
import type { StudioInterrupt } from "./interrupt.js";
import type { StudioRunLineage, StudioRunRelation } from "./fork.js";
import type { RunRecordV1 } from "./run-record.js";
import type { StudioRunSteer } from "./run-steer.js";
import { parseStudioRunRequest, type StudioRun, type StudioRunRequest, type StudioRunStatus } from "./run.js";
import {
  parseStudioRunPolicy, parseStudioRunStreamOptions, STUDIO_RUN_POLICY_KEYS, STUDIO_RUN_STREAM_KEYS, type StudioRunPolicy, type StudioRunPolicyView, type StudioRunStreamOptions
} from "./stream-modes.js";
import { parseStudioPresetRef, type StudioPresetRef, type StudioRunPreset } from "./presets.js";
import { parseStudioRunWebhook, type StudioWebhookContext } from "./webhook.js";
import {
  parseStudioReasoningEffort, parseStudioRunModel, parseStudioSubagentModelRequest, type StudioReasoningEffort, type StudioRunSubagentModel,
  type StudioSubagentModelPolicy
} from "./run-model.js";
export {
  STUDIO_REASONING_EFFORTS, STUDIO_REASONING_EFFORT_METADATA_KEY, parseStudioReasoningEffort, studioReasoningEffortOf, type StudioReasoningEffort
} from "./run-model.js";
export {
  STUDIO_SUBAGENT_MODEL_IDS_MAX, STUDIO_SUBAGENT_MODEL_METADATA_KEY, STUDIO_SUBAGENT_MODEL_POLICY_MODES, parseStudioSubagentModelId,
  parseStudioSubagentModelPolicy, studioSubagentModelOf, type StudioRunSubagentModel, type StudioSubagentModelPolicy
} from "./run-model.js";
import { isStudioThreadId } from "./thread-id.js";
import { parseStudioRunProjectRef } from "./project.js";

export { isStudioThreadId };

/**
 * Derived from the thread's runs as every view shows them (`studioShownThread`, shown-status.ts): `busy` while one of
 * them executes; else `waiting` while one waits for a person's decision (an approval, an answer, or a tool call);
 * the latest effective LangGraph bridge checkpoint's native interrupt instead shows `interrupted` while its run
 * remains `waiting` (older native waits are superseded, but outstanding approvals still take precedence);
 * else from the newest run: `paused` (at a breakpoint), `interrupted` (its process stopped mid-run; Continue finishes
 * it), `error` (failed) or `idle` (none yet, succeeded or cancelled).
 */
export type StudioThreadStatus = "idle" | "busy" | "waiting" | "paused" | "interrupted" | "error";
/**
 * The response header that names a run's thread. A start that waits for its run sends it, with `Content-Location`
 * (the run), as soon as the run exists, before the body that is sent when the run stops; a stateless run sends none.
 */
export const STUDIO_THREAD_HEADER = "studio-thread-id";
export const STUDIO_THREAD_STATUSES: readonly StudioThreadStatus[] = ["idle", "busy", "waiting", "paused", "interrupted", "error"];

/** One run of a thread as its status is derived from it: the two records every view reads. */
export interface StudioThreadRun {
  readonly id: string;
  /** Its status in Studio's run index (`running` while a tool call of it waits for a person). */
  readonly status: StudioRunStatus;
  /** Whether a tool call of it waits for a person's decision (a pending `tool` interrupt, as clients see it). */
  readonly toolCallWaiting: boolean;
  /** Selected LangGraph bridge checkpoint: true for a native wait, false for a checkpoint without one; absent without bridge evidence. */
  readonly nativeInterrupt?: boolean;
  /** Creation time of that checkpoint; supersession follows checkpoint advancement, not run admission order. */
  readonly bridgeCheckpointAt?: string;
  /** The run it was forked, replayed or copied from (absent on a run started from its entry): the rail's run tree. */
  readonly parentRunId?: string;
  readonly relation?: StudioRunRelation;
  /** Where its message stands in the thread's chat: messages with one `after` are versions of one turn. Absent on a run that is no chat turn, and from an older server. */
  readonly chat?: StudioChatPosition;
}

export type StudioThreadTtl = { readonly strategy: "delete"; readonly ttlMinutes: number };

export interface StudioThread {
  readonly ttl?: StudioThreadTtl;
  readonly id: string;
  /** The entry every run on this thread runs; null until the first run binds it. */
  readonly entryId: string | null;
  readonly name: string;
  readonly metadata: JsonObject;
  /** Default for the next run; null uses the preset/agent. Optional for older servers. */
  readonly model?: string | null;
  /** As every view shows it: always `studioShownThread(runs).status` (a run waiting on a tool call is waiting). */
  readonly status: StudioThreadStatus;
  /** Its runs, oldest first, as read with `status`: a client adds the tool calls it sees waiting since. */
  readonly runs: readonly StudioThreadRun[];
  readonly runCount: number;
  readonly lastRunId: string | null;
  readonly lastRunStatus: StudioRunStatus | null;
  readonly createdAt: string;
  /** The later of the thread's own last change and its newest run's last change. */
  readonly updatedAt: string;
  /** Present on a listed thread when the list named `extract`: each alias's value in the thread's state values, or null. */
  readonly extracted?: StudioThreadExtracted;
  /** Only when a list's `select` names it: the thread's current state values (as getThreadState shows them); null before any run. */
  readonly values?: JsonObject | null;
  /** Only when a list's `select` names it: the thread's pending interrupts; empty when none. */
  readonly interrupts?: readonly StudioInterrupt[];
}

/** A listed thread's `extract` results: each alias's value at its path in the thread's state values, null when absent. */
export type StudioThreadExtracted = Readonly<Record<string, JsonValue | null>>;

/** The body of POST /studio/v1/threads/count: listThreads' filters only (no sort, order, limit or offset). */
export interface StudioThreadCountRequest {
  /** Case-insensitive match on the thread's id, name and metadata text. */
  readonly search?: string;
  /** Only this entry's threads. */
  readonly entry?: string;
  /** One status, or a list of statuses: the threads in any of them. */
  readonly status?: StudioThreadStatus | readonly StudioThreadStatus[];
  /** Every key must be in the thread's metadata with a value that contains this one: a nested object matches partially, and an array matches when every element is contained. */
  readonly metadata?: JsonObject;
  /** Only these threads (1–100 thread ids), intersected with every other filter and scope, as listThreads' `ids`. Unknown ids are absent. */
  readonly ids?: readonly string[];
  /** The thread's state values must contain this, as listThreads' `values`: a nested object matches partially, and a list holds each wanted item. */
  readonly values?: JsonObject;
}

/** The answer of POST /studio/v1/threads/count. */
export interface StudioThreadCount {
  /** Threads listThreads returns across all pages for the same filters. */
  readonly count: number;
}

export interface StudioThreadList {
  /** Every field of each thread; a query with `select` answers a {@link StudioThreadSelectedList} instead. */
  readonly threads: readonly StudioThread[];
  /** Threads matching the filters, before `limit` and `offset`. */
  readonly total: number;
  /** The `offset` of the next page, or null on the last one. */
  readonly nextOffset: number | null;
}

/** A thread under a list's `select`: `id` and only the selected fields. */
export type StudioThreadSelected = Pick<StudioThread, "id"> & Partial<StudioThread>;

/** `GET /studio/v1/threads` with `select`: the same page, total and paging, with projected threads. */
export interface StudioThreadSelectedList extends Omit<StudioThreadList, "threads"> {
  readonly threads: readonly StudioThreadSelected[];
}

export interface StudioThreadCreateRequest {
  /** Caller-selected id: 1–128 ASCII letters, digits, underscores, colons, dots or dashes; not a leading dot or dash. */
  readonly threadId?: string;
  /** Defaults to raise. Requires threadId; do_nothing returns a visible existing thread unchanged. */
  readonly ifExists?: "raise" | "do_nothing";
  readonly ttl?: StudioThreadTtl;
  readonly entryId?: string;
  readonly name?: string;
  readonly metadata?: JsonObject;
  readonly model?: string | null;
}

/** Rename, replace metadata, or change the model for the next run of a thread. */
export interface StudioThreadUpdateRequest {
  readonly ttl?: StudioThreadTtl | null;
  readonly name?: string;
  readonly metadata?: JsonObject;
  /** With `metadata`: merge its keys into the stored metadata (a null value is kept as null) instead of replacing it. */
  readonly merge?: boolean;
  readonly model?: string | null;
}

/** How a thread list is ordered. `id` and `status` order ascending by default, like `name`; the others newest first. */
export type StudioThreadSort = "updatedAt" | "createdAt" | "name" | "id" | "status";

/** A top-level field of a {@link StudioThread} that a thread list's `select` can name. */
export type StudioThreadField = keyof StudioThread;
/** Every field a thread list's `select` accepts. `id` is returned whether or not it is named. */
export const STUDIO_THREAD_FIELDS: readonly StudioThreadField[] = [
  "id", "entryId", "name", "metadata", "model", "status", "runs", "runCount", "lastRunId", "lastRunStatus", "createdAt", "updatedAt", "ttl", "extracted", "values", "interrupts"
];
/** Most thread ids one list's `ids` may name. */
export const STUDIO_THREAD_IDS_LIMIT = 100;
/** Most aliases one list's `extract` may name. */
export const STUDIO_THREAD_EXTRACT_LIMIT = 10;
/** Most threads one `values` filter reads the state of: more candidates after every other filter are refused (400 values_scan_too_large). */
export const STUDIO_THREAD_VALUES_SCAN_LIMIT = 1000;

/** One `extract` entry: the alias it is returned under and its path, split on dots, into the thread's state values. */
export interface StudioThreadExtract {
  readonly alias: string;
  readonly path: readonly string[];
}

/** `GET /studio/v1/threads` query: free-text search, filters, sort and a page. */
export interface StudioThreadQuery {
  /** Case-insensitive match on the thread's id, name and metadata text. */
  readonly search?: string;
  readonly entryId?: string;
  readonly status?: StudioThreadStatus;
  /** Only threads in any of these statuses (`status=interrupted,paused` or a repeated `status`); a single status stays `status`. */
  readonly statuses?: readonly StudioThreadStatus[];
  /** Every key must be in the thread's metadata with a value that contains this one (`metadata={"team":"a"}` in the query): a nested object matches partially (`{"user":{"id":"x"}}` matches `{"user":{"id":"x","name":"y"}}`), and an array matches when every element is contained by some stored element. */
  readonly metadata?: JsonObject;
  /** Only these threads (`ids=a,b`, 1–100 distinct ids), intersected with every other filter and scope. Unknown ids are absent. */
  readonly ids?: readonly string[];
  /** Only threads with at least one run that used this preset (`preset=<presetId>`); the preset need not still exist. */
  readonly preset?: string;
  /** Return only these top-level fields of each thread (`select=name,status`), always with `id`. Total and paging are unchanged. */
  readonly select?: readonly StudioThreadField[];
  /** The thread's state values must contain this (`values={"topic":"a"}`): a nested object matches partially, and a list holds each wanted item; a thread with no run has values {}. */
  readonly values?: JsonObject;
  /** Each page thread gets `extracted` with these aliases' values (`extract={"topic":"topic","first":"items.0"}`). */
  readonly extract?: readonly StudioThreadExtract[];
  readonly sort: StudioThreadSort;
  readonly order: "asc" | "desc";
  readonly limit: number;
  readonly offset: number;
}

export interface StudioThreadDeleted {
  readonly threadId: string;
  /** Runs deleted with the thread. */
  readonly deletedRunIds: readonly string[];
  /** Runs whose records live in a store Studio cannot delete from; they stay, without the thread. */
  readonly keptRunIds: readonly string[];
  /** Only when eraseTranscript was asked: how many saved harness transcripts were erased. */
  readonly transcriptsErased?: number;
}

/** `DELETE /threads/{threadId}` options. */
export interface StudioThreadDeleteOptions {
  /** Also erase the agent's saved transcript (Omega Agents threads only). */
  readonly eraseTranscript?: boolean;
}

/** A run as `/studio/v1` reports it: Studio's run view with the thread and entry it was started on. */
/**
 * What a run was started with that Studio keeps and shows: the caller's `metadata` as the first start sent it, without the keys the
 * server owns (the same projection a thread's history shows), and the workflow `input` the run executes with.
 */
export interface StudioRunRequestView {
  readonly metadata?: JsonObject;
  readonly input?: JsonValue;
}

/**
 * The schedule that started a run, as it was when the run started: its id, entry, cron expression and timezone, the firing time
 * it was started for (absent for a Run now), `runNow` for a run started by the schedule's Run now (not a scheduled firing), and
 * `deleted` when the schedule has been deleted since (worked out at each read of the run).
 */
export interface StudioRunStarterSchedule {
  readonly id: string;
  readonly entry: string;
  readonly cron: string;
  readonly timezone: string;
  readonly scheduledAt?: string;
  readonly runNow?: true;
  readonly deleted?: true;
}

/**
 * Who started a run, stamped once when it starts: a `person` (a Studio page's chat or Graph, `via` says which; `name` under
 * omega serve), an `api` client (`name` is the key's name under omega serve), a `schedule`, or `unknown`. `userId` is the userId
 * the request sent and `hasMetadata` says it sent metadata (read it with `?include=request`): both are as the caller sent them,
 * and Studio does not check them. Absent for a run started before Studio kept it, and for a fork or a Run again (see lineage).
 */
export interface StudioRunStarter {
  readonly kind: "person" | "api" | "schedule" | "unknown";
  readonly name?: string;
  readonly via?: "chat" | "graph" | "retry" | "edit";
  readonly userId?: string;
  /** The channel's display name (`Slack`) whose user sent the message, on an `api` stamp the serve's channel client wrote; `name` is that user. */
  readonly channel?: string;
  readonly hasMetadata?: true;
  readonly schedule?: StudioRunStarterSchedule;
}

/** A finished ask tool call from the inspected run's event log. */
export interface StudioRunAskCall {
  readonly callId: string;
  readonly toolName: "ask_agent" | "ask_agent_result";
  /** The recorded outcome, with an asked run link when the server kept the child separately. */
  readonly ask: StudioAskOutcome;
  /** Local lane: the recorded handle of an open ask_agent call when the result does not supply it. */
  readonly askId?: string;
  /** Bounded result from the content lane; absent on the off lane. */
  readonly result?: JsonObject;
}

/** A sending call awaiting its outcome in a running run. */
export interface StudioRunPendingAsk {
  readonly callId: string;
  /** The asked agent and child run, if the server has a matching child record. */
  readonly agentId: string | null;
  readonly runId: string | null;
}

/** The run and sending tool call that asked this agent to run. */
export interface StudioAskedBy {
  /** The asking workflow run, or the direct asked run for a nested agent ask. */
  readonly runId: string;
  readonly callId: string;
  readonly agentId: string;
  readonly agentName?: string;
  /** The masked question on the local content lane, if the record kept it. */
  readonly question?: string;
}

/** One file of a run's final output, as `StudioRunView.files` lists it. */
export type StudioRunFile = RunOutputFile;

/** A run as Studio returns it: the run record plus its thread and entry ids, selected model, policy, preset, lineage and, on request, the start request. */
export interface StudioRunView extends StudioRun {
  readonly askedBy?: StudioAskedBy;
  readonly threadId: string | null;
  readonly entryId: string | null;
  /** Finished asks from this run, including during execution. Absent when there are no recorded ask outcomes. */
  readonly askCalls?: readonly StudioRunAskCall[];
  /** Started sending calls awaiting their outcomes in the active execution, if any. */
  readonly pendingAsks?: readonly StudioRunPendingAsk[];
  /** Steers sent to this run or its asked runs, in chronological order. Absent when none were sent. */
  readonly steers?: readonly StudioRunSteer[];
  /** Frozen selection; absent for historical runs and entries without one changeable agent. */
  readonly model?: { readonly requested?: string; readonly effective: string; readonly source: "run" | "thread" | "preset" | "agent" };
  /** The policy the run was started with (absent for runs started before Studio kept one). */
  readonly policy?: StudioRunPolicyView;
  /** The run preset the run used (presets.ts); absent for a run of the entry as written. */
  readonly preset?: StudioRunPreset;
  /** The incarnation of that preset when the run started (`StudioPreset.incarnation`); absent on a run recorded before presets had one. */
  readonly presetIncarnation?: string;
  /** Where it came from, when it was forked, replayed or copied from another run. */
  readonly lineage?: StudioRunLineage;
  /** What the run was started with (see StudioRunRequestView): only `GET /studio/v1/runs/{runId}?include=request` carries it, and only for a run Studio keeps a request for. */
  readonly request?: StudioRunRequestView;
  /** Who started the run (see StudioRunStarter); absent for a run Studio has no stamp for. */
  readonly startedBy?: StudioRunStarter;
  /** The one run record (run-record.ts) every surface renders; the run routes and run start answers carry it. */
  readonly runRecord?: RunRecordV1;
  /** The subagent model policy the run was started with, and the model its subagents run on when known; absent when the run had none. */
  readonly subagentModel?: StudioRunSubagentModel;
  /** The files of the run's final output, read with `GET /studio/v1/runs/{runId}/files/{index}`. Listed only when the run's status is `succeeded`; an empty list otherwise (a running, queued, waiting, paused, interrupted, failed, refused or cancelled run lists none), the same runs a channel reply sends files for. */
  readonly files?: readonly StudioRunFile[];
  /** How many url-only file parts of the output were left out of `files` because their scheme is not https; present only when above 0. */
  readonly filesDroppedUrls?: number;
}

export interface StudioRunListItem {
  readonly id: string;
  readonly workflowId: string;
  /** The trace id `GET /studio/v1/runs/{id}` reports for the run; empty while it is queued. */
  readonly traceId: string;
  readonly status: StudioRunStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastCheckpointId: string | null;
  readonly threadId: string | null;
  readonly entryId: string | null;
  /** The id and display name of the agent in a native agent entry run. */
  readonly agent?: { readonly id: string; readonly name: string };
  /** The id of the tracing project the run was recorded into; null when it has none, or the caller's scope does not cover it. */
  readonly project: string | null;
  /**
   * The tracing project the run was recorded into, present while that deleted project can still be restored (10 minutes) and the
   * caller's scope covers it; `project` is null then. After the window the project is removed and the run carries neither.
   */
  readonly deletedProject?: { readonly id: string; readonly name: string };
  /** Who started the run (see StudioRunStarter); absent for a run Studio has no stamp for. */
  readonly startedBy?: StudioRunStarter;
  /** The run's record (run-record.ts): the same one its detail carries. */
  readonly runRecord?: RunRecordV1;
}

/** Runs, newest first, filtered and paged within the caller's authorization scope. */
export interface StudioRunListPage {
  readonly runs: readonly StudioRunListItem[];
  /** Matching authorized runs before offset and limit. */
  readonly total: number;
  /** Offset of the next page, or null when there are no more matching runs. */
  readonly nextOffset: number | null;
}

/** The longest checkpoint id a run request names, in code points (JSON Schema maxLength counts code points). */
export const STUDIO_CHECKPOINT_ID_MAX = 200;

/** A versioned run request: a stateless run names its entry (default: the project's default entry). It names no stream fields. */
export interface StudioEntryRunRequest extends StudioRunRequest, StudioRunPolicy {
  readonly entry?: string;
  /** A tracing project to record the run into: its id or exact name. Unknown is 404 project_not_found and nothing starts. Never reaches the run. */
  readonly project?: string;
  /**
   * Native workflow threads only: start a fresh pass with the latest checkpoint's node outputs in
   * metadata.threadState = { runId, checkpointId, values }. Nodes read this namespace explicitly; input
   * and execution history are not merged or resumed. Snapshot at admission, except busy enqueue captures
   * the predecessor at dispatch. Empty threads use null source ids and {}; missing node state is invalid_run
   * (a dispatch failure for busy enqueue). Interrupt/rollback seed after cancelling/removing the active turn.
   * Replaces caller metadata.threadState only when true. Absent/false keeps today's session-only behavior.
   */
  readonly fromThreadState?: boolean;
  /**
   * Thread runs only (LangGraph `checkpoint_id`): start the run from a checkpoint of THIS thread. The thread's own
   * head checkpoint is a no-op (the request is exactly the same without it). An earlier one seeds
   * metadata.threadState = { runId, checkpointId, values } from that checkpoint (a native thread with a new input);
   * `fromThreadState: false` together with an earlier one is refused (400) by the server. An id that is not in this thread's runs is 404
   * checkpoint_not_found, whichever thread holds it. A stateless run refuses it.
   */
  readonly checkpointId?: string;
  /**
   * Thread runs only (LangGraph `if_not_exists`). `reject` (the default) answers 404 for an unknown thread; `create`
   * creates it with exactly the path's id, as createThread would, and starts the run on it: both or neither. An
   * existing thread is used unchanged either way. A stateless run refuses `create`.
   */
  readonly ifNotExists?: "create" | "reject";
  /**
   * Stateless runs only (LangGraph `on_completion`). `delete` (the default) is today's stateless run: it has no thread.
   * `keep` starts the run on a new thread created for it, owned as createThread would make it, and the run view carries
   * its `threadId`, so the caller reads the run's state and history later. A thread run refuses `keep`.
   */
  readonly onCompletion?: "delete" | "keep";
  readonly model?: string;
  /**
   * The run's reasoning effort (low, medium or high), sent as its `modelSettings.reasoningEffort`: it overrides the
   * agent's and the provider's. Absent sends nothing.
   */
  readonly reasoningEffort?: StudioReasoningEffort;
  /**
   * How the run's subagents (agents run as tools, and their own subagents) choose their model: `inherit` runs them on
   * the model of the agent that starts them, `fixed` on `subagentModelId`, `allowed-list` on `subagentModelId` (or the
   * parent's model) when it is one of `modelIds`. A malformed policy is refused before admission with HTTP 400
   * `subagent_model_invalid`, with `details.field` set to `subagentModelPolicy`.
   */
  readonly subagentModelPolicy?: StudioSubagentModelPolicy;
  /**
   * The model the run's subagents run on (the same syntax as `model`). Without `subagentModelPolicy` it is a fixed policy;
   * `fixed` requires it, `inherit` refuses it, and `allowed-list` requires it for entries without a single
   * changeable agent. A malformed id or invalid pairing returns HTTP 400 `subagent_model_invalid` with
   * `details.field` set to `subagentModelId`.
   */
  readonly subagentModelId?: string;
  /** A run preset of the entry (presets.ts); null runs the entry as written; absent uses the entry's default preset. */
  readonly preset?: StudioPresetRef | null;
  /**
   * Where the run's result is sent (webhook.ts): a webhook endpoint id or an https address. A server that sends no run
   * events refuses a run that names one. Never shown in a run's view.
   */
  readonly webhook?: string | null;
  /** Sent with the run's events as the notice's `webhook_context` (webhook.ts); never shown in a run's view. */
  readonly webhookContext?: StudioWebhookContext | null;
}

const NAME_LIMIT = 200;
const PAGE_LIMIT = 200;
const SORTS: readonly StudioThreadSort[] = ["updatedAt", "createdAt", "name", "id", "status"];

const invalid = (message: string, details?: Record<string, unknown>) => new StudioProtocolError("invalid_request", message, 400, details);

export function parseStudioThreadCreate(value: unknown): StudioThreadCreateRequest {
  refuseProviderFileId(value);
  const body = objectBody(value, "thread request", ["entryId", "name", "metadata", "model", "ttl", "threadId", "ifExists"]);
  if (Object.hasOwn(body, "threadId") && !isStudioThreadId(body.threadId))
    throw invalid("threadId must be 1–128 ASCII id characters, without a leading dot or dash", { field: "threadId" });
  if (Object.hasOwn(body, "ifExists") && (!Object.hasOwn(body, "threadId") || (body.ifExists !== "raise" && body.ifExists !== "do_nothing")))
    throw invalid("ifExists requires threadId and must be raise or do_nothing", { field: "ifExists" });
  if (body.entryId !== undefined) parseEntryId(body.entryId, "entryId");
  if (body.name !== undefined) parseName(body.name);
  if (body.metadata !== undefined) parseMetadata(body.metadata);
  if (body.model !== null) parseStudioRunModel(body.model);
  if (Object.hasOwn(body, "ttl")) parseThreadTtl(body.ttl);
  return body as StudioThreadCreateRequest;
}

export function parseStudioThreadUpdate(value: unknown): StudioThreadUpdateRequest {
  refuseProviderFileId(value);
  const body = objectBody(value, "thread update", ["name", "metadata", "merge", "model", "ttl"]);
  if (body.name === undefined && body.metadata === undefined && body.model === undefined && !Object.hasOwn(body, "ttl")) {
    throw invalid("thread update needs a name, metadata, model or ttl");
  }
  if (body.name !== undefined) parseName(body.name);
  if (body.metadata !== undefined) parseMetadata(body.metadata);
  if (body.merge !== undefined && (typeof body.merge !== "boolean" || body.metadata === undefined))
    throw invalid("merge must be a boolean and needs metadata", { field: "merge" });
  if (body.model !== null) parseStudioRunModel(body.model);
  if (Object.hasOwn(body, "ttl") && body.ttl !== null) parseThreadTtl(body.ttl);
  return body as StudioThreadUpdateRequest;
}

function parseThreadTtl(value: unknown): void {
  const ttl = objectBody(value, "ttl", ["strategy", "ttlMinutes"]);
  if (ttl.strategy !== "delete" || typeof ttl.ttlMinutes !== "number" || !Number.isInteger(ttl.ttlMinutes) || ttl.ttlMinutes < 1 || ttl.ttlMinutes > 525600)
    throw invalid("ttl needs strategy delete and integer ttlMinutes from 1 to 525600");
}

/**
 * Where a run request comes from, for its stream fields (`streamMode`, `streamSubgraphs`, `streamResumable`). They are
 * taken only on the run a cron firing starts (`"cron"`), which records them from the cron's stored body. A run started
 * directly reads its stream from the stream's own query, so its body may not name them; on a run stream (`"stream"`)
 * the refusal says so.
 */
export interface StudioEntryRunRequestOptions {
  /** `"cron"`: the run a cron firing starts, which takes them. `"stream"`: a run stream, whose refusal names its query. */
  readonly streamFields?: "cron" | "stream";
}

/**
 * The run request of a cron firing: a run request that also names the stream fields the cron recorded. Only the run a cron
 * firing starts takes them; a run started directly reads its stream from the stream's own query.
 */
export interface StudioCronRunRequest extends StudioEntryRunRequest, StudioRunStreamOptions {}

/** A run request plus an optional `entry`. On a thread the entry must be the thread's own. */
export function parseStudioEntryRunRequest(value: unknown, options: StudioEntryRunRequestOptions & { readonly streamFields: "cron" }): StudioCronRunRequest;
export function parseStudioEntryRunRequest(value: unknown, options?: StudioEntryRunRequestOptions): StudioEntryRunRequest;
export function parseStudioEntryRunRequest(value: unknown, options: StudioEntryRunRequestOptions = {}): StudioCronRunRequest {
  refuseProviderFileId(value);
  refuseMcpServers(value);
  // A non-finite afterSeconds (JSON `1e400` parses to Infinity) is refused by name, not as a body that is not JSON.
  if (typeof value === "object" && value !== null && !Array.isArray(value) && Object.hasOwn(value, "afterSeconds")) {
    parseStudioRunPolicy({ afterSeconds: (value as Record<string, unknown>).afterSeconds });
  }
  if (!isJsonObject(value)) throw new StudioProtocolError("invalid_run", "run request must be a JSON object");
  const { entry, preset: presetValue, ...rest } = value;
  if (entry !== undefined) parseEntryId(entry, "entry");
  const project = Object.hasOwn(rest, "project") ? parseStudioRunProjectRef(rest.project) : undefined;
  const cron = options.streamFields === "cron";
  const unknown = Object.keys(rest).find((key) => !RUN_REQUEST_KEYS.has(key) && !(cron && (STUDIO_RUN_STREAM_KEYS as readonly string[]).includes(key)));
  if (unknown !== undefined) {
    const streamField = (STUDIO_RUN_STREAM_KEYS as readonly string[]).includes(unknown);
    throw new StudioProtocolError("invalid_run", streamField && options.streamFields === "stream"
      ? `run request has no field ${unknown}: a run stream reads its modes from its query (?streamMode=values,updates&subgraphs=false), not the request body`
      : `run request has no field ${unknown}`, 400, { field: unknown });
  }
  const fromThreadState = Object.hasOwn(rest, "fromThreadState") ? rest.fromThreadState : undefined;
  if (fromThreadState !== undefined && typeof fromThreadState !== "boolean") {
    throw new StudioProtocolError("invalid_run", "fromThreadState must be a boolean", 400, { field: "fromThreadState" });
  }
  if (Object.hasOwn(rest, "checkpointId")) {
    const id = rest.checkpointId;
    if (typeof id !== "string" || id === "" || [...id].length > STUDIO_CHECKPOINT_ID_MAX) {
      throw new StudioProtocolError("invalid_run", `checkpointId must be 1 to ${STUDIO_CHECKPOINT_ID_MAX} characters`, 400, { field: "checkpointId" });
    }
  }
  if (Object.hasOwn(rest, "ifNotExists") && rest.ifNotExists !== "create" && rest.ifNotExists !== "reject") {
    throw new StudioProtocolError("invalid_run", "ifNotExists must be create or reject", 400, { field: "ifNotExists" });
  }
  if (Object.hasOwn(rest, "onCompletion") && rest.onCompletion !== "delete" && rest.onCompletion !== "keep") {
    throw new StudioProtocolError("invalid_run", "onCompletion must be delete or keep", 400, { field: "onCompletion" });
  }
  const request = parseStudioRunRequest(rest);
  parseStudioRunModel(rest.model);
  parseStudioReasoningEffort(rest.reasoningEffort);
  const { policy: subagentModelPolicy } = parseStudioSubagentModelRequest(Object.hasOwn(rest, "subagentModelPolicy") ? rest.subagentModelPolicy : undefined,
    Object.hasOwn(rest, "subagentModelId") ? rest.subagentModelId : undefined);
  parseStudioRunPolicy(rest);
  if (cron) parseStudioRunStreamOptions(rest);
  parseStudioRunWebhook(rest);
  const preset = parseStudioPresetRef(presetValue);
  const withSubagentModel = subagentModelPolicy === undefined ? request : { ...request, subagentModelPolicy };
  const withEntry = entry === undefined ? withSubagentModel : { ...withSubagentModel, entry: entry as string };
  const withProject = project === undefined ? withEntry : { ...withEntry, project };
  return preset === undefined ? withProject : { ...withProject, preset };
}

const RUN_REQUEST_KEYS = new Set([
  "input", "model", "reasoningEffort", "subagentModelPolicy", "subagentModelId", "breakpoints", "metadata", "sessionId", "userId", "workspaceId", "fromThreadState", "checkpointId", "ifNotExists", "onCompletion", ...STUDIO_RUN_POLICY_KEYS, "webhook", "webhookContext", "project"
]);

/** Parses the thread list query string; unknown parameters are refused so a typo never silently widens a list. */
export function parseStudioThreadQuery(params: URLSearchParams): StudioThreadQuery {
  const known = new Set(["search", "entry", "status", "metadata", "ids", "preset", "select", "values", "extract", "sort", "order", "limit", "offset"]);
  for (const key of params.keys()) if (!known.has(key)) throw invalid(`unknown thread list parameter ${key}`, { parameter: key });
  const search = params.get("search") ?? undefined;
  const entry = params.get("entry") ?? undefined;
  if (entry !== undefined) parseEntryId(entry, "entry");
  const listed = listParameter(params, "status");
  if (listed?.some((item) => !(STUDIO_THREAD_STATUSES as readonly string[]).includes(item))) {
    throw invalid(`status must be one of ${STUDIO_THREAD_STATUSES.join(", ")}, or a comma-separated list of them`, { parameter: "status" });
  }
  const status = listed?.length === 1 ? listed[0] : undefined;
  const statuses = listed !== undefined && listed.length > 1 ? [...new Set(listed)] as StudioThreadStatus[] : undefined;
  let metadata: JsonObject | undefined;
  const rawMetadata = params.get("metadata");
  if (rawMetadata !== null) {
    let parsed: unknown;
    try { parsed = JSON.parse(rawMetadata); } catch { throw invalid("metadata must be a JSON object", { parameter: "metadata" }); }
    if (!filterWithinBounds(parsed)) throw filterBoundsError("metadata", { parameter: "metadata", field: "metadata" });
    metadata = parseMetadata(parsed);
  }
  const preset = params.get("preset") ?? undefined;
  if (preset !== undefined && (preset.trim() === "" || preset.length > 200)) throw invalid("preset must be a preset id", { parameter: "preset" });
  if (params.getAll("preset").length > 1) throw invalid("preset names one preset id", { parameter: "preset" });
  const ids = listParameter(params, "ids"), select = listParameter(params, "select");
  if (ids !== undefined && (ids.length > STUDIO_THREAD_IDS_LIMIT || ids.some((id) => !isStudioThreadId(id))))
    throw invalid(`ids must name 1 to ${STUDIO_THREAD_IDS_LIMIT} thread ids`, { parameter: "ids", field: "ids" });
  const unknownField = select?.find((field) => !(STUDIO_THREAD_FIELDS as readonly string[]).includes(field));
  if (unknownField !== undefined) throw invalid(`select has no thread field ${unknownField}`, { parameter: "select", field: "select" });
  const values = jsonParameter(params, "values", "values must be a JSON object");
  const rawExtract = jsonParameter(params, "extract", EXTRACT_RULE);
  const extract = rawExtract === undefined ? undefined : parseExtract(rawExtract);
  const sort = params.get("sort") ?? "updatedAt";
  if (!(SORTS as readonly string[]).includes(sort)) throw invalid(`sort must be one of ${SORTS.join(", ")}`, { parameter: "sort" });
  const order = params.get("order") ?? (sort === "name" || sort === "id" || sort === "status" ? "asc" : "desc");
  if (order !== "asc" && order !== "desc") throw invalid("order must be asc or desc", { parameter: "order" });
  return {
    ...(search === undefined || search.trim() === "" ? {} : { search: search.trim() }),
    ...(entry === undefined ? {} : { entryId: entry }),
    ...(status === undefined ? {} : { status: status as StudioThreadStatus }),
    ...(statuses === undefined ? {} : { statuses }),
    ...(metadata === undefined ? {} : { metadata }),
    ...(ids === undefined ? {} : { ids }),
    ...(preset === undefined ? {} : { preset }),
    ...(select === undefined ? {} : { select: select as StudioThreadField[] }),
    ...(values === undefined ? {} : { values }),
    ...(extract === undefined ? {} : { extract }),
    sort: sort as StudioThreadSort, order,
    limit: pageNumber(params.get("limit"), "limit", 50, 1, PAGE_LIMIT),
    offset: pageNumber(params.get("offset"), "offset", 0, 0, Number.MAX_SAFE_INTEGER)
  };
}

const COUNT_FILTERS = ["search", "entry", "status", "metadata", "ids", "values"];

/** Parses a thread count body through the list query parser, so the two never disagree on a filter. A list-only or unknown
 * field is refused (details.field names it) so a caller never mistakes a page size for a filter. */
export function parseStudioThreadCount(value: unknown): Omit<StudioThreadQuery, "sort" | "order" | "limit" | "offset"> {
  // A shallow check: the filters inside are bounded before anything walks them (a deep body would overflow isJsonObject).
  if (typeof value !== "object" || value === null || Array.isArray(value) || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) {
    throw invalid("thread count must be a JSON object");
  }
  const params = new URLSearchParams();
  for (const [key, item] of Object.entries(value)) {
    if (!COUNT_FILTERS.includes(key)) throw invalid(`thread count has no field ${key}; it takes only search, entry, status, metadata, ids and values`, { field: key });
    if (key === "metadata") {
      if (!filterWithinBounds(item)) throw filterBoundsError(key, { field: key });
      params.set(key, JSON.stringify(parseMetadata(item)));
    }
    else if (key === "values") {
      if (!filterWithinBounds(item)) throw filterBoundsError(key, { field: key });
      if (!isJsonObject(item)) throw invalid("values must be a JSON object", { field: "values" });
      params.set(key, JSON.stringify(item));
    }
    else if (key === "ids") {
      // A JSON list of thread ids; a valid id never holds a comma, so joining them is listThreads' own ids parameter, which
      // drops duplicates before applying the 1 to 100 limit exactly as a list does.
      if (!Array.isArray(item) || item.length < 1 || !Array.from(item).every(id => isStudioThreadId(id)))
        throw invalid(`ids must be a list of 1 to ${STUDIO_THREAD_IDS_LIMIT} thread ids`, { field: "ids" });
      params.set(key, item.join(","));
    }
    else if (key === "status" && Array.isArray(item)) {
      // A JSON list of statuses is the list parameter `status=a,b`; the list parser judges each item.
      if (item.length < 1 || !Array.from(item).every((entry) => typeof entry === "string"))
        throw invalid("status must be a status or a non-empty list of statuses", { field: "status" });
      params.set(key, item.join(","));
    }
    else if (typeof item === "string") params.set(key, item);
    else throw invalid(`${key} must be a string`, { field: key });
  }
  try {
    const { sort: _sort, order: _order, limit: _limit, offset: _offset, ...filter } = parseStudioThreadQuery(params);
    return filter;
  } catch (error) {
    if (!(error instanceof StudioProtocolError) || error.details === undefined || !Object.hasOwn(error.details, "parameter")) throw error;
    throw invalid(error.message, { field: error.details.parameter });
  }
}

const EXTRACT_RULE = `extract must be a JSON object of 1 to ${STUDIO_THREAD_EXTRACT_LIMIT} aliases (1 to 64 ASCII letters, digits, underscores or dashes)`
  + " each naming a dot path (1 to 256 characters, 1 to 32 nonempty parts) into the thread's values";
const EXTRACT_ALIAS_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";

/** A parameter holding one JSON object (a single occurrence); undefined when absent, 400 naming it otherwise. */
function jsonParameter(params: URLSearchParams, name: string, rule: string): JsonObject | undefined {
  if (!params.has(name)) return undefined;
  const raws = params.getAll(name);
  let parsed: unknown;
  try { parsed = raws.length === 1 ? JSON.parse(raws[0]!) : undefined; } catch { parsed = undefined; }
  if (name === "values" && !filterWithinBounds(parsed)) throw filterBoundsError(name, { parameter: name, field: name });
  if (!isJsonObject(parsed)) throw invalid(rule, { parameter: name, field: name });
  return parsed;
}

/** `extract`'s aliases and paths, checked character by character (no RegExp decision on caller input). */
function parseExtract(value: JsonObject): StudioThreadExtract[] {
  const entries = Object.entries(value);
  const fail = () => invalid(EXTRACT_RULE, { parameter: "extract", field: "extract" });
  if (entries.length < 1 || entries.length > STUDIO_THREAD_EXTRACT_LIMIT) throw fail();
  return entries.map(([alias, path]) => {
    if (alias.length < 1 || alias.length > 64 || !Array.from(alias).every((char) => EXTRACT_ALIAS_CHARS.includes(char))) throw fail();
    if (typeof path !== "string" || path.length < 1 || path.length > 256) throw fail();
    const parts = path.split(".");
    if (parts.length > 32 || parts.some((part) => part === "")) throw fail();
    return { alias, path: parts };
  });
}

/** A comma-separated (or repeated) list parameter, distinct and in order; undefined when absent, 400 on an empty item. */
function listParameter(params: URLSearchParams, name: string): string[] | undefined {
  if (!params.has(name)) return undefined;
  const items = params.getAll(name).flatMap((value) => value.split(","));
  if (items.some((item) => item === "")) throw invalid(`${name} must be a comma-separated list without empty items`, { parameter: name, field: name });
  return [...new Set(items)];
}

export function pageNumber(raw: string | null, name: string, fallback: number, min: number, max: number): number {
  if (raw === null) return fallback;
  if (!/^\d+$/.test(raw) || Number(raw) < min || Number(raw) > max) {
    throw invalid(`${name} must be an integer from ${min} to ${max}`, { parameter: name });
  }
  return Number(raw);
}

function objectBody(value: unknown, label: string, keys: readonly string[]): Record<string, unknown> {
  if (!isJsonObject(value)) throw invalid(`${label} must be a JSON object`);
  const unknown = Object.keys(value).find((key) => !keys.includes(key));
  if (unknown !== undefined) throw invalid(`${label} has no field ${unknown}`, { field: unknown });
  return Object.assign(Object.create(null), value) as Record<string, unknown>;
}

function parseEntryId(value: unknown, field: string): string {
  if (typeof value !== "string" || !STUDIO_ENTRY_ID_PATTERN.test(value)) throw invalid(`${field} must be an entry id`, { field });
  return value;
}

function parseName(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > NAME_LIMIT) {
    throw invalid(`name must be a non-empty string of at most ${NAME_LIMIT} characters`, { field: "name" });
  }
  return value;
}

function parseMetadata(value: unknown): JsonObject {
  if (!isJsonObject(value)) throw invalid("metadata must be a JSON object", { field: "metadata" });
  return value;
}

/**
 * Run control on a run's view (`omega.run-control/v1`, run-control.ts), merged into StudioRunView above: the last control
 * action taken on the run, the run-record name of its status, and why a stopped (or refused) run ended so.
 */
export interface StudioRunView {
  /**
   * The last control action on the run (cancel, stop, pause or resume): who took it, the reason it was given, and when. A
   * control route's own answer carries the whole RunControlRecord under this key (StudioRunControlAnswer).
   */
  readonly control?: import("./run-control.js").StudioRunControl;
  /** The run-record status (studioRunRecordStatus): `done`, `stopped`, `waiting_approval`, `refused`, or the Studio status. */
  readonly recordStatus?: import("./run-record.js").RunRecordStatus;
  /**
   * Why the run ended as it did: a stopped run's closed word (`cancelled_by_user`, `stopped_by_operator`,
   * `deployment_emergency_stop`), or the refusal code a refused run carries. Absent otherwise.
   */
  readonly statusReason?: string;
}
