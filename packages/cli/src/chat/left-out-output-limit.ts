import type { ModelProvider } from "@omega/core";
import { claudeOutputLimit, setChatOutputOption } from "../connect/claude-output-limit.js";
import { resolvePositiveIntLaunchOption } from "./atif-trajectory.js";

/**
 * Some model services take no output limit (a ChatGPT sign-in), so a limit the person set is left out of the request.
 * Returns a check for one chat: the first time the active provider is such a service it gives one line that names the
 * setting, afterwards and in every other case `undefined`.
 */
export function createLeftOutOutputLimitNote(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): (provider: Pick<ModelProvider, "honorsMaxOutputTokens"> | undefined) => string | undefined {
  const flag = resolvePositiveIntLaunchOption(args, "--max-output-tokens", {}, []);
  const variable = resolvePositiveIntLaunchOption([], "--max-output-tokens", env, [
    "OMEGA_MAX_OUTPUT_TOKENS",
  ]);
  const setting =
    flag !== undefined
      ? `--max-output-tokens ${flag}`
      : variable !== undefined
        ? `OMEGA_MAX_OUTPUT_TOKENS=${variable}`
        : undefined;
  let said = false;
  return (provider) => {
    if (said || setting === undefined || provider?.honorsMaxOutputTokens !== false)
      return undefined;
    said = true;
    return `${setting} is not used: the model service of this chat takes no output limit.`;
  };
}

/** The service and the model a chat is on. */
interface InUse {
  readonly provider: ModelProvider | undefined;
  readonly vendor: string | undefined;
  readonly model: string;
}

/**
 * The output limit a person set (`--max-output-tokens`, OMEGA_MAX_OUTPUT_TOKENS, for Claude also `maxOutputTokens` in
 * models.json) in one chat. `tokens`: what the chat's own turns carry with Claude. `note`: the line about a limit that is
 * not used as it was set, once for each model.
 */
export function createChatOutputLimit(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): {
  readonly tokens: (inUse: InUse) => number | undefined;
  readonly note: (inUse: InUse) => string | undefined;
} {
  setChatOutputOption(resolvePositiveIntLaunchOption(args, "--max-output-tokens", {}, []));
  const leftOut = createLeftOutOutputLimitNote(args, env);
  const said = new Set<string>();
  const modelOf = ({ provider, model }: InUse): string =>
    provider?.route?.modelId ?? provider?.requestModel ?? model;
  const claude = (inUse: InUse) =>
    inUse.vendor === "anthropic" ? claudeOutputLimit(modelOf(inUse), env) : undefined;
  return {
    tokens: (inUse) => claude(inUse)?.tokens,
    note: (inUse) => {
      const limit = claude(inUse);
      const model = modelOf(inUse);
      if (limit?.lowered !== true || said.has(model)) return leftOut(inUse.provider);
      said.add(model);
      return `${model} writes at most ${limit.tokens.toLocaleString("en-US")} tokens in one answer; Omega uses that.`;
    },
  };
}
