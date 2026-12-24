/**
 * What newer Claude models answer with a 400. Omega leaves such a setting out, or sends what the model takes instead,
 * and says so in `appliedDefaults.notSent` of the `model.requested` trace event.
 * Source: https://platform.claude.com/docs/en/about-claude/models/migration-guide
 */
import type { JsonValue, ModelRequest, ModelResponse } from "./types.js";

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
