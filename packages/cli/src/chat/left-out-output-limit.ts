import type { ModelProvider } from "@omega/core";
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
