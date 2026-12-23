// Tool and model calls a run makes: one concern. A tool call that needs a person (a destructive or writing tool
// the model chose) is an interrupt of kind `tool`: it carries the call (`StudioToolApproval`), its arguments are
// the interrupt's `input`, and a decision may approve it with edited arguments (`edits`). While a run executes, its
// event stream carries each tool call's start, progress and end, correlated by `callId`
// (`studio.tool.started`, `studio.tool.progress`, `studio.tool.finished`), and each model call an agent step made
// (`studio.model.called`). What a call said (prompts, model text, tool arguments and results) is content: it is
// kept only on the local content lane (`--content-lane=local`, the default) and never leaves the machine; with
// `--content-lane=off` Studio stores none of it. A node's Calls list and a run's local trace, the views over these
// events, are call-views.ts. Nothing here imports Node or core.

import { StudioProtocolError } from "./errors.js";
import { isJsonObject, isJsonValue, type JsonObject, type JsonValue } from "./json.js";
import type { StudioJsonSchema } from "./conformance/json-schema.js";
import type { StudioPriceRates } from "./prices.js";

/** What a tool does to the world, from its annotations: nothing, writes, or destroys. Null: it does not say. */
export type StudioToolTag = "read-only" | "writes" | "destructive";
/** The supported annotation-derived tool-effect labels; an unknown tag is represented separately by null. */
export const STUDIO_TOOL_TAGS: readonly StudioToolTag[] = ["read-only", "writes", "destructive"];

/** The annotations a tag is read from (core's `ToolAnnotations` has these fields). */
export interface StudioToolAnnotationHints {
  readonly readOnly?: boolean;
  readonly destructive?: boolean;
}

/** `destructive` wins, then `read-only`; a tool that says it is not read-only `writes`; one that says nothing has no tag. */
export function studioToolTag(annotations: StudioToolAnnotationHints | undefined): StudioToolTag | null {
  if (annotations === undefined) return null;
  // Own fields only (no-proto-reads): an inherited readOnly or destructive says nothing about this tool.
  const destructive = Object.hasOwn(annotations, "destructive") ? annotations.destructive : undefined;
  if (destructive === true) return "destructive";
  const readOnly = Object.hasOwn(annotations, "readOnly") ? annotations.readOnly : undefined;
  if (readOnly === true) return "read-only";
  if (readOnly === false || destructive === false) return "writes";
  return null;
}

/** The tool call a `tool` interrupt asks about. Its arguments are the interrupt's `input`. */
export interface StudioToolApproval {
  readonly toolName: string;
  /** The model's id for the call; the run's `studio.tool.*` events carry the same id. */
  readonly callId: string;
  /** The tool's argument schema, for a typed form; edits are checked against it. Null when unknown. */
  readonly inputSchema: JsonObject | null;
  readonly tag: StudioToolTag | null;
  /** The tool's `risk` annotation, when it has one. */
  readonly risk: string | null;
}

/** Where Studio keeps what calls said: `local` (in `.omega/studio` on this machine, the default) or `off` (nowhere). */
export type StudioContentLane = "local" | "off";
/** Available policies for retaining model and tool content on the local machine. */
export const STUDIO_CONTENT_LANES: readonly StudioContentLane[] = ["local", "off"];

/** `studio.tool.started`, `studio.tool.progress` (what a running tool reported) and `studio.tool.finished`. */
export type StudioToolCallEventKind = "studio.tool.started" | "studio.tool.progress" | "studio.tool.finished";
/** Event discriminators for a tool call's start, progress updates and completion. */
export const STUDIO_TOOL_CALL_EVENT_KINDS: readonly StudioToolCallEventKind[] = ["studio.tool.started", "studio.tool.progress", "studio.tool.finished"];

/** Who made the call: the model inside an agent step, or a tool step of the graph. */
export type StudioToolCallSource = "model" | "node";

/** Who approves every tool call that asks first in a test's run (an experiment row): the tests, never a person. */
export const STUDIO_TESTS_REVIEWER_ID = "studio-tests";

/**
 * How a tool call that asked first was let run: who approved it (`studio-tests` in a test's run, where every such
 * call is approved; else the person's actor, `local` for this machine's) and the reason given, if any. Run state,
 * not content: it is kept on either content lane, as the decision's receipt is.
 */
export interface StudioToolCallApproval {
  readonly reviewerId: string;
  readonly reason: string | null;
}

/**
 * How an ask (`ask_agent`, `ask_agent_result`) went, as its result's own fields say: `done` (answered), `refused` (the
 * call, the tenancy or the asked agent's settings refused it), `not_sent` (a depth, concurrency or per-run limit held it
 * back: `ask_depth_limit`, `ask_concurrency_limit`, `ask_run_limit`), `timed_out`, `failed`, or `open` (a handle; with
 * `collectedBy`, a handle a later ask_agent_result call collected).
 */
export const STUDIO_ASK_OUTCOME_STATUSES = ["done", "refused", "not_sent", "timed_out", "failed", "open"] as const;
/** One of {@link STUDIO_ASK_OUTCOME_STATUSES}: how an ask went, as its result's own fields say. */
export type StudioAskOutcomeStatus = (typeof STUDIO_ASK_OUTCOME_STATUSES)[number];

/**
 * An ask_agent or ask_agent_result call's own outcome, read from the structured fields of its result (core's
 * askOutcome), not from its message text. The tool call itself succeeds when the ask is refused, not sent or timed
 * out (it returns a result, it does not throw), so its `ok` says nothing of the ask: this does. Run state, not
 * content: ids, names, status, code and counts, kept on either content lane. `open` is true for an ask the caller can
 * collect later with ask_agent_result; `runId` is the asked agent's run, when one answered. `collectedBy` is set on the
 * open ask (timed out, or a handle) and its open polls after an ask_agent_result call collects it; then `open` is false.
 */
export interface StudioAskOutcome {
  readonly status: StudioAskOutcomeStatus;
  readonly code: string | null;
  readonly agentId: string | null;
  readonly agentName: string | null;
  readonly sent: number | null;
  readonly limit: number | null;
  readonly runId: string | null;
  readonly open: boolean;
  /** The ask_agent_result call that collected this open ask; absent while no call collected it. With it, `open` is false. */
  readonly collectedBy?: StudioAskCollectedBy;
}

/**
 * An ask_agent_result call and an earlier call's open ask it collected: the other call's id (`callId`), and the
 * milliseconds from the asking call's start to the collection (`afterMs`). On an ask outcome (`collectedBy`) it names the
 * collecting call; on the collecting call's `studio.tool.finished` (`collects`) it names the asking call.
 */
export interface StudioAskCollectedBy {
  readonly callId: string;
  readonly afterMs: number;
  /** The collecting call's terminal outcome on `collectedBy`; absent in older records and reverse `collects` markers. */
  readonly status?: "done" | "failed" | "timed_out";
}

/**
 * How long a started ask_agent call waits for its answer (`timeoutMs`, the call's own timeoutMs argument when it set
 * one, else askAgents.timeoutMs) and how many asks its run may send (`limit`, askAgents.maxPerRun). Run settings, not
 * content: kept on either content lane. Null for a value not known.
 */
export interface StudioAskWait {
  readonly timeoutMs: number | null;
  readonly limit: number | null;
}

/** One tool call event's own fields, under the event's `metadata.toolCall`. */
export interface StudioToolCall {
  readonly callId: string;
  readonly toolName: string;
  readonly source: StudioToolCallSource;
  readonly tag: StudioToolTag | null;
  /** `studio.tool.progress`: what the tool reported. */
  readonly progress?: JsonValue;
  /** `studio.tool.finished`: whether the call succeeded, its error, and how long it ran. */
  readonly ok?: boolean;
  readonly error?: string | null;
  readonly durationMs?: number;
  /** `studio.tool.started`, local content lane only: the arguments the call runs with. */
  readonly arguments?: JsonObject;
  /**
   * `studio.tool.finished`, local content lane only: what the tool returned. An oversized result is represented by
   * `{ studioTruncated, preview, characters }`; a truncated ask answer also includes its first 200 characters in `answer`.
   */
  readonly result?: JsonValue;
  /** `studio.tool.finished`: false for a call the model planned that never ran (rejected, or refused), with `error` saying why. */
  readonly ran?: boolean;
  /**
   * A call that asked first and was approved: who approved it and why. On `studio.tool.started` (a tool step that
   * asked while it ran carries it on `studio.tool.finished`); absent for a call that did not ask.
   */
  readonly approval?: StudioToolCallApproval;
  /**
   * Beside `approval`: true when the person who approved the call changed its arguments first. Absent when they
   * approved it as it was, also when the app's own code had changed the model's arguments before (a `beforeTool`
   * middleware). Run state, not content: kept on either content lane.
   */
  readonly argumentsEdited?: true;
  /** `studio.tool.finished` of an ask_agent or ask_agent_result call: how the ask went (kept on either content lane). */
  readonly ask?: StudioAskOutcome;
  /** `studio.tool.finished`: the handle of an open ask, an open poll or a successful collection (kept on either content lane). */
  readonly askId?: string;
  /** `studio.tool.started` of an ask_agent call: how long it waits and the ask limit (kept on either content lane). */
  readonly askWait?: StudioAskWait;
  /**
   * `studio.tool.finished` of an ask_agent_result call that collected an open ask an earlier call of the run sent: that
   * call's id and the milliseconds from its start (kept on either content lane). The Calls list and the trace tree show
   * it on that call, as its `ask.collectedBy`.
   */
  readonly collects?: StudioAskCollectedBy;
}

/** A tool call event as the run stream carries it (the frame's data). */
export interface StudioToolCallEvent {
  readonly kind: StudioToolCallEventKind;
  readonly timestamp: string;
  readonly workflowId: string;
  readonly workflowRunId: string;
  readonly traceId: string;
  readonly nodeId: string;
  readonly nodeKind?: string;
  readonly metadata: { readonly toolCall: StudioToolCall };
}

/** A tool call a model asked for, by id and name. */
export interface StudioPlannedToolCall {
  readonly id: string;
  readonly name: string;
}

/** One message of a prompt, as text (other parts show as `[image]`, `[file]`, ...). */
export interface StudioPromptMessage {
  readonly role: string;
  readonly content: string;
  /** A tool message: the call it answers. */
  readonly toolCallId?: string;
  /** An assistant message: the tool calls it made. */
  readonly toolCalls?: readonly StudioPlannedToolCall[];
  /** The content was longer than Studio keeps, and was cut. */
  readonly truncated?: boolean;
}

/**
 * Where a prompt was read from. `transcript`: the conversation the runtime committed before this call (system
 * message included). `step-input`: a step's first call, read as the agent's instructions and the step's input;
 * anything the runtime adds to that first prompt (recalled memory, skills) is not in it.
 */
export type StudioPromptSource = "transcript" | "step-input";

/** What a model call was asked and answered. Kept on the local content lane only. */
export interface StudioModelCallContent {
  readonly promptSource: StudioPromptSource;
  readonly prompt: readonly StudioPromptMessage[];
  /** The model's text (empty when the call only asked for tools). */
  readonly response: string;
  readonly responseTruncated?: boolean;
  /** The reasoning summary the provider returned with the answer (OpenAI `reasoning.summary`); absent when it returned none. */
  readonly reasoningSummary?: string;
}

/**
 * The provider defaults a model call's request applied, as Core's `model.requested` trace event records them: names and
 * modes only, read from what the provider built for the request.
 */
export interface StudioAppliedDefaults {
  /** The provider family whose defaults these are (`anthropic`, `openai`). */
  readonly provider: string;
  /** `anthropic-beta` names the request carried. */
  readonly betas: readonly string[];
  /** Context-management edit names the request carried. */
  readonly contextManagement: readonly string[];
  /** The prompt-cache lifetime the request's cache markers carried (`1h`, `5m`). */
  readonly cacheTtl?: string;
  /** Tools the provider runs itself that the request carried (`web_search`, `web_fetch`, ...). */
  readonly serverTools: readonly string[];
  /** The reasoning summary mode the request asked for (`auto`, ...). */
  readonly reasoningSummary?: string;
  /** The service tier the request asked for (`priority`, ...). */
  readonly serviceTier?: string;
  /** The reasoning effort the request sent (`low`, `high`, ...), when it sent one. */
  readonly effort?: string;
  /** Where the effort came from: `run`, `agent`, `provider` or `deadline` (a run deadline's step-down). */
  readonly effortSource?: string;
  /** The lower-precedence settings the effort replaced, in order: `{ source: "agent" | "provider", effort }`. */
  readonly effortOverrides?: readonly { readonly source: string; readonly effort: string }[];
  /** What each billed default the request applied costs, keyed by the default, as the docs' billed-defaults table states it. */
  readonly costs?: Readonly<Record<string, string>>;
  /** Why the provider's default server tools are not on this request (`the agent lists no tools ...`), when that is why. */
  readonly serverToolsLeftOut?: string;
  /** The agent's own `providerDefaults` setting (`providerDefaults: false`) that a provider the app registered does not take. */
  readonly agentOptOutIgnored?: string;
  /** Defaults a `false` option or the env switch turned off (`serverTools`, `promptCacheTtl`, ...). */
  readonly optedOut: readonly string[];
  /**
   * How to turn off each default the provider turned on itself, keyed by the default (`serverTools`, `promptCacheTtl`,
   * `contextManagement`, `reasoningSummary`, `serviceTier`), worded for the way the provider was built:
   * `providerDefaults: { serverTools: false }` for a provider built from a model string, `serverTools: false` for a
   * provider built by hand. Absent in a record made before Core reported it.
   */
  readonly optOut?: Readonly<Record<string, string>>;
}

/**
 * Token counts a model reported; a count it did not report is null. A complete report adds up as
 * `inputTokens + outputTokens + reasoningTokens === totalTokens`.
 */
export interface StudioModelUsage {
  readonly inputTokens: number | null;
  /** The answer's tokens only; thinking is `reasoningTokens`. */
  readonly outputTokens: number | null;
  /**
   * Thinking tokens: generated but not returned as the answer (Gemini's thoughts). Inside `totalTokens`, not inside
   * `outputTokens`, and billed at the output rate. Absent: the model reported none.
   */
  readonly reasoningTokens?: number;
  readonly totalTokens: number | null;
}

/** Transport evidence only: never a statement about usage, pricing or settlement. */
export interface StudioGatewayEvidence {
  readonly dispatched: true | false | "unknown";
  readonly gatewayRequestId: string | null;
  readonly clientRequestId: string | null;
}

/**
 * One HTTP request, independently of whether its model invocation ever completes. `runtimeRunId`, `model` and `turn`
 * name the model invocation the request belongs to. A step-only row (a workflow step failed with evidence before or
 * outside any invocation) has none, so each is null: missing, never guessed. Every other row carries all three.
 */
export interface StudioGatewayRequest {
  readonly requestKey: string;
  readonly callId: string;
  readonly executionId: string;
  readonly runtimeRunId: string | null;
  readonly model: string | null;
  readonly turn: number | null;
  readonly phase: "pending" | "final";
  readonly evidence: StudioGatewayEvidence;
}

/** The `kind` of a `StudioModelGatewayEvent`, the early event that reports one model gateway request. */
export const STUDIO_MODEL_GATEWAY_EVENT_KIND = "studio.model.gateway";
/**
 * An early, metadata-only event about one model gateway HTTP request a workflow node made, recorded before, or
 * without, a completed model call; the request is in `metadata.gatewayRequest`.
 */
export interface StudioModelGatewayEvent {
  readonly kind: typeof STUDIO_MODEL_GATEWAY_EVENT_KIND;
  readonly timestamp: string;
  readonly workflowId: string;
  readonly workflowRunId: string;
  readonly traceId: string;
  readonly nodeId: string;
  readonly nodeKind?: string;
  readonly metadata: { readonly gatewayRequest: StudioGatewayRequest };
}

/** Own fields only, with malformed optional observations degrading rather than breaking old events. */
function gatewayField(value: unknown, key: string): unknown {
  try {
    return typeof value === "object" && value !== null && Object.hasOwn(value, key)
      ? (value as Record<string, unknown>)[key] : undefined;
  } catch { return undefined; }
}
const gatewayUlid = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
const headerControls = /[\x00-\x08\x0a-\x1f\x7f]/;
const gatewayIdentity = (value: unknown): value is string => typeof value === "string" && value.trim() !== "" && !headerControls.test(value);
// Null, and only null, stands in for a value a step-only row cannot have: undefined, a missing key and a wrong type still reject.
const gatewayRuntimeId = (value: unknown): value is string | null => value === null || gatewayIdentity(value);
const gatewayModel = (value: unknown): value is string | null => value === null || typeof value === "string";
const gatewayTurn = (value: unknown): value is number | null => value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);

/** Normalized JSON only; this browser-safe function never reads HTTP headers or provider metadata. */
export function normalizeStudioGatewayEvidence(value: unknown): StudioGatewayEvidence {
  const dispatched = gatewayField(value, "dispatched");
  const gateway = gatewayField(value, "gatewayRequestId");
  const client = gatewayField(value, "clientRequestId");
  return {
    dispatched: dispatched === true || dispatched === false ? dispatched : "unknown",
    gatewayRequestId: typeof gateway === "string" && gatewayUlid.test(gateway) ? gateway : null,
    clientRequestId: typeof client === "string" && /^[\x21-\x7e]{1,128}$/.test(client) ? client : null
  };
}

/**
 * Returns the gateway request row an untrusted value describes, read from its own fields only, or `undefined`
 * when a required field is missing or malformed. A pending row's evidence is always unknown.
 */
export function parseStudioGatewayRequest(value: unknown): StudioGatewayRequest | undefined {
  const requestKey = gatewayField(value, "requestKey"), callId = gatewayField(value, "callId");
  const executionId = gatewayField(value, "executionId"), runtimeRunId = gatewayField(value, "runtimeRunId");
  const model = gatewayField(value, "model"), turn = gatewayField(value, "turn"), phase = gatewayField(value, "phase");
  if (!gatewayIdentity(requestKey) || !gatewayIdentity(callId) || !gatewayIdentity(executionId) || !gatewayRuntimeId(runtimeRunId) ||
    !gatewayModel(model) || !gatewayTurn(turn) || (phase !== "pending" && phase !== "final")) return undefined;
  return { requestKey, callId, executionId, runtimeRunId, model, turn, phase,
    evidence: normalizeStudioGatewayEvidence(phase === "pending" ? undefined : gatewayField(value, "evidence")) };
}

/**
 * Returns the valid gateway request rows of an array, skipping malformed ones; a value that is not an array
 * gives an empty list.
 */
export function parseStudioGatewayRequests(value: unknown): readonly StudioGatewayRequest[] {
  try {
    if (!Array.isArray(value)) return [];
    const rows: StudioGatewayRequest[] = [];
    for (let i = 0; i < value.length; i++) {
      const row = parseStudioGatewayRequest(gatewayField(value, String(i)));
      if (row !== undefined) rows.push(row);
    }
    return rows;
  } catch { return []; }
}

/** Not a completed call: an early, optional metadata-only event. Invalid envelopes are ignored. */
export function parseStudioModelGatewayEvent(value: unknown): StudioModelGatewayEvent | undefined {
  if (gatewayField(value, "kind") !== STUDIO_MODEL_GATEWAY_EVENT_KIND) return undefined;
  const timestamp = gatewayField(value, "timestamp"), workflowId = gatewayField(value, "workflowId");
  const workflowRunId = gatewayField(value, "workflowRunId"), traceId = gatewayField(value, "traceId"), nodeId = gatewayField(value, "nodeId");
  if (!gatewayIdentity(timestamp) || !gatewayIdentity(workflowId) || !gatewayIdentity(workflowRunId) ||
    !gatewayIdentity(traceId) || !gatewayIdentity(nodeId)) return undefined;
  const request = parseStudioGatewayRequest(gatewayField(gatewayField(value, "metadata"), "gatewayRequest"));
  if (request === undefined || request.executionId !== workflowRunId) return undefined;
  const nodeKind = gatewayField(value, "nodeKind");
  return { kind: STUDIO_MODEL_GATEWAY_EVENT_KIND, timestamp, workflowId, workflowRunId, traceId, nodeId,
    ...(typeof nodeKind === "string" ? { nodeKind } : {}), metadata: { gatewayRequest: request } };
}

/** One settled model call of an agent step: `studio.model.called`'s `metadata.modelCall`. */
export interface StudioModelCall {
  readonly callId: string;
  readonly model: string;
  /** The runtime's turn (0 is the step's first call). */
  readonly turn: number;
  /** When the call was sent; null when the runtime streams nothing (`streaming: "off"`), so its start is unknown. */
  readonly startedAt: string | null;
  readonly durationMs: number | null;
  /** Null: the model did not report usage. */
  readonly usage: StudioModelUsage | null;
  /** USD as Studio priced the call when it recorded it: its tokens × its model's price then (prices.ts). Null: no price, or no token counts. */
  readonly costUsd: number | null;
  /**
   * The price `costUsd` was worked out from, as it was when the call was recorded (USD per million tokens; thinking is
   * billed at the output rate). Absent on a call that was not priced, and on calls recorded before Studio kept it.
   */
  readonly price?: StudioPriceRates;
  readonly toolCalls: readonly StudioPlannedToolCall[];
  /** Null on the `off` content lane: the call's prompt and text were not kept. */
  readonly content: StudioModelCallContent | null;
  /** Only requests from this validated invocation; absent for legacy Core callbacks. */
  readonly gatewayRequests?: readonly StudioGatewayRequest[];
  /** The provider defaults the call's request applied; absent when it applied none or Core did not report them. */
  readonly appliedDefaults?: StudioAppliedDefaults;
  /**
   * The error the run stopped with on this call's response (a tool the agent denies that the provider ran anyway): the call
   * was made and may be billed. Absent on a call whose response was taken.
   */
  readonly refused?: string;
  /** A request that failed without a response. Omitted for a completed response and in older call records. */
  readonly status?: "failed";
}

/** Event discriminator emitted once a model call settles. */
export const STUDIO_MODEL_CALL_EVENT_KIND = "studio.model.called";
/** The completion-event discriminator for one recorded model call. */
export type StudioModelCallEventKind = typeof STUDIO_MODEL_CALL_EVENT_KIND;

/**
 * `studio.model.delta`: text a streaming model call has sent so far, a few tokens at a time (`metadata.modelDelta`),
 * before its `studio.model.called`. Local content lane only; the runner's own `workflow.model.stream` carries lengths.
 */
export const STUDIO_MODEL_DELTA_EVENT_KIND = "studio.model.delta";
/** One streamed text chunk, identified by the model and its zero-based runtime turn. */
export interface StudioModelDelta {
  readonly model: string;
  readonly turn: number;
  readonly text: string;
  readonly callId?: string;
  readonly requestKey?: string;
  /** Where the call ran when it is not the step's own: its nested run's namespace, then `tool:<callId>` or `member:<id>`. Absent at the top level. */
  readonly ns?: readonly string[];
}

/** A model call event as the run stream carries it. */
export interface StudioModelCallEvent {
  readonly kind: StudioModelCallEventKind;
  readonly timestamp: string;
  readonly workflowId: string;
  readonly workflowRunId: string;
  readonly traceId: string;
  readonly nodeId: string;
  readonly nodeKind?: string;
  readonly metadata: { readonly modelCall: StudioModelCall };
}

const tagSchema: StudioJsonSchema = { anyOf: [{ enum: [...STUDIO_TOOL_TAGS] }, { type: "null" }] };
const text: StudioJsonSchema = { type: "string", minLength: 1 };

/** JSON Schemas of the tool call shapes, merged into the OpenAPI components. */
export const STUDIO_CALL_COMPONENT_SCHEMAS: Readonly<Record<string, StudioJsonSchema>> = {
  StudioToolApproval: {
    type: "object", additionalProperties: false, required: ["toolName", "callId", "inputSchema", "tag", "risk"],
    properties: {
      toolName: text, callId: text, inputSchema: { anyOf: [{ type: "object" }, { type: "null" }] }, tag: tagSchema, risk: { type: ["string", "null"] }
    }
  },
  StudioToolCallApproval: {
    type: "object", additionalProperties: false, required: ["reviewerId", "reason"],
    properties: { reviewerId: text, reason: { type: ["string", "null"] } }
  },
  StudioAskOutcome: {
    type: "object", additionalProperties: false, required: ["status", "code", "agentId", "agentName", "sent", "limit", "runId", "open"],
    properties: {
      status: { enum: [...STUDIO_ASK_OUTCOME_STATUSES] }, code: { type: ["string", "null"] }, agentId: { type: ["string", "null"] },
      agentName: { type: ["string", "null"] }, sent: { type: ["integer", "null"], minimum: 0 }, limit: { type: ["integer", "null"], minimum: 0 },
      runId: { type: ["string", "null"] }, open: { type: "boolean" }, collectedBy: { $ref: "#/components/schemas/StudioAskCollectedBy" }
    }
  },
  StudioAskCollectedBy: {
    type: "object", additionalProperties: false, required: ["callId", "afterMs"],
    properties: { callId: text, afterMs: { type: "number", minimum: 0 }, status: { enum: ["done", "failed", "timed_out"] } }
  },
  StudioAskWait: {
    type: "object", additionalProperties: false, required: ["timeoutMs", "limit"],
    properties: { timeoutMs: { type: ["number", "null"], minimum: 0 }, limit: { type: ["integer", "null"], minimum: 0 } }
  },
  StudioToolCall: {
    type: "object", additionalProperties: false, required: ["callId", "toolName", "source", "tag"],
    properties: {
      callId: text, toolName: text, source: { enum: ["model", "node"] }, tag: tagSchema, progress: {}, ok: { type: "boolean" },
      error: { type: ["string", "null"] }, durationMs: { type: "number", minimum: 0 }, arguments: { type: "object" }, result: {},
      ran: { type: "boolean" }, approval: { $ref: "#/components/schemas/StudioToolCallApproval" }, argumentsEdited: { const: true }, ask: { $ref: "#/components/schemas/StudioAskOutcome" },
      askId: { type: "string", minLength: 1, maxLength: 200 }, askWait: { $ref: "#/components/schemas/StudioAskWait" }, collects: { $ref: "#/components/schemas/StudioAskCollectedBy" }
    }
  },
  StudioToolCallEvent: {
    type: "object", additionalProperties: false, required: ["kind", "timestamp", "workflowId", "workflowRunId", "traceId", "nodeId", "metadata"],
    properties: {
      kind: { enum: [...STUDIO_TOOL_CALL_EVENT_KINDS] }, timestamp: text, workflowId: text, workflowRunId: text, traceId: text, nodeId: text,
      nodeKind: text,
      metadata: {
        type: "object", additionalProperties: false, required: ["toolCall"], properties: { toolCall: { $ref: "#/components/schemas/StudioToolCall" } }
      }
    }
  }
};

const count: StudioJsonSchema = { type: ["integer", "null"], minimum: 0 };
const planned: StudioJsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } }
};

/** JSON Schemas of the model call shapes, merged into the OpenAPI components. */
export const STUDIO_MODEL_CALL_COMPONENT_SCHEMAS: Readonly<Record<string, StudioJsonSchema>> = {
  StudioGatewayEvidence: {
    type: "object", additionalProperties: false, required: ["dispatched", "gatewayRequestId", "clientRequestId"],
    properties: {
      dispatched: { enum: [true, false, "unknown"] },
      gatewayRequestId: { anyOf: [{ type: "string", pattern: "^[0-7][0-9A-HJKMNP-TV-Z]{25}$" }, { type: "null" }] },
      clientRequestId: { anyOf: [{ type: "string", pattern: "^[!-~]{1,128}$" }, { type: "null" }] }
    }
  },
  StudioGatewayRequest: {
    type: "object", additionalProperties: false,
    required: ["requestKey", "callId", "executionId", "runtimeRunId", "model", "turn", "phase", "evidence"],
    properties: {
      // runtimeRunId, model and turn stay required; null marks a step-only row that has no model invocation.
      requestKey: text, callId: text, executionId: text, runtimeRunId: { anyOf: [text, { type: "null" }] }, model: { type: ["string", "null"] },
      turn: { type: ["integer", "null"], minimum: 0 }, phase: { enum: ["pending", "final"] },
      evidence: { $ref: "#/components/schemas/StudioGatewayEvidence" }
    }
  },
  StudioModelGatewayEvent: {
    type: "object", additionalProperties: false, required: ["kind", "timestamp", "workflowId", "workflowRunId", "traceId", "nodeId", "metadata"],
    properties: {
      kind: { const: STUDIO_MODEL_GATEWAY_EVENT_KIND }, timestamp: text, workflowId: text, workflowRunId: text, traceId: text, nodeId: text, nodeKind: text,
      metadata: { type: "object", additionalProperties: false, required: ["gatewayRequest"],
        properties: { gatewayRequest: { $ref: "#/components/schemas/StudioGatewayRequest" } } }
    }
  },
  StudioPromptMessage: {
    type: "object", additionalProperties: false, required: ["role", "content"],
    properties: {
      role: text, content: { type: "string" }, toolCallId: { type: "string" }, toolCalls: { type: "array", items: planned }, truncated: { type: "boolean" }
    }
  },
  StudioModelCallContent: {
    type: "object", additionalProperties: false, required: ["promptSource", "prompt", "response"],
    properties: {
      promptSource: { enum: ["transcript", "step-input"] }, prompt: { type: "array", items: { $ref: "#/components/schemas/StudioPromptMessage" } },
      response: { type: "string" }, responseTruncated: { type: "boolean" }, reasoningSummary: { type: "string" }
    }
  },
  StudioAppliedDefaults: {
    type: "object", additionalProperties: false, required: ["provider", "betas", "contextManagement", "serverTools", "optedOut"],
    properties: {
      provider: { type: "string" }, betas: { type: "array", items: { type: "string" } }, contextManagement: { type: "array", items: { type: "string" } },
      cacheTtl: { type: "string" }, serverTools: { type: "array", items: { type: "string" } }, reasoningSummary: { type: "string" },
      serviceTier: { type: "string" }, effort: { type: "string" }, effortSource: { type: "string" },
      effortOverrides: {
        type: "array",
        items: { type: "object", additionalProperties: false, required: ["source", "effort"], properties: { source: { type: "string" }, effort: { type: "string" } } }
      },
      optedOut: { type: "array", items: { type: "string" } },
      optOut: { type: "object", additionalProperties: { type: "string" } }, costs: { type: "object", additionalProperties: { type: "string" } },
      serverToolsLeftOut: { type: "string" }, agentOptOutIgnored: { type: "string" }
    }
  },
  StudioModelCall: {
    type: "object", additionalProperties: false,
    required: ["callId", "model", "turn", "startedAt", "durationMs", "usage", "costUsd", "toolCalls", "content"],
    properties: {
      callId: text, model: { type: "string" }, turn: { type: "integer", minimum: 0 }, startedAt: { type: ["string", "null"] },
      durationMs: { type: ["number", "null"], minimum: 0 },
      usage: {
        anyOf: [{ type: "null" }, {
          type: "object", additionalProperties: false, required: ["inputTokens", "outputTokens", "totalTokens"],
          properties: { inputTokens: count, outputTokens: count, reasoningTokens: { type: "integer", minimum: 0 }, totalTokens: count }
        }]
      },
      costUsd: { type: ["number", "null"], minimum: 0 }, price: { $ref: "#/components/schemas/StudioPriceRates" }, toolCalls: { type: "array", items: planned },
      content: { anyOf: [{ type: "null" }, { $ref: "#/components/schemas/StudioModelCallContent" }] },
      gatewayRequests: { type: "array", items: { $ref: "#/components/schemas/StudioGatewayRequest" } },
      appliedDefaults: { $ref: "#/components/schemas/StudioAppliedDefaults" }, refused: { type: "string" }, status: { const: "failed" }
    }
  },
  StudioModelCallEvent: {
    type: "object", additionalProperties: false, required: ["kind", "timestamp", "workflowId", "workflowRunId", "traceId", "nodeId", "metadata"],
    properties: {
      kind: { const: STUDIO_MODEL_CALL_EVENT_KIND }, timestamp: text, workflowId: text, workflowRunId: text, traceId: text, nodeId: text, nodeKind: text,
      metadata: {
        type: "object", additionalProperties: false, required: ["modelCall"], properties: { modelCall: { $ref: "#/components/schemas/StudioModelCall" } }
      }
    }
  }
};

/** Whether a stream event is a model call event (by its kind). */
export function isStudioModelCallEventKind(kind: unknown): kind is StudioModelCallEventKind {
  return kind === STUDIO_MODEL_CALL_EVENT_KIND;
}

/** Whether a stream event is a tool call event (by its kind). */
export function isStudioToolCallEventKind(kind: unknown): kind is StudioToolCallEventKind {
  return typeof kind === "string" && (STUDIO_TOOL_CALL_EVENT_KINDS as readonly string[]).includes(kind);
}

/** A tool call event from a stream frame's data; throws for one that claims the kind and breaks the shape. */
export function parseStudioToolCallEvent(value: unknown): StudioToolCallEvent {
  if (!isJsonObject(value) || !isStudioToolCallEventKind(value.kind)) throw new StudioProtocolError("invalid_run", "not a tool call event");
  for (const field of ["timestamp", "workflowId", "workflowRunId", "traceId", "nodeId"] as const) {
    if (typeof value[field] !== "string" || value[field] === "") throw new StudioProtocolError("invalid_run", `tool call event requires ${field}`);
  }
  const call = isJsonObject(value.metadata) ? value.metadata.toolCall : undefined;
  if (!isJsonObject(call) || typeof call.callId !== "string" || typeof call.toolName !== "string" ||
    (call.source !== "model" && call.source !== "node") || !(call.tag === null || (STUDIO_TOOL_TAGS as readonly unknown[]).includes(call.tag))) {
    throw new StudioProtocolError("invalid_run", "tool call event requires metadata.toolCall with callId, toolName, source and tag");
  }
  if (call.ok !== undefined && typeof call.ok !== "boolean") throw new StudioProtocolError("invalid_run", "toolCall.ok must be a boolean");
  if (call.progress !== undefined && !isJsonValue(call.progress)) throw new StudioProtocolError("invalid_run", "toolCall.progress must be JSON");
  if (call.approval !== undefined && !isStudioToolCallApproval(call.approval)) {
    throw new StudioProtocolError("invalid_run", "toolCall.approval must name its reviewerId and reason");
  }
  if (call.argumentsEdited !== undefined && call.argumentsEdited !== true) {
    throw new StudioProtocolError("invalid_run", "toolCall.argumentsEdited must be true when it is there");
  }
  if (call.ask !== undefined && !isStudioAskOutcome(call.ask)) {
    throw new StudioProtocolError("invalid_run", "toolCall.ask must be an ask outcome (status, code, agentId, agentName, sent, limit, runId, open, and optionally collectedBy with open false)");
  }
  if (Object.hasOwn(call, "askId") && (typeof call.askId !== "string" || call.askId.length === 0 || call.askId.length > 200)) {
    throw new StudioProtocolError("invalid_run", "toolCall.askId must be a string of 1 to 200 characters");
  }
  if (call.collects !== undefined && !isStudioAskCollectedBy(call.collects)) {
    throw new StudioProtocolError("invalid_run", "toolCall.collects must name the call whose ask it collected (callId, afterMs)");
  }
  if (call.askWait !== undefined && !isStudioAskWait(call.askWait)) {
    throw new StudioProtocolError("invalid_run", "toolCall.askWait must be an ask wait (timeoutMs, limit)");
  }
  return value as unknown as StudioToolCallEvent;
}

/** Whether a value is an ask's wait as `StudioAskWait` describes it: both fields present, none other. */
export function isStudioAskWait(value: unknown): value is StudioAskWait {
  return isJsonObject(value) && (value.timeoutMs === null || (typeof value.timeoutMs === "number" && Number.isFinite(value.timeoutMs) && value.timeoutMs >= 0)) &&
    nullableCount(value.limit) && Object.keys(value).length === 2 && Object.hasOwn(value, "timeoutMs") && Object.hasOwn(value, "limit");
}

const ASK_OUTCOME_FIELDS = new Set(["status", "code", "agentId", "agentName", "sent", "limit", "runId", "open"]);
const ASK_OUTCOME_OPTIONAL_FIELDS = new Set(["collectedBy"]);
const nullableString = (value: unknown) => value === null || typeof value === "string";
const nullableCount = (value: unknown) => value === null || (typeof value === "number" && Number.isInteger(value) && value >= 0);

/**
 * Whether a value is an ask's outcome as `StudioAskOutcome` describes it: every field present, `collectedBy` optional
 * (and with it `open` false: a collected ask is not open), none other.
 */
export function isStudioAskOutcome(value: unknown): value is StudioAskOutcome {
  // The own keys are checked first, so no read below reaches Object.prototype (an inherited getter is not run).
  if (!isJsonObject(value)) return false;
  const keys = Object.keys(value);
  const required = keys.filter((key) => ASK_OUTCOME_FIELDS.has(key)).length;
  return required === ASK_OUTCOME_FIELDS.size && keys.every((key) => ASK_OUTCOME_FIELDS.has(key) || ASK_OUTCOME_OPTIONAL_FIELDS.has(key)) &&
    Object.hasOwn(value, "status") && (STUDIO_ASK_OUTCOME_STATUSES as readonly unknown[]).includes(value.status) &&
    nullableString(value.code) && Object.hasOwn(value, "agentId") && nullableString(value.agentId) && nullableString(value.agentName) &&
    nullableCount(value.sent) && nullableCount(value.limit) && nullableString(value.runId) && typeof value.open === "boolean" &&
    (!Object.hasOwn(value, "collectedBy") || (value.open === false && isStudioAskCollectedBy(value.collectedBy)));
}

/** Whether a value is `StudioAskCollectedBy`: a call ID, nonnegative elapsed time and optional terminal outcome. */
export function isStudioAskCollectedBy(value: unknown): value is StudioAskCollectedBy {
  if (!isJsonObject(value)) return false;
  if (!(Object.keys(value).every((key) => key === "callId" || key === "afterMs" || key === "status") &&
    Object.hasOwn(value, "callId") && Object.hasOwn(value, "afterMs") && typeof value.callId === "string" && value.callId !== "" &&
    typeof value.afterMs === "number" && Number.isFinite(value.afterMs) && value.afterMs >= 0)) return false;
  if (Object.hasOwn(value, "status")) {
    const status = value.status;
    return status === "done" || status === "failed" || status === "timed_out";
  }
  return true;
}

function collectionFields(by: StudioAskCollectedBy) {
  const status = Object.hasOwn(by, "status") ? by.status : undefined;
  return { callId: by.callId, afterMs: by.afterMs, ...(status === undefined ? {} : { status }) };
}

/**
 * An open ask as collected by a later ask_agent_result call (`by`, as that call's `collects` names the asking call in
 * reverse): `open` false and `collectedBy` set; `status`, `code` and the other fields stay as they were. Undefined for
 * no ask, an ask that is not open, or one a call collected already, so the first collect seen is the one named. Every
 * view that folds a run's events applies it after the fold, so the order the two calls' events came in does not matter.
 */
export function collectedAsk(ask: StudioAskOutcome | undefined, by: StudioAskCollectedBy): StudioAskOutcome | undefined {
  if (ask === undefined || !ask.open || ask.collectedBy !== undefined) return undefined;
  return { ...ask, open: false, collectedBy: collectionFields(by) };
}

/**
 * A collected ask's tool result as a view shows it: a result with `open` true, or a running result that omits `open`,
 * gets `open` false and the collection marker; its `status` and `code` stay as the model was told when the call
 * returned. A timed-out result's `message` describes the later collection outcome and drops advice for a pending ask.
 * Other result messages are left as recorded. The run's
 * stored step output and the model's history keep the result as it was returned.
 */
export function collectedResult(result: JsonValue, by: StudioAskCollectedBy | undefined): JsonValue;
export function collectedResult(result: JsonValue | undefined, by: StudioAskCollectedBy | undefined): JsonValue | undefined;
export function collectedResult(result: JsonValue | undefined, by: StudioAskCollectedBy | undefined): JsonValue | undefined {
  if (by === undefined || !isJsonObject(result)) return result;
  const open = Object.hasOwn(result, "open") ? result.open === true : Object.hasOwn(result, "status") && result.status === "running";
  if (!open) return result;
  const message = Object.hasOwn(result, "status") && result.status === "timed_out" && Object.hasOwn(result, "message") && typeof result.message === "string"
    ? { message: collectedTimeoutMessage(result.message, by) } : {};
  return { ...result, ...message, open: false, collectedBy: collectionFields(by) };
}

/** The sentence a timed-out ask's message names its asker in ("The ask stayed open for Trip Planner to collect."). */
const OPEN_SENTENCE = /The ask stayed open for (.+?) to collect\./;
/** The sentence said only while the ask is open ("If Trip Planner replies before collecting it, ..."), on its own line or after another sentence. */
const PENDING_SENTENCE = /(?:^|\s+)If .+? replies before collecting it, .+? can collect the answer in a later request of this session\./g;

function collectedTimeoutMessage(message: string, by: StudioAskCollectedBy): string {
  const when = `${by.callId}, ${(by.afterMs / 1000).toFixed(1)} s after the ask`;
  const status = Object.hasOwn(by, "status") ? by.status : undefined;
  const settlement = (caller?: string) => {
    if (status === "failed" || status === "timed_out") {
      const outcome = status === "failed" ? "failed: no answer was returned" : "timed out without an answer";
      return caller === undefined ? `The collect in ${when} ${outcome}.`
        : `${caller} tried to collect the answer in ${when}, but the collect ${outcome}.`;
    }
    if (status === "done") return caller === undefined ? `The answer was collected in ${when}.` : `${caller} collected the answer in ${when}.`;
    const request = caller === undefined ? "A collect request was made" : `${caller} made a collect request`;
    return `${request} in ${when}. The outcome was not recorded.`;
  };
  const history = "The ask stayed open after the timeout.";
  const lines = message.split("\n").map((line) => line.replace(PENDING_SENTENCE, "")).filter((line) => line !== "");
  const at = lines.findIndex((line) => OPEN_SENTENCE.test(line));
  if (at < 0) return [...lines, `${history} ${settlement()}`].join("\n");
  lines[at] = lines[at]!.replace(OPEN_SENTENCE, (_sentence, caller: string) => `${history} ${settlement(caller)}`);
  return lines.join("\n");
}

/** Whether a value is a tool call's approval: a reviewer id, and a reason or null. */
export function isStudioToolCallApproval(value: unknown): value is StudioToolCallApproval {
  return isJsonObject(value) && typeof value.reviewerId === "string" && value.reviewerId !== "" &&
    (value.reason === null || typeof value.reason === "string") && Object.keys(value).every((key) => key === "reviewerId" || key === "reason");
}

/** A decision's edited arguments: a JSON object (400 otherwise). Whether they fit the tool is the server's check (422). */
export function parseStudioToolEdits(value: unknown): JsonObject {
  if (!isJsonObject(value)) {
    throw new StudioProtocolError("invalid_request", "edits must be a JSON object: the tool call's arguments as edited", 400, { field: "edits" });
  }
  return value;
}
