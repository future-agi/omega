/**
 * What newer Claude models answer with a 400. Omega leaves such a setting out, or sends what the model takes instead,
 * and says so in `appliedDefaults.notSent` of the `model.requested` trace event.
 * Source: https://platform.claude.com/docs/en/about-claude/models/migration-guide
 */
import type { JsonObject, JsonValue, ModelRequest, ModelResponse } from "./types.js";

/** Model ids can carry a route in front (`us.anthropic.`, an ARN, `anthropic/`) and a version behind (`-v1:0`, `@date`). */
const NO_SAMPLING =
  /(?:^|[./:])claude-(?:opus-4[-.][78]|(?:opus|sonnet|haiku|fable|mythos)-5)(?![0-9])/;
const NO_FORCED_TOOL =
  /(?:^|[./:])claude-(?:(?:opus|sonnet)-5[-.][56]|(?:fable|mythos)-5[-.][12])(?![0-9])/;

/** `temperature`, `top_p`, `top_k` and a thinking budget: Opus 4.7 and 4.8, and every Claude 5 model. */
export function anthropicRefusesSampling(model: string): boolean {
  return NO_SAMPLING.test(model);
}

/** `tool_choice` of `any` or `tool`: Opus and Sonnet 5.5 and 5.6, Fable and Mythos 5.1 and 5.2. */
export function anthropicRefusesForcedTool(model: string): boolean {
  return NO_FORCED_TOOL.test(model);
}

const THINKS_BY_DEFAULT =
  /(?:^|[./:])claude-(?:(?:opus|sonnet|haiku|fable|mythos)-5|mythos-preview)(?![0-9])/;

/**
 * Whether `model` thinks when the request has no `thinking` field: every Claude 5 model and Mythos Preview.
 * Source: https://platform.claude.com/docs/en/build-with-claude/thinking/reference/configuration
 */
export function anthropicThinksByDefault(model: string): boolean {
  return THINKS_BY_DEFAULT.test(model);
}

function forcedChoice(request: ModelRequest): JsonValue | undefined {
  const choice: unknown = Object.hasOwn(request, "toolChoice") ? request.toolChoice : undefined;
  return choice === "required" || (typeof choice === "object" && choice !== null)
    ? (choice as JsonValue)
    : undefined;
}

/**
 * `response`, marked with `metadata.toolChoiceNotMet` when the request forced a tool, the model could only be offered it
 * (`auto`) and the reply calls no such tool. The value is the choice that was asked for.
 */
export function withUnmetToolChoice(
  response: ModelResponse,
  request: ModelRequest,
  model: string,
): ModelResponse {
  const asked = forcedChoice(request);
  if (
    asked === undefined ||
    (request.tools ?? []).length === 0 ||
    !anthropicRefusesForcedTool(model)
  )
    return response;
  const name =
    typeof asked === "object" && asked !== null ? (asked as { name?: unknown }).name : undefined;
  if (response.toolCalls?.some((call) => name === undefined || call.name === name) === true)
    return response;
  return { ...response, metadata: { ...(response.metadata ?? {}), toolChoiceNotMet: asked } };
}

/** The request's settings that `model` does not take, by their Omega names. */
export function anthropicNotSent(
  request: ModelRequest,
  model: string,
  own: { readonly topK?: number | undefined },
): string[] {
  const set = (key: "temperature" | "topP"): boolean =>
    Object.hasOwn(request, key) && request[key] !== undefined;
  return [
    ...(forcedChoice(request) !== undefined && anthropicRefusesForcedTool(model)
      ? ["toolChoice"]
      : []),
    ...(anthropicRefusesSampling(model)
      ? [
          ...(set("temperature") ? ["temperature"] : []),
          ...(set("topP") ? ["topP"] : []),
          ...(own.topK !== undefined ? ["topK"] : []),
        ]
      : []),
  ];
}

/** `thinking: { type: "disabled" }`: Opus and Sonnet 5.5 and 5.6, and every Fable and Mythos 5. The other Claude models take it.
 * Source: https://docs.aws.amazon.com/bedrock/latest/userguide/claude-messages-adaptive-thinking.html */
const ALWAYS_THINKS = /(?:^|[./:])claude-(?:(?:opus|sonnet)-5[-.][56]|(?:fable|mythos)-5)(?![0-9])/;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `fields` ask for a fixed thinking budget ("enabled"), or for no thinking ("disabled"). */
const asksThinking = (fields: JsonObject | undefined, type: "enabled" | "disabled"): boolean =>
  fields !== undefined &&
  Object.hasOwn(fields, "thinking") &&
  isObject(fields.thinking) &&
  fields.thinking.type === type;

/** Bedrock's `additionalModelRequestFields` as `model` takes them: no sampling settings, adaptive thinking in place of a budget, and no "disabled" where a model always thinks. */
export function claudeFieldsOnBedrock(
  fields: JsonObject | undefined,
  model: string,
): JsonObject | undefined {
  if (fields === undefined || !anthropicRefusesSampling(model)) return fields;
  const { temperature: _temperature, top_p: _topP, top_k: _topK, ...rest } = fields;
  if (asksThinking(fields, "disabled") && ALWAYS_THINKS.test(model)) {
    const { thinking: _off, ...others } = rest;
    return others;
  }
  if (!asksThinking(fields, "enabled")) return rest;
  const { budget_tokens: _budget, ...thinking } = fields.thinking as JsonObject;
  return { ...rest, thinking: { ...thinking, type: "adaptive" } };
}

/** A Converse `body` as `model` takes it: no temperature, and a tool that would be forced is offered. */
export function claudeBodyOnBedrock(body: JsonObject, model: string): JsonObject {
  const out = { ...body };
  if (anthropicRefusesSampling(model) && isObject(out.inferenceConfig)) {
    const { temperature: _temperature, ...rest } = out.inferenceConfig;
    if (Object.keys(rest).length > 0) out.inferenceConfig = rest;
    else delete out.inferenceConfig;
  }
  if (
    anthropicRefusesForcedTool(model) &&
    isObject(out.toolConfig) &&
    isObject(out.toolConfig.toolChoice)
  )
    out.toolConfig = { ...out.toolConfig, toolChoice: { auto: {} } };
  return out;
}

/** What a request to `model` on Bedrock leaves out, for the `model.requested` trace event. */
export function claudeNotSentOnBedrock(
  request: ModelRequest,
  model: string,
  fields: JsonObject | undefined,
): string[] {
  const set = (key: string): boolean =>
    anthropicRefusesSampling(model) && fields !== undefined && Object.hasOwn(fields, key);
  return [
    ...new Set([
      ...anthropicNotSent(request, model, {}).filter((name) => name !== "topP"), // Converse requests never carry topP
      ...(set("temperature") ? ["temperature"] : []),
      ...(set("top_p") ? ["topP"] : []),
      ...(set("top_k") ? ["topK"] : []),
      ...(anthropicRefusesSampling(model) && asksThinking(fields, "enabled")
        ? ["thinkingBudget"]
        : []),
      ...(ALWAYS_THINKS.test(model) && asksThinking(fields, "disabled")
        ? ["thinkingDisabled"]
        : []),
    ]),
  ];
}
