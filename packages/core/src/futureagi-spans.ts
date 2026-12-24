/**
 * TRACE-FI — Omega trace events as the spans Future AGI ingests.
 *
 * Future AGI receives OTLP/HTTP at `/tracer/v1/traces` and needs two things the generic OTLP export
 * does not give it. Every `resourceSpans` entry must carry the resource attributes `project_name` and
 * `project_type`, or the collector answers 400. And the platform reads a span's kind, input, output,
 * model and token counts from the traceAI attribute names (github.com/future-agi/traceAI):
 * `fi.span.kind`, `input.value` / `output.value`, `llm.model_name`, `llm.provider`,
 * `llm.token_count.*`, `llm.input_messages.N.message.*`, `llm.output_messages.N.message.*`,
 * `tool.name`, `session.id`, `user.id`. Its ingestion also accepts the newer `gen_ai.*` aliases; the
 * names here are the ones its converter checks first.
 *
 * The span STRUCTURE (which spans exist, their parents, start and end times, status) is the canonical
 * mapping in `tracing.ts`, reused as is. This module replaces only the attributes. Prompts, answers
 * and tool input and output come from the run content the runtime attaches beside each event
 * (`trace-detail.ts`), never from event data, and go out only when `captureContent` is on, through
 * the redacting, truncating `ContentEncoder` (`futureagi-content.ts`).
 *
 * Pure: no I/O.
 */

import {
  OTEL_SPAN_ATTRIBUTE_ALLOWLIST,
  toOtlpWireId,
  type OtelEgressEncodedRequest,
  type OtlpTraceExportRequest
} from "./otel-egress.js";
import { OTLP_SPAN_KIND, OTLP_STATUS_CODE, type OtlpAnyValue, type OtlpKeyValue, type OtlpSpan } from "./otel-export.js"; import { omegaVersion } from "./omega-version.js";
import { GEN_AI_DOUBLE_ATTRIBUTES, genAiToken } from "./runtime-model-response-telemetry.js";
import { FAILED_RUN_LABEL, genAiTextAttr, traceRunSpanId } from "./otel-genai-spans.js";
import { runCostAttributes } from "./otel-genai-cost.js";
import { genAiEvaluationEventsBySpan } from "./otel-genai-content.js";
import { JSON_TEXT_REDACTION_MAX_CHARS } from "./json-text-redaction.js";
import { redactSecretsInText } from "./secret-redaction.js";
import { ownField } from "./own-fields.js";
import { compact, ContentEncoder, contentText, flattenMessages, messageJson } from "./futureagi-content.js";
import { isSameToolCall } from "./tool-call-pairing.js";
import { traceEventDetail } from "./trace-detail.js";
import { deploymentServiceVersion, type DeploymentIdentity } from "./trace-context/deployment-identity.js";
import { mergeRunSessions, runSessionIds, sharedSessionId, stampSpanIdentity } from "./trace-context/span-identity.js";
import { toOpenTelemetryGenAISpans, type OTelGenAISpan } from "./tracing.js";
import type { JsonObject, JsonValue, Message, TraceEvent } from "./types.js";

/** The Future AGI project type Omega reports: an observability project. */
export const FUTURE_AGI_PROJECT_TYPE = "observe" as const;

const DEFAULT_PROJECT_NAME = "omega";
const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024;

/** How Omega trace events become Future AGI spans. */
export interface FutureAgiSpanOptions {
  /**
   * The `project_name` resource attribute for every trace. When absent or blank, each trace is named
   * after the `name` of the agent whose `run.started` comes first, then that agent's id, then `omega`.
   */
  readonly projectName?: string;
  /**
   * Send prompts, answers, tool input and output, and other free text (the user id, a failed run's
   * error text, provider fallback errors). When false, spans carry structure, timing, names, token
   * counts and ids only.
   *
   * @default false
   */
  readonly captureContent?: boolean;
  /** Supply exact secret values of at least 8 characters for literal replacement with `[redacted]` before JSON text is parsed. JSON escaping can prevent a match, and later JSON reserialization can expose a supplied value. */
  readonly secretValues?: readonly string[];
  /**
   * Longest content value sent, in characters. A longer value is cut and ends with
   * `…[truncated N chars]`; only the part that is sent, and a margin past it, is scanned for secrets.
   * A model span's message history holds at most four times this many characters: the leading system
   * messages and the newest messages, with the number left out in `omega.llm.input_messages.omitted`.
   *
   * @default 16000
   */
  readonly maxValueChars?: number;
  /**
   * Largest POST body `encodeFutureAgiTrace` builds, in bytes. A trace that is larger is split into
   * several bodies with the same resource; a single span larger than this is sent on its own.
   *
   * @default 8388608 (8 MiB)
   */
  readonly maxBodyBytes?: number;
  /**
   * The `service.version` resource attribute and the scope version. A deployment's default is `r<n>`.
   *
   * @default this Omega release
   */
  readonly serviceVersion?: string;
  /** The deployment, stamped on every span as `omega.deployment.*` and `omega.run.source`. */
  readonly deployment?: DeploymentIdentity;
}

/**
 * The project a trace is reported under: `options.projectName`, else the name of the agent whose
 * `run.started` comes first, else that agent's id, else `omega`.
 */
export function futureAgiProjectName(events: readonly TraceEvent[], options: FutureAgiSpanOptions = {}): string {
  const fixed = options.projectName?.trim();
  if (fixed) return fixed;
  const started = byTime(events).find((event) => event.kind === "run.started");
  if (started === undefined) return DEFAULT_PROJECT_NAME;
  return genAiTextAttr(ownField(traceEventDetail(started) ?? {}, "agentName"), 128)?.trim() || genAiToken(ownField(started.data, "agentId")) || DEFAULT_PROJECT_NAME;
}

/**
 * Maps trace events to one OTLP export request in the Future AGI shape: one `resourceSpans` entry per
 * project, each with `project_name`, `project_type` `observe`, `service.name` and the `@omega/core`
 * scope. Events of several traces may be passed together; an event passed twice (the same `id`)
 * counts once.
 *
 * @param context - Events of the same traces that are not sent now (held back while their spans are
 * open), read only for each run's session, so every span sent carries its run's `session.id`.
 */
export function toFutureAgiTraceRequest(
  events: readonly TraceEvent[], options: FutureAgiSpanOptions = {}, context: readonly TraceEvent[] = []
): OtlpTraceExportRequest {
  const byProject = new Map<string, { spans: OtlpSpan[]; sessions: string[] }>();
  const contextSessions = runSessionIds(context);
  for (const traceEvents of groupByTrace(events)) {
    const sessions = mergeRunSessions(runSessionIds(traceEvents), contextSessions);
    const spans = futureAgiSpans(traceEvents, options, sessions, context);
    if (spans.length === 0) continue;
    const project = futureAgiProjectName(traceEvents, options);
    const entry = byProject.get(project) ?? { spans: [], sessions: [] };
    byProject.set(project, { spans: [...entry.spans, ...spans], sessions: [...entry.sessions, ...sessions.values()] });
  }
  const scopeVersion = options.serviceVersion ?? omegaVersion();
  const version = options.serviceVersion ?? deploymentServiceVersion(options.deployment) ?? scopeVersion;
  return {
    resourceSpans: [...byProject].map(([project, { spans, sessions }]) => {
      const session = sharedSessionId(sessions);
      return {
        resource: {
          attributes: keyValues({
            "service.name": project,
            "service.version": version,
            "telemetry.sdk.name": "omega",
            project_name: project,
            project_type: FUTURE_AGI_PROJECT_TYPE,
            ...(session !== undefined ? { session_name: session } : {})
          })
        },
        scopeSpans: [{ scope: { name: "@omega/core", version: scopeVersion }, spans }]
      };
    })
  };
}

/**
 * {@link toFutureAgiTraceRequest} as JSON POST bodies no larger than `options.maxBodyBytes`, each
 * with the span count it carries. Returns an empty list when the events make no span.
 */
export function encodeFutureAgiTrace(
  events: readonly TraceEvent[], options: FutureAgiSpanOptions = {}, context: readonly TraceEvent[] = []
): OtelEgressEncodedRequest[] {
  const budget = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const bodies: OtelEgressEncodedRequest[] = [];
  for (const entry of toFutureAgiTraceRequest(events, options, context).resourceSpans) {
    const scope = entry.scopeSpans[0];
    if (scope === undefined) continue;
    const bodyOf = (spans: OtlpSpan[]): string =>
      JSON.stringify({ resourceSpans: [{ resource: entry.resource, scopeSpans: [{ scope: scope.scope, spans }] }] });
    const overhead = Buffer.byteLength(bodyOf([]));
    let chunk: OtlpSpan[] = [];
    let size = overhead;
    for (const span of scope.spans) {
      const spanSize = Buffer.byteLength(JSON.stringify(span)) + 1;
      if (chunk.length > 0 && size + spanSize > budget) {
        bodies.push({ body: bodyOf(chunk), spanCount: chunk.length });
        chunk = [];
        size = overhead;
      }
      chunk.push(span);
      size += spanSize;
    }
    if (chunk.length > 0) bodies.push({ body: bodyOf(chunk), spanCount: chunk.length });
  }
  return bodies;
}

function futureAgiSpans(
  events: readonly TraceEvent[], options: FutureAgiSpanOptions, sessions: ReadonlyMap<string, string>, context: readonly TraceEvent[] = []
): OtlpSpan[] {
  const sorted = byTime(events);
  const content = new ContentEncoder(options);
  const values = (Object.hasOwn(options, "secretValues") ? options.secretValues : undefined) ?? [];
  // Redact before the canonical mapper truncates; retain original events for content-detail lookup.
  const metadataEvents = values.length === 0 ? sorted : sorted.map((event) => {
    const kind = Object.hasOwn(event, "kind") ? event.kind : undefined;
    const field = kind === "run.started" ? "agentDescription" : kind === "tool.started" ? "toolDescription" : undefined;
    const data = Object.hasOwn(event, "data") ? event.data : undefined;
    if (field === undefined || data === undefined || !Object.hasOwn(data, field)) return event;
    const value = data[field];
    if (typeof value !== "string" || value.length > JSON_TEXT_REDACTION_MAX_CHARS) return event;
    return { ...event, data: { ...data, [field]: redactSecretsInText(value, { values }) } };
  });
  const errors = content.capture ? otherRunErrors(sorted) : undefined;
  const evaluations = genAiEvaluationEventsBySpan(sorted); // captureContent's default must not opt in judge reasons.
  // A caller encoding one span at a time passes a run's root events alone with the whole trace as context: the root's
  // run-level cost then comes from that run's context events, so it equals the whole-trace encoding.
  // An event passed twice (the same `id`) counts once, first occurrence wins, as in groupByTrace.
  const runs = groupByRun(sorted), contextRuns = new Map<string, TraceEvent[]>(), contextIds = new Set<string>();
  for (const event of context) {
    const runId = Object.hasOwn(event, "runId") ? event.runId : undefined;
    if (typeof runId !== "string" || contextIds.has(event.id)) continue;
    contextIds.add(event.id);
    const runEvents = contextRuns.get(runId);
    if (runEvents === undefined) contextRuns.set(runId, [event]);
    else runEvents.push(event);
  }
  return toOpenTelemetryGenAISpans(metadataEvents).map((rawSpan) => {
    const runId = rawSpan.attributes["omega.run.id"], runContext = typeof runId === "string" ? contextRuns.get(runId) : undefined;
    const error = typeof runId === "string" ? errors?.get(runId) : undefined;
    // The run root is the run's invoke_agent span (only it carries run-level cost); a caller trace parent may parent it.
    const runRoot = rawSpan.attributes["gen_ai.operation.name"] === "invoke_agent" && Object.hasOwn(rawSpan.attributes, "omega.usage.cost_usd");
    const span = runRoot && runContext !== undefined
      ? { ...rawSpan, attributes: { ...rawSpan.attributes, ...runCostAttributes(byTime(runContext)) } }
      : error !== undefined && isOtherRunRoot(rawSpan) ? { ...rawSpan, status: { code: "ERROR" as const, message: error } } : rawSpan;
    const encoded = encodeSpan(span, (typeof runId === "string" ? runs.get(runId) : undefined) ?? [], content, options.deployment, sessions);
    return evaluations.has(span.spanId) ? { ...encoded, events: [
      ...(encoded.events ?? []).filter((event) => event.name !== "gen_ai.evaluation.result"), ...evaluations.get(span.spanId)!
    ] } : encoded;
  });
}

/** `events`: those of the span's own run, in time order. */
function encodeSpan(
  span: OTelGenAISpan & Pick<OtlpSpan, "traceState">, events: readonly TraceEvent[], content: ContentEncoder, deployment: DeploymentIdentity | undefined, sessions: ReadonlyMap<string, string>
): OtlpSpan {
  const operation = stringOf(ownField(span.attributes, "gen_ai.operation.name"));
  const own = operation === "evaluate" ? { ...baseAttributes(span), "fi.span.kind": "EVALUATOR" } :
    isOtherRunRoot(span) ? { ...baseAttributes(span), "fi.span.kind": "CHAIN" } :
    operation === "retrieval"
      // Measured recalls carry only sanitized attributes, never raw event data even with content capture.
      ? { ...baseAttributes(span), "fi.span.kind": "RETRIEVER" }
      : operation === "invoke_agent" || span.parentSpanId === undefined
        ? agentAttributes(span, events, content)
        : operation === "chat"
          ? llmAttributes(span, events, content)
          : operation === "execute_tool"
            ? toolAttributes(span, events, content)
            : pointAttributes(span, events, content);
  const attributes = stampSpanIdentity(own, deployment, sessions);
  return {
    traceId: toOtlpWireId(span.traceId, 32),
    spanId: toOtlpWireId(span.spanId, 16),
    ...(span.parentSpanId !== undefined ? { parentSpanId: toOtlpWireId(span.parentSpanId, 16) } : {}),
    ...(span.traceState !== undefined ? { traceState: span.traceState } : {}),
    name: span.name,
    kind: span.kind === "CLIENT" ? OTLP_SPAN_KIND.CLIENT : OTLP_SPAN_KIND.INTERNAL,
    startTimeUnixNano: unixNano(span.startTime),
    endTimeUnixNano: unixNano(span.endTime),
    attributes: keyValues(attributes),
    status: {
      code: OTLP_STATUS_CODE[span.status.code],
      ...(span.status.message ? { message: content.capture ? content.text(span.status.message) : FAILED_RUN_LABEL } : {})
    },
    // Event names and times only: the event data stays in the process.
    ...(span.events !== undefined
      ? { events: span.events.map((item) => ({ name: item.name, timeUnixNano: unixNano(item.timestamp), attributes: [] })) }
      : {})
  };
}

/**
 * The canonical span's attributes that are on the OTLP allowlist (ids, counts and closed labels), minus
 * the provider label `omega`, which would read as a model vendor. Free text the canonical mapping
 * carries, such as the routing fallback errors, never passes here; content goes through the encoder.
 */
function baseAttributes(span: OTelGenAISpan): JsonObject {
  return Object.fromEntries(
    Object.entries(span.attributes).filter(([key]) => key !== "gen_ai.provider.name" && OTEL_SPAN_ATTRIBUTE_ALLOWLIST.has(key))
  ) as JsonObject;
}

function agentAttributes(span: OTelGenAISpan, events: readonly TraceEvent[], content: ContentEncoder): JsonObject {
  const runId = stringOf(span.attributes["omega.run.id"]);
  const runEvents = events.filter((event) => event.runId === runId);
  const started = traceEventDetailOf(runEvents.find((event) => event.kind === "run.started"));
  const finished = traceEventDetailOf([...runEvents].reverse().find((event) => event.kind === "run.finished"));
  const agentName = genAiTextAttr(ownField(span.attributes, "gen_ai.agent.name") ?? ownField(started ?? {}, "agentName"), 128);
  return {
    ...baseAttributes(span),
    "fi.span.kind": "AGENT",
    ...(agentName ? { "gen_ai.agent.name": agentName } : {}),
    // A user id may be an email address: it is content, not an opaque id.
    ...(content.capture && started?.userId ? { "user.id": content.text(started.userId) } : {}),
    ...content.io("input", started?.input !== undefined ? contentText(started.input) : undefined, "text"),
    ...content.io("output", finished?.output !== undefined ? contentText(finished.output) : undefined, "text")
  };
}

function llmAttributes(span: OTelGenAISpan, events: readonly TraceEvent[], content: ContentEncoder): JsonObject {
  const runId = stringOf(span.attributes["omega.run.id"]);
  const turn = span.attributes["omega.turn"];
  const request = events.find(
    (event) => event.runId === runId && event.kind === "model.requested" && event.timestamp === span.startTime && event.data.turn === turn
  );
  const response = events.find(
    (event) =>
      event.runId === runId && event.kind === "model.responded" && event.data.turn === turn && event.timestamp >= span.startTime
  );
  // The provider that answered: the route a model router took, else the provider the runtime called
  // (a promoted route policy can differ from agent.model), else the agent's model.
  const model =
    stringOf(span.attributes["omega.model.selected_provider_id"]) ??
    stringOf(request?.data.providerId) ??
    stringOf(request?.data.model) ??
    stringOf(span.attributes["gen_ai.request.model"]);
  const separator = model?.indexOf(":") ?? -1;
  const vendor = model !== undefined && separator > 0 ? model.slice(0, separator) : undefined;
  const usage = objectOf(response?.data.usage);
  const input = numberOf(usage?.inputTokens);
  const output = numberOf(usage?.outputTokens);
  const total = numberOf(usage?.totalTokens) ?? (input !== undefined && output !== undefined ? input + output + (numberOf(usage?.reasoningTokens) ?? 0) : undefined);
  const requestDetail = traceEventDetailOf(request);
  const parameters = compact({
    temperature: requestDetail?.temperature,
    max_tokens: numberOf(request?.data.maxOutputTokens),
    tool_choice: request?.data.toolChoice
  });
  const history = content.capture && requestDetail?.messages !== undefined ? content.history(requestDetail.messages) : undefined;
  const reply = traceEventDetailOf(response)?.response;
  // A provider's error text can quote the request or a key-bearing URL: content, redacted.
  const fallbackFailures = span.attributes["omega.model.route.fallback_failures"];
  const outputMessage: Message | undefined =
    reply !== undefined ? { role: "assistant", content: contentText(reply.content), ...(reply.toolCalls ? { toolCalls: [...reply.toolCalls] } : {}) } : undefined;
  return {
    ...baseAttributes(span),
    "fi.span.kind": "LLM",
    ...(model !== undefined ? { "llm.model_name": vendor !== undefined ? model.slice(separator + 1) : model } : {}),
    ...(vendor !== undefined ? { "llm.provider": vendor, "llm.system": vendor } : {}),
    ...(input !== undefined ? { "llm.token_count.prompt": input } : {}),
    ...(output !== undefined ? { "llm.token_count.completion": output } : {}),
    ...(total !== undefined ? { "llm.token_count.total": total } : {}),
    ...(Object.keys(parameters).length > 0 ? { "llm.invocation_parameters": JSON.stringify(parameters) } : {}),
    ...(content.capture && Array.isArray(fallbackFailures)
      ? { "omega.model.route.fallback_failures": fallbackFailures.map((failure) => content.text(String(failure))) }
      : {}),
    ...(content.capture && history !== undefined ? flattenMessages("llm.input_messages", history.messages, content) : {}),
    ...(content.capture && history !== undefined && history.omitted > 0 ? { "omega.llm.input_messages.omitted": history.omitted } : {}),
    ...(content.capture && outputMessage !== undefined ? flattenMessages("llm.output_messages", [outputMessage], content) : {}),
    ...content.io("input", history?.messages.map(messageJson), "json"),
    ...(outputMessage !== undefined && !outputMessage.toolCalls?.length
      ? content.io("output", contentText(outputMessage.content), "text")
      : content.io("output", outputMessage !== undefined ? messageJson(outputMessage) : undefined, "json"))
  };
}

function toolAttributes(span: OTelGenAISpan, events: readonly TraceEvent[], content: ContentEncoder): JsonObject {
  const runId = stringOf(span.attributes["omega.run.id"]);
  const callId = stringOf(span.attributes["omega.tool.call_id"]);
  const name = stringOf(span.attributes["gen_ai.tool.name"]);
  // The same pairing as the canonical span: by call id, and by name only when a call id is missing.
  const started = events.find(
    (event) => event.runId === runId && event.kind === "tool.started" && event.timestamp === span.startTime && isSameToolCall(event.data, { callId, name })
  );
  const finished =
    started === undefined
      ? undefined
      : events.find(
          (event) => event.runId === runId && event.kind === "tool.finished" && event.timestamp >= started.timestamp && isSameToolCall(event.data, started.data)
        );
  const startDetail = traceEventDetailOf(started);
  const finishDetail = traceEventDetailOf(finished);
  // Admit the original (size, nesting), then redact supplied secrets and JSON keys on the WHOLE text before the 1024 bound.
  const rawToolDescription = ownField(startDetail ?? {}, "toolDescription");
  const toolDescription = typeof rawToolDescription === "string" && genAiTextAttr(rawToolDescription) !== undefined
    ? genAiTextAttr(content.redactValues(rawToolDescription)) : undefined;
  return {
    ...baseAttributes(span),
    "fi.span.kind": "TOOL",
    ...(name !== undefined ? { "tool.name": name } : {}),
    // Closed booleans from the tool's annotations, for the rollback dialog's "what it did outside".
    ...compact({ "omega.tool.read_only": span.attributes["omega.tool.read_only"], "omega.tool.destructive": span.attributes["omega.tool.destructive"] }),
    ...(content.capture && toolDescription ? { "tool.description": content.text(toolDescription) } : {}), // authored text: content
    ...content.io("input", startDetail?.arguments, "json"),
    ...(finishDetail?.error !== undefined
      ? content.io("output", finishDetail.error, "text")
      : content.io("output", finishDetail?.result, "json"))
  };
}

function pointAttributes(span: OTelGenAISpan, events: readonly TraceEvent[], content: ContentEncoder): JsonObject {
  if (Object.hasOwn(span.attributes, "gen_ai.operation.name") && span.attributes["gen_ai.operation.name"] === "embeddings") {
    // This mapping has no EMBEDDING kind yet: CHAIN, never LLM aliases or content.
    return { ...baseAttributes(span), "fi.span.kind": "CHAIN",
      ...(Object.hasOwn(span.attributes, "gen_ai.provider.name") ? { "gen_ai.provider.name": span.attributes["gen_ai.provider.name"]! } : {}) };
  }
  const runId = stringOf(span.attributes["omega.run.id"]);
  const source = events.find((event) => event.runId === runId && event.kind === span.name && event.timestamp === span.startTime);
  const kind = span.name === "memory.recalled" ? "RETRIEVER" : span.name.startsWith("eval.") ? "EVALUATOR" : "CHAIN";
  return compact({
    "fi.span.kind": kind,
    "gen_ai.operation.name": span.attributes["gen_ai.operation.name"],
    "omega.run.id": runId,
    "omega.event.kind": span.name,
    ...content.io("output", span.name === "eval.case.finished" ? undefined : source?.data, "json")
  });
}

function traceEventDetailOf(event: TraceEvent | undefined) {
  return event === undefined ? undefined : traceEventDetail(event);
}

/** The events grouped by trace, each event once (by `id`). */
function groupByTrace(events: readonly TraceEvent[]): TraceEvent[][] {
  const seen = new Set<string>();
  const byTrace = new Map<string, TraceEvent[]>();
  for (const event of events) {
    if (seen.has(event.id)) continue;
    seen.add(event.id);
    const group = byTrace.get(event.traceId);
    if (group === undefined) byTrace.set(event.traceId, [event]);
    else group.push(event);
  }
  return [...byTrace.values()];
}

function byTime(events: readonly TraceEvent[]): TraceEvent[] {
  return [...events].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

function unixNano(iso: string): string {
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? "0" : (BigInt(ms) * 1_000_000n).toString();
}

function keyValues(attributes: JsonObject): OtlpKeyValue[] {
  return Object.entries(attributes).flatMap(([key, value]) => {
    const encoded = anyValue(value, key);
    return encoded === undefined ? [] : [{ key, value: encoded }];
  });
}

/** Scalars and string arrays as OTLP values; anything else as its JSON text. */
function anyValue(value: JsonValue, key: string): OtlpAnyValue | undefined {
  if (value === null) return undefined;
  if (typeof value === "string") return { stringValue: value };
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") return Number.isInteger(value) && !GEN_AI_DOUBLE_ATTRIBUTES.has(key) ? { intValue: String(value) } : { doubleValue: value };
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return { arrayValue: { values: value.map((item) => ({ stringValue: item })) } };
  }
  return { stringValue: JSON.stringify(value) };
}

function stringOf(value: JsonValue | undefined): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function numberOf(value: JsonValue | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function objectOf(value: JsonValue | undefined): JsonObject | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}

/** The root of a workflow, or of another run with no `run.started`: a CHAIN, as an agent run's root is the AGENT. */
function isOtherRunRoot(span: OTelGenAISpan): boolean {
  const operation = ownField(span.attributes, "gen_ai.operation.name");
  return operation !== "invoke_agent" && operation !== "eval" && span.spanId === traceRunSpanId(stringOf(ownField(span.attributes, "omega.run.id")) ?? "");
}

import { groupByRun, otherRunErrors } from "./trace-call-lifecycle.js";
