import { modelResponseServiceTier } from "./model-request-reasoning.js"; import { SECRET_VALUE_PATTERNS } from "./secret-redaction.js";
import type { JsonObject, ModelProvider, ModelResponse } from "./types.js";

/**
 * What the `model.responded` trace event says about the call beyond the turn: the vendor that
 * answered, the model it ran, and the token usage it reported. Trace exporters map these to the
 * OpenTelemetry GenAI attributes `gen_ai.provider.name`, `gen_ai.response.model` and
 * `gen_ai.usage.*`. Counts and identifiers only, never content.
 */

/** Splits a `vendor:model` provider id; an id with no colon names both the vendor and the model. */
function splitProviderId(id: string): { readonly providerName: string; readonly responseModel: string } {
  const colon = id.indexOf(":");
  return colon > 0 && colon < id.length - 1
    ? { providerName: id.slice(0, colon), responseModel: id.slice(colon + 1) }
    : { providerName: id, responseModel: id };
}

/** The deepest selected provider; outer router aliases are not physical answering providers. */
function routedProviderId(response: ModelResponse): string | undefined {
  let raw: unknown = response.raw;
  let selected: string | undefined;
  const seen = new Set<unknown>();
  while (raw !== null && typeof raw === "object" && !seen.has(raw)) {
    seen.add(raw);
    const providerId = rawField(rawField(raw, "modelRouter"), "providerId");
    if (typeof providerId !== "string" || providerId.length === 0) break;
    selected = providerId;
    raw = rawField(raw, "providerRaw");
  }
  return selected;
}

/** The model the provider says answered (`model`, Gemini's `modelVersion`, or the same under a router's `providerRaw`). */
function reportedModel(response: ModelResponse): string | undefined {
  const raw = response.raw as { readonly providerRaw?: unknown } | null | undefined;
  for (const source of [raw, raw !== null && typeof raw === "object" ? raw.providerRaw : undefined]) {
    if (source === null || typeof source !== "object") continue;
    for (const value of [(source as { model?: unknown }).model, (source as { modelVersion?: unknown }).modelVersion]) {
      if (typeof value === "string" && isModelId(value)) return value;
    }
  }
  return undefined;
}

/**
 * Whether a provider-reported string looks like a model id (`gpt-4o-2024-08-06`, `models/gemini-2.5-pro`,
 * `anthropic.claude-3-5-sonnet-20241022-v2:0`, `claude-3-5-sonnet-v2@20241022`). `raw` is unchecked text from
 * the endpoint, so a URL, userinfo, a key=value pair or a known secret shape is never exported as one.
 */
export function isModelId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/.test(value) && !value.includes("://") && !/:[^/@]*@/.test(value) &&
    !SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value));
}

/** Internal: these semantic-convention attributes are doubles even when their value is integral. */
export const GEN_AI_DOUBLE_ATTRIBUTES: ReadonlySet<string> = new Set(["gen_ai.request.temperature", "gen_ai.request.top_p", "gen_ai.evaluation.score.value", "gen_ai.response.time_to_first_chunk"]);

/** Internal field-specific guards for bounded, non-content GenAI metadata. */
export function genAiToken(value: unknown, field: "id" | "reason" | "error" = "id"): string | undefined {
  const shape = field === "id" ? /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/ :
    field === "reason" ? /^[A-Za-z][A-Za-z0-9_]{0,31}$/ : /^[A-Za-z][A-Za-z0-9_.]{0,63}$/;
  return typeof value === "string" && shape.test(value) && !/\s/.test(value) &&
    !SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(value)) ? value : undefined;
}

export function genAiTokens(...sources: unknown[]): string[] | undefined {
  const tokens = [...new Set(sources.flatMap(ownItems).filter((item): item is string => genAiToken(item, "reason") !== undefined))].slice(0, 8);
  return tokens.length > 0 ? tokens : undefined;
}

function rawField(source: unknown, key: string): unknown {
  return source !== null && typeof source === "object" && !Array.isArray(source) && Object.hasOwn(source, key)
    ? (source as Record<string, unknown>)[key] : undefined;
}

function ownItems(value: unknown): unknown[] {
  const items: unknown[] = [];
  if (Array.isArray(value)) for (let index = 0; index < Math.min(value.length, 8); index += 1) {
    if (Object.hasOwn(value, index)) items.push(value[index]);
  }
  return items;
}

/** Provider summaries, non-streaming responses and a router's wrapped provider response. */
function completionTelemetry(raw: unknown): JsonObject {
  let responseId: string | undefined;
  let finishReasons: string[] | undefined;
  for (const source of [raw, rawField(raw, "providerRaw")]) {
    responseId ??= genAiToken(rawField(source, "id")) ?? genAiToken(rawField(source, "responseId"));
    const reasons = genAiTokens(
      rawField(source, "finishReasons"),
      [rawField(source, "stopReason"), rawField(source, "stop_reason"), rawField(source, "finishReason")],
      ownItems(rawField(source, "choices")).map((choice) => rawField(choice, "finish_reason")),
      ownItems(rawField(source, "candidates")).map((candidate) => rawField(candidate, "finishReason"))
    );
    const status = rawField(source, "status");
    finishReasons ??= reasons ?? genAiTokens([rawField(rawField(source, "incomplete_details"), "reason")]) ??
      (status === "completed" || status === "incomplete" ? [status] : undefined);
  }
  return { ...(responseId !== undefined ? { responseId } : {}), ...(finishReasons !== undefined ? { finishReasons } : {}) };
}

function finiteCount(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** The remote MCP calls the turn made and the ones its approver denied: counts only, with no server, tool or argument. */
function mcpTurnCounts(response: ModelResponse): JsonObject {
  const metadata = response.metadata;
  const calls = metadata?.mcpCalls;
  const denials = metadata?.mcpApprovalDenials;
  return {
    ...(Array.isArray(calls) && calls.length > 0 ? { mcpCalls: calls.length } : {}),
    ...(Array.isArray(denials) && denials.length > 0 ? { mcpDenials: denials.length } : {})
  };
}

/** The vendor, model and usage fields of one `model.responded` event. */
export function modelResponseTelemetry(provider: ModelProvider, response: ModelResponse): JsonObject {
  const routed = routedProviderId(response);
  const identity = routed !== undefined
    ? splitProviderId(routed)
    : provider.route !== undefined
      ? { providerName: provider.route.providerId, responseModel: provider.route.modelId }
      : splitProviderId(provider.id);
  const usage = response.usage;
  const providerReportedCost = finiteCount(usage?.providerReportedCost);
  const serviceTier = genAiToken(modelResponseServiceTier(response), "reason"); const counts: JsonObject = {};
  const inputTokens = finiteCount(usage?.inputTokens);
  const outputTokens = finiteCount(usage?.outputTokens);
  const totalTokens = finiteCount(usage?.totalTokens);
  const reasoningTokens = finiteCount(usage?.reasoningTokens);
  if (inputTokens !== undefined) counts.inputTokens = inputTokens;
  if (outputTokens !== undefined) counts.outputTokens = outputTokens;
  if (totalTokens !== undefined) counts.totalTokens = totalTokens;
  if (reasoningTokens !== undefined) counts.reasoningTokens = reasoningTokens;
  // Cache counts price at their own rates (span cost); absent stays absent.
  for (const key of ["cacheReadInputTokens", "cacheWriteInputTokens", "cacheWrite1hInputTokens"] as const) { const value = finiteCount(usage?.[key]); if (value !== undefined) counts[key] = value; }
  return {
    providerName: identity.providerName,
    ...(routed !== undefined ? { selectedProviderId: routed } : {}),
    responseModel: reportedModel(response) ?? identity.responseModel,
    ...completionTelemetry(rawField(response, "raw")),
    ...mcpTurnCounts(response), ...(serviceTier !== undefined ? { serviceTier } : {}),
    ...(providerReportedCost !== undefined && providerReportedCost <= 1e6 ? { providerReportedCost } : {}),
    ...(Object.keys(counts).length > 0 ? { usage: counts } : {})
  };
}
