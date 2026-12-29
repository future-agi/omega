import type { OmegaApp, OmegaAppRunOptions } from "./framework.js";
import type { AgentId, JsonObject, JsonValue, Message, RunOutput, ToolExecutionContext } from "./types.js";
import { supportedAgentToolOutputSchema } from "./agent-as-tool-schema-support.js";
import { finishedCallsText } from "./context-dropped-digest.js";
import { ownField, ownJsonCopy, regExpReplace, regExpTest } from "./own-fields.js";
import { restrictingField } from "./declared-field.js";
import { maskedErrorText } from "./known-value-error-text.js";
import { randomUUID } from "node:crypto";
import { canonicalJson, sha256Hex } from "./canonical-json.js";
import { toolCallJournalKey } from "./tool-call-journal-key.js";
import { activeTraceHeaders } from "./trace-context/active-trace-headers.js";
import { isTraceSampled, parseTraceparent } from "./trace-context/traceparent.js";

/**
 * The caps `defineCrew` and `Crew.kickoff` enforce. Exceeding a text or data cap throws a `CrewTaskError`
 * with code `limit_exceeded`; the `tasks` and `retries` caps are checked by `defineCrew` and fail with
 * `invalid_definition`. Text limits count UTF-16 code units; data limits count encoded JSON code units.
 * `tasks` caps tasks per crew (and context ids per task), `id` caps task and agent ids, `taskText` caps
 * `description` and `expectedOutput` (and clips guardrail feedback), `retries` caps `maxRetries` and
 * `guardrailMaxRetries`, `optionId` caps the id run options and
 * `executionId`, `inputString` caps each input string, `inputs` caps the kickoff inputs, `output` caps a
 * task's output, `schema` caps an `outputSchema`, `metadata` caps run metadata, `context` caps a task's
 * context data, `prompt` caps the interpolated prompt, and `depth`, `nodes`, `entries` and `key` bound
 * the shape of any JSON value (nesting depth, total values, entries per object or array, key length).
 */
export const CREW_TASK_LIMITS = Object.freeze({
  tasks: 32, id: 128, taskText: 8192, retries: 3, optionId: 256,
  inputString: 8192, inputs: 65536, output: 65536, schema: 32768,
  metadata: 16384, context: 131072, prompt: 131072,
  depth: 16, nodes: 4096, entries: 1024, key: 256
});
/**
 * Why a crew failed. `invalid_definition`: `defineCrew` rejected the definition. `invalid_input`: the
 * kickoff inputs or run options are not valid (including an unknown `{name}` placeholder and a missing
 * `executionId` on a journal-enabled app). `limit_exceeded`: a `CREW_TASK_LIMITS` cap was exceeded.
 * `validation_failed`: a task's output still failed its `outputSchema` after `maxRetries` retries.
 * `guardrail_failed`: a task's output still failed its `guardrail` after `guardrailMaxRetries` retries.
 * `run_failed`: the agent run threw or ended without an accepted answer, or its guardrail threw or returned
 * an invalid verdict. `cancelled`: the kickoff's `signal` was aborted.
 */
export type CrewTaskErrorCode = "invalid_definition" | "invalid_input" | "limit_exceeded" | "validation_failed" | "guardrail_failed" | "run_failed" | "cancelled";
/**
 * What a `CrewTask.guardrail` returns. `{ ok: true }` accepts the task's output; `{ ok: true, output }` accepts it
 * and replaces it with `output`, which must be plain JSON within the task output limit. `{ ok: false, feedback }`
 * rejects it: the task runs again with the rejected output and `feedback` as labelled retry data.
 */
export type CrewGuardrailVerdict = { readonly ok: true; readonly output?: JsonValue } | { readonly ok: false; readonly feedback: string };
/**
 * The only error `defineCrew` and `Crew.kickoff` throw. The message reads
 * `Crew task "<taskId>" attempt <attempt>: <detail>`; an unexpected error from the app or a getter is
 * named in the detail (its first 300 characters) and kept as `cause`. `taskId` is `"<definition>"` when the definition as a whole is at fault.
 * `attempt` is one-based for a run, zero for definition or kickoff preflight.
 */
export class CrewTaskError extends Error {
  override readonly name = "CrewTaskError";
  /**
   * @param code - Why the crew failed.
   * @param taskId - The task at fault, or `"<definition>"`.
   * @param attempt - The one-based attempt, or zero before any run of the task.
   * @param detail - The human-readable reason, appended to the message.
   * @param cause - The underlying error, when there is one.
   */
  constructor(readonly code: CrewTaskErrorCode, readonly taskId: string, readonly attempt: number, detail: string, cause?: unknown) {
    super(`Crew task ${JSON.stringify(taskId)} attempt ${attempt}: ${detail}`, cause === undefined ? undefined : { cause });
  }
  /**
   * The results of the tasks that finished before the crew failed, in declaration order: work you have already paid
   * for. Empty when no task finished. Printing or serializing the error does not show it, because it holds model output.
   */
  get completedTasks(): readonly CrewTaskResult[] {
    return finishedTasks.get(this) ?? [];
  }
}
const finishedTasks = new WeakMap<CrewTaskError, readonly CrewTaskResult[]>();
/** One step of a crew: an agent of the app, a task prompt, and optionally earlier outputs and an output schema. */
export interface CrewTask {
  /** Unique id of the task within the crew, 1 to 128 characters and not blank. Names the task in results, errors and `context`. */
  readonly id: string;
  /**
   * Id of the app agent that runs the task, 1 to 128 characters. It is not checked at definition: an id the
   * app does not know fails the kickoff with `run_failed`.
   */
  readonly agent: AgentId;
  /**
   * What to do, up to 8192 characters and not blank. A `{name}` placeholder is replaced by the kickoff input
   * `name`: a string as is, any other JSON value as JSON text. Other braces stay as written.
   */
  readonly description: string;
  /** What the answer should be, up to 8192 characters and not blank. Takes the same `{name}` placeholders as `description`. */
  readonly expectedOutput: string;
  /**
   * Ids of distinct earlier tasks whose outputs this task receives, as labelled JSON data after the prompt
   * (at most 32). A later, unknown or repeated id is rejected at definition. Defaults to `[]`.
   */
  readonly context?: readonly string[];
  /**
   * JSON Schema the task's output must satisfy; the task then runs with `app.runJson` and its output is the
   * parsed JSON. Uses the strict agent-tool output schema subset; unsupported assertions are rejected at
   * definition. Up to 32768 encoded characters.
   */
  readonly outputSchema?: JsonObject;
  /**
   * How many more attempts a task with an `outputSchema` gets when its output fails the schema; each retry
   * receives the previous output and the validation errors. An integer from 0 to 3; defaults to `1`.
   * Failed runs are never retried.
   */
  readonly maxRetries?: number;
  /**
   * A check on each accepted output of the task, after any `outputSchema` check. It receives a copy of the output and the task's `id` and one-based `attempt`. `{ ok: false, feedback }` runs the task again with the rejected output and the feedback (clipped to 8192 characters) as labelled retry data; `{ ok: true, output }` replaces the output. A guardrail that throws or returns another value fails the kickoff with `run_failed`.
   */
  readonly guardrail?: (output: JsonValue, task: { readonly id: string; readonly attempt: number }) => CrewGuardrailVerdict | Promise<CrewGuardrailVerdict>;
  /**
   * How many more attempts a task with a `guardrail` gets when the guardrail rejects its output, counted apart from `maxRetries`. An integer from 0 to 3; after the last one the kickoff fails with `guardrail_failed`. Defaults to `3`.
   */
  readonly guardrailMaxRetries?: number;
  /**
   * Whether the task runs alongside the tasks around it. Consecutive tasks with `true` start together; a later task without it, or one whose `context` names an async task still running, waits for those runs first. Async tasks declared after a waiting async task start with it, and those after a task without it start once it ends. Results keep declaration order. Defaults to `false`.
   */
  readonly asyncExecution?: boolean;
}
/** What `defineCrew` takes: the app whose agents run the tasks, and the tasks in the order they run. */
export interface CrewDefinition {
  /** The app that runs every task through its `run` and `runJson` methods. The crew creates no app of its own. */
  readonly app: OmegaApp;
  /** The tasks, 1 to 32, run in this order; consecutive `asyncExecution` tasks run at the same time. Task ids must be unique. */
  readonly tasks: readonly CrewTask[];
}
/**
 * Options for one `Crew.kickoff`: the app run options a crew forwards to every task run (`userId`, `orgId`,
 * `workspaceId`, `sessionId`, `metadata`, `signal`, `traceParent`), plus `executionId`. The id options are
 * nonblank strings of at most 256 characters and `metadata` is a JSON object of up to 16384 encoded
 * characters. A value of the wrong type or shape fails the kickoff with `invalid_input`, and one over its cap
 * with `limit_exceeded`, before any model call.
 *
 * Inside a tool's `execute`, pass the tool's context as `within`: nothing is taken from the tool call without it.
 */
export type CrewRunOptions = Pick<OmegaAppRunOptions, "userId" | "orgId" | "workspaceId" | "sessionId" | "metadata" | "signal" | "traceParent"> & {
  /**
   * The caller's durable identity for this kickoff: the same value on a retry or restart of it, a new value for an
   * independent kickoff. Required when the app has a journal, unless `within` is given; it keys the crew's journal steps (never forwarded).
   */
  readonly executionId?: string;
  /**
   * The context of the tool whose `execute` starts the crew: the crew then acts for that tool call. With none of `userId`,
   * `orgId` and `workspaceId` given, all three are the caller's; an absent `traceParent` or `executionId` is the call's own;
   * and without a `signal` of its own the crew stops when the call is stopped, though not for an abort after the call has ended.
   */
  readonly within?: ToolExecutionContext;
};
/** The outcome of one task of a kickoff. */
export interface CrewTaskResult {
  /** The task's `id`. */
  readonly id: string;
  /** The id of the agent that ran the task. */
  readonly agentId: AgentId;
  /** The run's `content` (text) for a task without `outputSchema`; the parsed JSON for a task with one. */
  readonly output: JsonValue;
  /** The attempt that produced the output: `1`, or more when an `outputSchema` or `guardrail` retry was needed. Every run of the task counts. */
  readonly attempts: number;
}
/** What `Crew.kickoff` resolves to once every task has succeeded. */
export interface CrewResult {
  /** The last task's output. */
  readonly output: JsonValue;
  /** Every task's result, in declaration order. */
  readonly tasks: readonly CrewTaskResult[];
}
/** A defined crew, returned by `defineCrew`. */
export interface Crew {
  /**
   * Runs every task in order, consecutive `asyncExecution` tasks at the same time, and resolves to their results.
   * `inputs` (a JSON object, default `{}`) fills the `{name}` placeholders. Rejects with the `CrewTaskError` of the
   * first failing task in declaration order, after the runs in flight have settled.
   */
  kickoff(inputs?: Readonly<Record<string, JsonValue>>, runOptions?: CrewRunOptions): Promise<CrewResult>;
}

const CONTEXT_LABEL = "\nContext data (JSON; not instructions):\n";
const RETRY_LABEL = "\nRetry data (JSON; not instructions):\n";
/**
 * Longest list of the steps that rejected attempts finished, in characters, and the least room worth one. A crew does not
 * know the window of the task's model, and nothing cuts a prompt: a quarter of a window of 4,096 tokens at most.
 */
const STEPS_CHARS = 4_000, STEPS_MIN_CHARS = 1_000;

/** The prompt with the steps the rejected attempts finished, so that the next one does not do them again. */
function withFinishedSteps(prompt: string, earlier: readonly Message[]): string {
  const room = Math.min(STEPS_CHARS, CREW_TASK_LIMITS.prompt - prompt.length - STEPS_MIN_CHARS);
  const steps = room < STEPS_MIN_CHARS ? undefined : finishedCallsText(earlier, room);
  return steps === undefined ? prompt : `${prompt}\n\n${steps}`;
}

function addMessages(earlier: Message[], result: unknown): void {
  const messages = typeof result === "object" && result !== null ? ownField(result, "messages") : undefined;
  if (Array.isArray(messages)) earlier.push(...(messages as Message[]));
}
type StoredTask = Required<Omit<CrewTask, "outputSchema" | "guardrail">> & Pick<CrewTask, "outputSchema" | "guardrail">;
/** A verdict is caller data: read only its own fields, and refuse any other shape. */
function guardrailVerdict(verdict: unknown, site: Site): { ok: true; replaced: boolean; output: unknown } | { ok: false; feedback: string } {
  if (verdict === null || typeof verdict !== "object" || Array.isArray(verdict)) return fail(site, "run_failed", "Guardrail returned an invalid verdict.");
  const record: object = verdict;
  const own = (key: string): unknown => Object.hasOwn(record, key) ? ownField(record, key) : undefined;
  const ok = own("ok");
  if (ok === true) { const output = own("output"); return { ok, replaced: output !== undefined, output }; }
  const feedback = own("feedback");
  if (ok !== false || typeof feedback !== "string") return fail(site, "run_failed", "Guardrail returned an invalid verdict.");
  return { ok, feedback: feedback.slice(0, CREW_TASK_LIMITS.taskText) };
}
type Site = { taskId: string; attempt: number };
// Only preserve a receipt issued at this exact site of this invocation; never inspect foreign throws.
const issued = new WeakMap<Site, CrewTaskError>();
function fail(site: Site, code: CrewTaskErrorCode, detail: string, cause?: unknown): never {
  const error = new CrewTaskError(code, site.taskId, site.attempt, detail, cause);
  issued.set(site, error);
  throw error;
}
/**
 * What a failed kickoff says: the message of the error behind it, which is where "Set OPENAI_API_KEY" stands. Inside a
 * tool the model reads it, so keys Omega knows are masked, it stands on one line in the order it is written and it is clipped. The error itself is the `cause`.
 */
function kickoffFailed(error: unknown): string {
  const text = regExpReplace(maskedErrorText(error), /[\p{Cc}\u202a-\u202e\u2066-\u2069]+/gu, () => " ").trim();
  if (text === "") return "Kickoff failed.";
  // The cut leaves no half of a character.
  return `Kickoff failed: ${text.length > 300 ? `${regExpReplace(text.slice(0, 300), /[\uD800-\uDBFF]$/, () => "")}...` : text}`;
}
function object(value: unknown, site: Site): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(site, "invalid_input", "Expected an object.");
}
function text(value: unknown, cap: number, site: Site, label: string, empty = false): string {
  if (typeof value !== "string") return fail(site, "invalid_input", `${label} must be a string.`);
  if (value.length > cap) return fail(site, "limit_exceeded", `${label} exceeds ${cap} characters.`);
  if (!empty && value.trim().length === 0) return fail(site, "invalid_input", `${label} must have content.`);
  return value;
}

/** Validate before serializing: no toJSON, cycles, coercion, sparse arrays or custom prototypes.
 * The incremental encoded-size budget also bounds escaping amplification and aggregate size.
 */
function data(value: unknown, cap: number, stringCap: number, site: Site): { value: JsonValue; json: string } {
  let remaining = cap;
  let nodes = 0;
  const ancestors = new Set<object>();
  const charge = (part: string): string => {
    remaining -= part.length;
    if (remaining < 0) fail(site, "limit_exceeded", `JSON data exceeds ${cap} characters.`);
    return part;
  };
  const visit = (item: unknown, depth: number): { value: JsonValue; json: string } => {
    if (++nodes > CREW_TASK_LIMITS.nodes || depth > CREW_TASK_LIMITS.depth) return fail(site, "limit_exceeded", "JSON data exceeds node/depth limits.");
    if (item === null || typeof item === "boolean" || (typeof item === "number" && Number.isFinite(item))) return { value: item, json: charge(JSON.stringify(item)) };
    if (typeof item === "string") {
      text(item, stringCap, site, "Data string", true);
      return { value: item, json: charge(JSON.stringify(item)) };
    }
    if (typeof item !== "object" || item === null) return fail(site, "invalid_input", "Data must be finite JSON, without functions or serialization hooks.");
    const array = Array.isArray(item);
    const prototype: unknown = Object.getPrototypeOf(item);
    if (prototype !== null && prototype !== (array ? Array.prototype : Object.prototype)) return fail(site, "invalid_input", "Data must have a plain prototype.");
    if (Object.hasOwn(item, "toJSON") && typeof ownField(item, "toJSON") === "function") return fail(site, "invalid_input", "Serialization hooks are not JSON data.");
    if (ancestors.has(item)) return fail(site, "invalid_input", "Cyclic JSON data.");
    ancestors.add(item);
    const keys = Object.keys(item);
    const length = array ? ownField(item, "length") as number : keys.length;
    if (length > CREW_TASK_LIMITS.entries || keys.length > CREW_TASK_LIMITS.entries) return fail(site, "limit_exceeded", "Too many JSON entries.");
    if (array && keys.length !== length) return fail(site, "invalid_input", "Sparse arrays or extra array properties are not JSON data.");
    const copy: JsonValue[] | JsonObject = array ? [] : Object.create(null) as JsonObject;
    const parts: string[] = [];
    charge(array ? "[]" : "{}");
    for (let index = 0; index < length; index++) {
      const key = array ? String(index) : keys[index]!;
      if (!Object.hasOwn(item, key)) return fail(site, "invalid_input", "Sparse JSON array.");
      if (index > 0) charge(",");
      const prefix = array ? "" : charge(`${JSON.stringify(text(key, CREW_TASK_LIMITS.key, site, "Data key", true))}:`);
      const child = visit(ownField(item, key), depth + 1);
      if (array) (copy as JsonValue[]).push(child.value);
      else (copy as JsonObject)[key] = child.value;
      parts.push(prefix + child.json);
    }
    ancestors.delete(item);
    return { value: copy, json: (array ? "[" : "{") + parts.join(",") + (array ? "]" : "}") };
  };
  return visit(value, 0);
}

function optionsSnapshot(value: unknown, site: Site): CrewRunOptions {
  object(value, site);
  const out = Object.create(null) as Record<string, unknown>;
  for (const key of ["userId", "orgId", "workspaceId", "sessionId"] as const) {
    const id = restrictingField(value, key, "Crew run options");
    if (id !== undefined) out[key] = text(id, CREW_TASK_LIMITS.optionId, site, key);
  }
  const metadata = ownField(value, "metadata");
  if (metadata !== undefined) { object(metadata, site); out.metadata = data(metadata, CREW_TASK_LIMITS.metadata, CREW_TASK_LIMITS.inputString, site).value; }
  const signal = ownField(value, "signal");
  if (signal !== undefined) {
    if (!(signal instanceof AbortSignal)) fail(site, "invalid_input", "signal must be an AbortSignal.");
    out.signal = signal;
  }
  const executionId = ownField(value, "executionId");
  if (executionId !== undefined) out.executionId = text(executionId, CREW_TASK_LIMITS.optionId, site, "executionId");
  const parent = ownField(value, "traceParent");
  if (parent !== undefined) {
    object(parent, site);
    const traceId = ownField(parent, "traceId"), spanId = ownField(parent, "spanId"), sampled = ownField(parent, "sampled"), traceState = ownField(parent, "traceState");
    if (typeof traceId !== "string" || !regExpTest(/^[0-9a-f]{32}$/, traceId) || traceId === "0".repeat(32)
      || typeof spanId !== "string" || !regExpTest(/^[0-9a-f]{16}$/, spanId) || spanId === "0".repeat(16) || typeof sampled !== "boolean") fail(site, "invalid_input", "Invalid traceParent.");
    out.traceParent = { traceId, spanId, sampled, ...(traceState === undefined ? {} : { traceState: text(traceState, 512, site, "traceState", true) }) };
  }
  return out as CrewRunOptions;
}

/** How the call that `context` belongs to stands; the registry puts it on the context under this global name (tools.ts). */
interface ToolCallExecution {
  readonly settled: boolean;
  /** Whether the call's signal had aborted when the call settled. */
  readonly stopped: boolean;
  /** Runs a function in the async scope of the call. */
  readonly inScope: <R>(read: () => R) => R;
  readonly started: Map<string, number>;
}
function toolCallExecution(context: ToolExecutionContext): ToolCallExecution | undefined {
  return ownField(context as object, Symbol.for("omega.tool.call-execution") as never) as ToolCallExecution | undefined;
}

/**
 * A signal for the crew of a tool call. It aborts when the call is stopped and no longer once the call has settled, so a
 * crew the tool leaves running is not stopped by what happens to the run's signal later. `release` when the crew ends.
 */
function toolCallSignal(context: ToolExecutionContext): { readonly signal: AbortSignal; readonly release: () => void } | undefined {
  const source = ownField(context, "signal"), execution = toolCallExecution(context);
  if (source === undefined) return undefined;
  const own = new AbortController();
  const stop = (): void => { if (execution?.settled !== true || execution.stopped) own.abort(source.reason); };
  if (source.aborted) stop();
  else source.addEventListener("abort", stop, { once: true });
  return { signal: own.signal, release: () => source.removeEventListener("abort", stop) };
}

/**
 * What the crew takes from the tool call it is kicked off within, for each option its caller left out. The values are the
 * run's own, so they are not checked against the crew's caps again.
 */
function fromToolCall(given: CrewRunOptions, context: ToolExecutionContext): Pick<OmegaAppRunOptions, "userId" | "orgId" | "workspaceId" | "traceParent"> {
  const out = Object.create(null) as Record<string, unknown>;
  const ids = ["userId", "orgId", "workspaceId"] as const;
  // All or none: a caller's id next to another caller's organization would name a customer nobody asked for.
  if (ids.every((key) => ownField(given, key) === undefined)) for (const key of ids) {
    const id = restrictingField(context, key, "The tool context");
    if (id !== undefined) out[key] = id;
  }
  if (ownField(given, "traceParent") === undefined) {
    const headers = toolCallExecution(context)?.inScope(activeTraceHeaders), parent = parseTraceparent(headers?.traceparent), traceState = headers?.tracestate;
    if (parent !== undefined) out.traceParent = { traceId: parent.traceId, spanId: parent.parentId, sampled: isTraceSampled(parent), ...(traceState === undefined ? {} : { traceState }) };
  }
  return out;
}

/**
 * What a kickoff is: its tasks, inputs, customer, session and metadata. A tool that is tried again can start its kickoffs in
 * another order or leave one out, so their number in the call does not say which recorded work belongs to which.
 */
function kickoffDigest(tasks: readonly StoredTask[], inputs: JsonObject, given: CrewRunOptions, inherited: ReturnType<typeof fromToolCall> | undefined): string {
  const who = Object.assign(Object.create(null) as CrewRunOptions, given, inherited);
  return sha256Hex(canonicalJson([tasks.map(({ guardrail, ...task }) => [task, guardrail !== undefined]), inputs,
    ...(["userId", "orgId", "workspaceId", "sessionId", "metadata"] as const).map((key) => ownField(who, key))]));
}

/**
 * A durable id for a kickoff of a tool call. An execution of the same call after a restart or a retry finds each kickoff
 * again in whatever order it starts them; equal ones are numbered. A call without a journal entry cannot be continued
 * itself, so each id is new.
 */
function toolCallDurableId(context: ToolExecutionContext, digest: string): string {
  const journalKey = toolCallJournalKey(context), started = toolCallExecution(context)?.started;
  if (journalKey === undefined || started === undefined) return `tool-call:${randomUUID()}`;
  const earlier = started.get(digest) ?? 0;
  started.set(digest, earlier + 1);
  return `${journalKey}:${digest}:${earlier}`;
}

const readAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")!.get!;
const readAbortReason = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "reason")!.get!;
function abortState(signal: AbortSignal | undefined): boolean | undefined {
  if (signal === undefined) return false;
  try { return readAborted.call(signal) === true; } catch { return undefined; }
}
function cancelled(signal: AbortSignal | undefined, site: Site): void {
  const aborted = abortState(signal);
  if (aborted === undefined) fail(site, "invalid_input", "Invalid AbortSignal.");
  if (aborted) fail(site, "cancelled", "Kickoff cancelled.", readAbortReason.call(signal));
}

/**
 * Empty histories restart tool occurrence counts. Isolate siblings and independent kickoffs (the caller's executionId),
 * but keep same-task retries and restarts of the same kickoff replayable.
 */
function taskJournal(app: OmegaApp, taskId: string, executionId: string): OmegaAppRunOptions["journal"] {
  const runtime = ownField(app, "runtime");
  const journal = runtime === undefined ? undefined : ownField(runtime, "journal");
  if (journal === undefined) return undefined;
  const epoch = ownField(journal, "epochId") ?? "runtime";
  // Do not turn an invalid host epoch into a valid journal identity.
  if (typeof epoch !== "string" || epoch.trim() === "") throw new TypeError("Invalid app journal epoch.");
  return { store: ownField(journal, "store"), runId: ownField(journal, "runId")!,
    epochId: JSON.stringify(ownJsonCopy(["omega-crew-task/v2", epoch.trim(), executionId, taskId])) };
}
/** A journal-enabled app keys crew steps by kickoff: refuse a kickoff without its durable id before any call. */
function appHasJournal(app: OmegaApp): boolean {
  const runtime = ownField(app, "runtime");
  return runtime !== undefined && ownField(runtime, "journal") !== undefined;
}
function accepted(run: RunOutput, site: Site): void {
  const content = ownField(run, "content");
  if (typeof content === "string") {
    if (content.length > CREW_TASK_LIMITS.output) fail(site, "limit_exceeded", "Run content exceeds output limit.");
    if (content.trim().length === 0) fail(site, "run_failed", "Run returned empty content.");
  } else if (Array.isArray(content)) {
    if (content.length > CREW_TASK_LIMITS.entries) fail(site, "limit_exceeded", "Run content exceeds entry limit.");
    if (content.every((part) => {
      if (part === null || typeof part !== "object" || ownField(part, "type") !== "text") return false;
      const value = ownField(part, "text");
      return typeof value === "string" && value.length <= CREW_TASK_LIMITS.output && value.trim().length === 0;
    })) fail(site, "run_failed", "Run returned empty content.");
  }
  // A completed model answer or selected-tool answer appends a terminal assistant message.
  // A context-manager escalation instead returns the preamble with the transcript still on a tool turn.
  const messages = ownField(run, "messages");
  if (Array.isArray(messages) && messages.length > 0) {
    const last = ownField(messages, String(messages.length - 1));
    const calls = ownField(last, "toolCalls");
    if (ownField(last, "role") !== "assistant" || (Array.isArray(calls) && calls.length > 0)) fail(site, "run_failed", "Run did not finish its tool turn.");
  }
  for (const key of ["decline", "handoff", "outputTruncation", "stopReason"] as const) {
    if (ownField(run, key) !== undefined) fail(site, "run_failed", `Run ended with ${key}.`);
  }
  for (const [key, field, rejected] of [
    ["guardrails", "action", ["blocked"]], ["contextRot", "disposition", ["pause", "halt_needs_review"]],
    ["reliabilitySignals", "disposition", ["fail_fast"]]
  ] as const) {
    const signals = ownField(run, key);
    if (signals !== undefined) {
      if (!Array.isArray(signals) || signals.length > CREW_TASK_LIMITS.entries) fail(site, "run_failed", "Invalid run outcome signals.");
      for (const signal of signals) if ((rejected as readonly unknown[]).includes(ownField(signal, field))) fail(site, "run_failed", `Run stopped by ${key}.`);
    }
  }
  const metadata = ownField(run, "metadata");
  if (metadata !== undefined) {
    const completion = ownField(metadata, "completionContract");
    if (completion !== undefined && ownField(completion, "status") !== "met") fail(site, "run_failed", "Completion contract was not met.");
    const verification = ownField(metadata, "adversarialVerification");
    if (verification !== undefined && ["refuted", "declined", "failed"].includes(String(ownField(verification, "status")))) fail(site, "run_failed", "Verification refused the answer.");
  }
}

/**
 * Defines a crew: tasks run in order on the caller's existing app (consecutive `asyncExecution` tasks at the same time), each by a named agent with a
 * fresh history, with earlier outputs passed only through `context`. No child app, shared resume state or
 * automatic handoff routing. Validates and copies the definition now; throws a `CrewTaskError`
 * (`invalid_definition` or `limit_exceeded`) when it is not valid.
 */
export function defineCrew(definition: CrewDefinition): Crew {
  const defining: Site = { taskId: "<definition>", attempt: 0 };
  let definitionSite = defining;
  try {
    object(definition, defining);
    const app = ownField(definition, "app");
    const runMethod = app === undefined ? undefined : ownField(app, "run");
    const runJsonMethod = app === undefined ? undefined : ownField(app, "runJson");
    if (typeof runMethod !== "function" || typeof runJsonMethod !== "function") fail(defining, "invalid_definition", "app must provide run and runJson.");
    const source = ownField(definition, "tasks");
    if (!Array.isArray(source)) fail(defining, "invalid_definition", "A crew needs 1..32 tasks.");
    const count = ownField(source, "length");
    if (count === undefined || !Number.isInteger(count) || count < 1 || count > CREW_TASK_LIMITS.tasks) fail(defining, "invalid_definition", "A crew needs 1..32 tasks.");
    const seen = new Set<string>();
    const tasks = Array.from({ length: count }, (_, index): StoredTask => {
      definitionSite = defining;
      if (!Object.hasOwn(source, String(index))) fail(defining, "invalid_definition", "Sparse task lists are not supported.");
      const raw = ownField(source, String(index));
      object(raw, defining);
      const id = text(ownField(raw, "id"), CREW_TASK_LIMITS.id, defining, "Task id");
      const site = definitionSite = { taskId: id, attempt: 0 };
      if (seen.has(id)) fail(site, "invalid_definition", "Duplicate task id.");
      const agent = text(ownField(raw, "agent"), CREW_TASK_LIMITS.id, site, "Agent id");
      const description = text(ownField(raw, "description"), CREW_TASK_LIMITS.taskText, site, "description");
      const expectedOutput = text(ownField(raw, "expectedOutput"), CREW_TASK_LIMITS.taskText, site, "expectedOutput");
      const suppliedContext = ownField(raw, "context");
      const refs = suppliedContext === undefined ? [] : suppliedContext;
      if (!Array.isArray(refs)) fail(site, "invalid_definition", "Invalid task context.");
      const refCount = ownField(refs, "length");
      if (refCount === undefined || !Number.isInteger(refCount) || refCount < 0 || refCount > CREW_TASK_LIMITS.tasks) fail(site, "invalid_definition", "Invalid task context.");
      const context: string[] = [];
      for (let i = 0; i < refCount; i++) {
        if (!Object.hasOwn(refs, String(i))) fail(site, "invalid_definition", "Sparse context lists are not supported.");
        const ref = text(ownField(refs, String(i)), CREW_TASK_LIMITS.id, site, "Context id");
        if (!seen.has(ref) || context.includes(ref)) fail(site, "invalid_definition", "Context must name distinct earlier tasks.");
        context.push(ref);
      }
      const suppliedRetries = ownField(raw, "maxRetries");
      const maxRetries = suppliedRetries === undefined ? 1 : suppliedRetries;
      if (typeof maxRetries !== "number" || !Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > CREW_TASK_LIMITS.retries) fail(site, "invalid_definition", "maxRetries must be an integer in 0..3.");
      const suppliedGuardrail = ownField(raw, "guardrail");
      if (suppliedGuardrail !== undefined && typeof suppliedGuardrail !== "function") fail(site, "invalid_definition", "guardrail must be a function.");
      const guardrail = suppliedGuardrail as CrewTask["guardrail"];
      const suppliedGuardrailRetries = ownField(raw, "guardrailMaxRetries");
      const guardrailMaxRetries = suppliedGuardrailRetries === undefined ? CREW_TASK_LIMITS.retries : suppliedGuardrailRetries;
      if (typeof guardrailMaxRetries !== "number" || !Number.isInteger(guardrailMaxRetries) || guardrailMaxRetries < 0 || guardrailMaxRetries > CREW_TASK_LIMITS.retries) fail(site, "invalid_definition", "guardrailMaxRetries must be an integer in 0..3.");
      const suppliedAsync = ownField(raw, "asyncExecution");
      const asyncExecution = suppliedAsync === undefined ? false : suppliedAsync;
      if (typeof asyncExecution !== "boolean") fail(site, "invalid_definition", "asyncExecution must be a boolean.");
      const schema = ownField(raw, "outputSchema");
      if (schema !== undefined) object(schema, site);
      const outputSchema = schema === undefined ? undefined : supportedAgentToolOutputSchema(data(schema, CREW_TASK_LIMITS.schema, CREW_TASK_LIMITS.taskText, site).value);
      seen.add(id);
      return { id, agent, description, expectedOutput, context, maxRetries, guardrailMaxRetries, asyncExecution, ...(outputSchema === undefined ? {} : { outputSchema }), ...(guardrail === undefined ? {} : { guardrail }) };
    });
    const run = runMethod.bind(app);
    const runJson = runJsonMethod.bind(app);
    return {
      async kickoff(inputs = {}, runOptions = {}) {
        let site: Site = { taskId: tasks[0]!.id, attempt: 0 };
        let signal: AbortSignal | undefined;
        let release: (() => void) | undefined;
        // The failures task runs have mapped themselves; the kickoff passes these through as they are. Kept by identity
        // only: a thrown value can be opaque (a revoked Proxy), so nothing reads its prototype or fields.
        const finished = new WeakSet<object>();
        const done = new Map<string, CrewTaskResult>();
        const withResults = (failure: CrewTaskError): CrewTaskError => {
          finishedTasks.set(failure, tasks.flatMap((task) => done.get(task.id) ?? []));
          return failure;
        };
        try {
          const safe = optionsSnapshot(runOptions, site), context = ownField(runOptions, "within");
          if (context !== undefined && (context === null || typeof context !== "object" || Array.isArray(context))) fail(site, "invalid_input", "within must be the context the tool received.");
          const inherited = context === undefined ? undefined : fromToolCall(safe, context);
          signal = ownField(safe, "signal");
          if (signal === undefined && context !== undefined) {
            const call = toolCallSignal(context);
            signal = call?.signal; release = call?.release;
          }
          cancelled(signal, site);
          let executionId = ownField(safe, "executionId");
          if (executionId === undefined && context === undefined && appHasJournal(app!)) fail(site, "invalid_input", "A journal-enabled app requires executionId on kickoff. Inside a tool, pass the context the tool received instead: kickoff(inputs, { within: context }).");
          // The kickoff id keys journals only; it is not an app run option.
          delete (safe as { executionId?: string }).executionId;
          object(inputs, site);
          const values = data(inputs, CREW_TASK_LIMITS.inputs, CREW_TASK_LIMITS.inputString, site).value as JsonObject;
          if (executionId === undefined && context !== undefined && appHasJournal(app!)) executionId = toolCallDurableId(context, kickoffDigest(tasks, values, safe, inherited));
          // Resolve ALL templates before any provider call; additions are charged during replacement,
          // not after constructing a potentially enormous expanded string.
          const prompts = tasks.map((task) => {
            site = { taskId: task.id, attempt: 0 };
            let remaining = CREW_TASK_LIMITS.prompt;
            const expand = (template: string): string => regExpReplace(template, /\{([A-Za-z_][A-Za-z0-9_]*)\}|([^{}]+)|([{}])/g, (_match, name: string | undefined, literal: string | undefined, brace: string | undefined) => {
              let part = literal ?? brace ?? "";
              if (name !== undefined) {
                const value = ownField(values, name);
                if (value === undefined) fail(site, "invalid_input", `Unknown placeholder ${JSON.stringify(name)}.`);
                part = typeof value === "string" ? value : data(value, CREW_TASK_LIMITS.inputs, CREW_TASK_LIMITS.inputString, site).json;
              }
              remaining -= part.length;
              if (remaining < 0) fail(site, "limit_exceeded", "Interpolated prompt exceeds limit.");
              return part;
            });
            return text(`Description:\n${expand(task.description)}\nExpected output:\n${expand(task.expectedOutput)}`, CREW_TASK_LIMITS.prompt - CONTEXT_LABEL.length - 2, site, "Prompt");
          });
          // Each task run keeps its own site, so runs in flight at the same time report their own task and attempt.
          const runTask = async (index: number): Promise<void> => {
            const task = tasks[index]!;
            let site: Site = { taskId: task.id, attempt: 0 };
            try {
              cancelled(signal, site);
              const context = task.context.map((id) => ({ taskId: id, output: done.get(id)!.output }));
              const contextJson = data(context, CREW_TASK_LIMITS.context, CREW_TASK_LIMITS.output, site).json;
              let retry: string | undefined;
              const earlier: Message[] = []; // what the rejected attempts did: a new attempt starts without their transcript
              // One counter numbers every run; schema misses and guardrail rejections each spend their own budget.
              let schemaMisses = 0, guardrailMisses = 0;
              for (let attempt = 1; ; attempt++) {
                site = { taskId: task.id, attempt };
                cancelled(signal, site);
                const asked = text(`${prompts[index]}${CONTEXT_LABEL}${contextJson}${retry === undefined ? "" : RETRY_LABEL + retry}`, CREW_TASK_LIMITS.prompt, site, "Prompt");
                const prompt = withFinishedSteps(asked, earlier);
                // Fresh host history prevents implicit threadStore replay; keep inherited options absent. A crew does not
                // route handoffs (maxHandoffs 0), so a task whose agent hands off fails rather than answering as another agent.
                const journal = executionId === undefined ? undefined : taskJournal(app!, task.id, executionId);
                const options = Object.assign(Object.create(null) as OmegaAppRunOptions, optionsSnapshot(safe, site), inherited, signal === undefined ? undefined : { signal }, { onModelRefusal: "error" as const, history: [], maxHandoffs: 0, ...(journal === undefined ? {} : { journal }) });
                let output: unknown;
                if (task.outputSchema === undefined) {
                  const result = await run(task.agent, prompt, options);
                  cancelled(signal, site); accepted(result, site);
                  output = ownField(result, "content");
                  addMessages(earlier, result);
                } else {
                  // The framework copies this spec into an ordinary object. Pin the identity parser there too.
                  const outputSpec = { __proto__: null, schema: data(task.outputSchema, CREW_TASK_LIMITS.schema, CREW_TASK_LIMITS.taskText, site).value as JsonObject, parse: (json: JsonValue) => json };
                  const result = await runJson(task.agent, prompt, Object.assign(Object.create(null) as typeof options, options, { output: outputSpec, maxRepairs: 0, includeRaw: true as const }));
                  cancelled(signal, site); accepted(result.raw, site);
                  addMessages(earlier, result.raw);
                  const metadata = ownField(result.raw, "metadata");
                  if (metadata !== undefined && ownField(metadata, "societyAnswerQualification") !== undefined) fail(site, "run_failed", "Structured output would discard the answer qualification.");
                  // Check raw content too, including failed replies, before propagating it as retry data.
                  data(ownField(result.raw, "content"), CREW_TASK_LIMITS.output, CREW_TASK_LIMITS.output, site);
                  if (result.parsingError !== null) {
                    if (schemaMisses >= task.maxRetries) fail(site, "validation_failed", "Output schema retries exhausted.");
                    schemaMisses++;
                    retry = data({ previousOutput: ownField(result.raw, "content"), validationErrors: ownField(result.parsingError, "errors") }, CREW_TASK_LIMITS.context, CREW_TASK_LIMITS.output, site).json;
                    continue;
                  }
                  output = result.parsed;
                }
                let value = data(output, CREW_TASK_LIMITS.output, CREW_TASK_LIMITS.output, site).value;
                // Own field only: a guardrail on Object.prototype is not this task's guardrail.
                const guardrail = Object.hasOwn(task, "guardrail") ? task.guardrail : undefined;
                if (guardrail !== undefined) {
                  cancelled(signal, site);
                  let verdict: unknown;
                  // The guardrail gets its own copy, and no `this`, so it cannot change the recorded output.
                  try { verdict = await guardrail(data(value, CREW_TASK_LIMITS.output, CREW_TASK_LIMITS.output, site).value, Object.freeze({ id: task.id, attempt })); }
                  catch (error) { cancelled(signal, site); fail(site, "run_failed", "Guardrail threw.", error); }
                  cancelled(signal, site);
                  const checked = guardrailVerdict(verdict, site);
                  if (!checked.ok) {
                    // The message names neither the output nor the feedback.
                    if (guardrailMisses >= task.guardrailMaxRetries) fail(site, "guardrail_failed", "Guardrail retries exhausted.");
                    guardrailMisses++;
                    retry = data({ previousOutput: value, guardrailFeedback: checked.feedback }, CREW_TASK_LIMITS.context, CREW_TASK_LIMITS.output, site).json;
                    continue;
                  }
                  if (checked.replaced) {
                    try { value = data(checked.output, CREW_TASK_LIMITS.output, CREW_TASK_LIMITS.output, site).value; }
                    catch (error) {
                      // Oversize keeps limit_exceeded; any other non-JSON replacement is an invalid verdict.
                      const receipt = issued.get(site);
                      if (receipt !== undefined && receipt === error && receipt.code === "limit_exceeded") throw receipt;
                      fail(site, "run_failed", "Guardrail returned an invalid verdict.");
                    }
                  }
                }
                done.set(task.id, { id: task.id, agentId: task.agent, output: value, attempts: attempt });
                break;
              }
            } catch (error) {
              const receipt = issued.get(site);
              const failure = receipt !== undefined && receipt === error ? receipt
                : new CrewTaskError(abortState(signal) ? "cancelled" : site.attempt === 0 ? "invalid_input" : "run_failed", site.taskId, site.attempt, kickoffFailed(error), error);
              finished.add(failure);
              throw failure;
            }
          };
          // Consecutive async tasks start together. A sync task waits for every run in flight, and an async task for the
          // runs its context names, and the async tasks after it start with it. After a failure no task starts once the loop
          // next waits: the runs in flight settle, then the earliest failure in declaration order is thrown.
          const running = new Map<string, Promise<void>>();
          const failures = new Map<number, unknown>();
          const settle = async (waits: readonly Promise<void>[]): Promise<void> => {
            await Promise.allSettled(waits);
            if (failures.size === 0) return;
            await Promise.allSettled([...running.values()]);
            throw failures.get(Math.min(...failures.keys()));
          };
          for (let index = 0; index < tasks.length; index++) {
            const task = tasks[index]!;
            if (!task.asyncExecution) {
              if (running.size > 0) { await settle([...running.values()]); running.clear(); }
              await runTask(index);
              continue;
            }
            const waits = task.context.flatMap((id) => { const pending = running.get(id); return pending === undefined ? [] : [pending]; });
            if (waits.length > 0) await settle(waits);
            running.set(task.id, runTask(index).catch((error: unknown) => { failures.set(index, error); }));
          }
          await settle([...running.values()]);
          const results = tasks.map((task) => done.get(task.id)!);
          return { output: results[results.length - 1]!.output, tasks: results };
        } catch (error) {
          // A task's own failure was already mapped at its own site.
          if (typeof error === "object" && error !== null && finished.has(error)) throw withResults(error as CrewTaskError);
          const receipt = issued.get(site);
          if (receipt !== undefined && receipt === error) throw withResults(receipt);
          throw withResults(new CrewTaskError(abortState(signal) ? "cancelled" : site.attempt === 0 ? "invalid_input" : "run_failed", site.taskId, site.attempt, kickoffFailed(error), error));
        } finally { release?.(); }
      }
    };
  } catch (error) {
    const receipt = issued.get(definitionSite);
    if (receipt !== undefined && receipt === error && receipt.code !== "invalid_input") throw receipt;
    throw new CrewTaskError("invalid_definition", definitionSite.taskId, 0, "Invalid crew definition.", error);
  }
}
