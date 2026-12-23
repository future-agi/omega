import type { ModelProvider } from "@omega/core";
import { overlayBackendUnavailable } from "../connect/model-registry-providers.js";
import { coreRouteModelId, coreRouteProvider } from "../run-spec-file.js";
import { mostOfStep, tellChatOfWaits } from "./chat-model-retry.js";
import { isTransientChatError } from "./retry-policy.js";
import type { TuiModelOption } from "./tui/types.js";
export interface BuiltInBedrockOptions {
  readonly backend: string;
  /** Why no custom provider of that name answered (`resolveCustomProviderBackend`). */
  readonly refusal: string;
  readonly model: string | undefined;
  readonly env: NodeJS.ProcessEnv;
  readonly maxRetries: number | undefined;
  /** True for a chat's own turns: see {@link bedrockTurnRetry}. Other commands keep the core route's retry. */
  readonly chatTurns: boolean;
  readonly fetch?: typeof fetch | undefined;
  readonly firstByteTimeoutMs?: number | undefined;
  readonly streamIdleTimeoutMs?: number | undefined;
  /** Told, in one line, that a models.json entry named bedrock is not the one in use. */
  readonly warn?: (line: string) => void;
}
/**
 * Bedrock as a chat backend: @omega/core's own route, built as `omega run` builds it. `undefined` when `backend` is not
 * Bedrock, or a custom provider of that name is defined and only lacks something: that one keeps its own message. An
 * entry of that name in models.json that is not in use never takes the route out of service.
 */
export function builtInBedrock(
  options: BuiltInBedrockOptions,
): { readonly provider: ModelProvider } | { readonly reason: string } | undefined {
  const { backend, refusal, model, env, maxRetries } = options;
  if (backend !== "bedrock") return undefined;
  const unusedEntry = overlayBackendUnavailable(backend, env) === refusal;
  if (!unusedEntry && !refusal.startsWith("unknown custom provider:")) return undefined;
  if (unusedEntry) options.warn?.(`omega: ${refusal}. Using the built-in bedrock instead.\n`);
  if (!model)
    return {
      reason: "--backend bedrock needs a model: pass --model <id>, such as amazon.nova-lite-v1:0.",
    };
  return coreRouteProvider(backend, model, env, {
    maxRetries,
    ...(options.chatTurns ? bedrockTurnRetry : {}),
    ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    ...(options.firstByteTimeoutMs !== undefined
      ? { firstByteTimeoutMs: options.firstByteTimeoutMs }
      : {}),
    ...(options.streamIdleTimeoutMs !== undefined
      ? { streamIdleTimeoutMs: options.streamIdleTimeoutMs }
      : {}),
  });
}
/**
 * What a Bedrock chat sends again, up to `--max-retries`: the failures the chat's turn retry covers for every other
 * provider (a 5xx, a dropped connection, a timeout, an answer cut short). The route's own retry has to do it, because an
 * error that retry gives up on is final to the turn. It asks this only while nothing of the answer was shown, so a cut
 * answer that already showed text is never sent, or charged, a second time.
 */
export const bedrockTurnRetry = {
  random: mostOfStep,
  isAdditionalReplaySafe: isTransientChatError,
  ...tellChatOfWaits,
} as const;
/** True for the built-in Bedrock route's provider (`bedrock:<model id>`). */
export function isBuiltInBedrockProvider(provider: Pick<ModelProvider, "id">): boolean {
  return provider.id.startsWith("bedrock:");
}
/** The id that provider sends to Bedrock: `<id>` for `--model bedrock:<id>` and `--model bedrock/<id>` too. */
export function builtInBedrockModel(provider: Pick<ModelProvider, "id">): string | undefined {
  return isBuiltInBedrockProvider(provider) ? provider.id.slice("bedrock:".length) : undefined;
}
/**
 * True for a name only Bedrock uses: an ARN, or `<provider>.<model>` with or without a region in front
 * (`amazon.nova-pro-v1:0`, `us.anthropic.claude-…`). A version such as `gpt-5.6` or `qwen2.5` is not one.
 */
export function isBedrockModelId(name: string): boolean {
  return /^(?:arn:|(?:us-gov\.)?[a-z0-9]+\.[a-z])/iu.test(name);
}
/**
 * Bedrock's row for the full-screen model list, which is made of the vendors `omega login` and models.json know. It is
 * there while the session runs on the built-in Bedrock and after a switch away, with the last Bedrock model.
 */
export function createBedrockModelRow(
  active: () => { readonly vendor: string; readonly providerId: string; readonly model: string },
): (listed: readonly TuiModelOption[]) => readonly TuiModelOption[] {
  let defaultModel: string | undefined;
  return (listed) => {
    const { vendor, providerId, model } = active();
    if (vendor === "bedrock" && isBuiltInBedrockProvider({ id: providerId })) defaultModel = model;
    if (defaultModel === undefined || listed.some((option) => option.vendor === "bedrock"))
      return [];
    return [
      { vendor: "bedrock", label: "Amazon Bedrock", defaultModel, configured: true, via: "env" },
    ];
  };
}
/** `<id>` of a `--model bedrock:<id>` or `bedrock/<id>` with no `--backend`: `--backend bedrock` is what starts it. */
export function bedrockModelNamed(model: string): string | undefined {
  const id = coreRouteModelId("bedrock", model);
  return id === model ? undefined : id;
}
