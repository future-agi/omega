import {
  builtinModelRegistry,
  takesNoOutputCap,
  type ModelProvider,
  type PidBudgetControllerOptions,
} from "@omega/core";
import { resolvePositiveIntLaunchOption } from "./atif-trajectory.js";

/** The smallest limit the pacing of a one-message run sends (`PidBudgetController`). */
const SMALLEST_ONE_MESSAGE_LIMIT = 2_048;

/**
 * The person set an output limit (`--max-output-tokens`, `OMEGA_MAX_OUTPUT_TOKENS`), and this chat does not send it as
 * typed: the model service takes none (a ChatGPT sign-in), a one-message run raises a small one, or the chat keeps
 * reading messages, where only the gateway route sends it (in the full screen only when the variable sets it). Returns a check for one chat: one line that names the setting
 * and what happens, the first time that is so; afterwards, and when the limit goes out as typed, `undefined`.
 */
export function createLeftOutOutputLimitNote(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  chat: { readonly oneShot: boolean; readonly fullScreen?: boolean },
): (provider: ModelProvider | undefined) => string | undefined {
  const flag = resolvePositiveIntLaunchOption(args, "--max-output-tokens", {}, []);
  const limit =
    flag ??
    resolvePositiveIntLaunchOption([], "--max-output-tokens", env, ["OMEGA_MAX_OUTPUT_TOKENS"]);
  const setting =
    flag !== undefined ? `--max-output-tokens ${flag}` : `OMEGA_MAX_OUTPUT_TOKENS=${limit}`;
  let said = false;
  return (provider) => {
    if (said || limit === undefined || provider === undefined) return undefined;
    const note = takesNoOutputCap(provider)
      ? "is not used: the model service of this chat takes no output limit."
      : chat.oneShot
        ? limit < SMALLEST_ONE_MESSAGE_LIMIT
          ? `is sent as ${SMALLEST_ONE_MESSAGE_LIMIT}, the smallest limit a run with one message uses.`
          : undefined
        : provider.route?.providerId === "gateway"
          ? chat.fullScreen === true && flag !== undefined
            ? "is not used in the full screen. Through the gateway, OMEGA_MAX_OUTPUT_TOKENS sets the limit there."
            : undefined
          : 'is not used in a chat that keeps reading messages. It counts for one message on the command line: omega chat "<message>".';
    if (note === undefined) return undefined;
    said = true;
    return `${setting} ${note}`;
  };
}

/**
 * A one-shot run gives every call a built-in output limit of 65,536 tokens when the person set none. A model named as
 * `openai/<model>` never got it, and many OpenAI models write less than that, so such a run sends only a chosen limit.
 * The registry reads the part before the slash: `gpt/`, `codex/` and any letter case name the same provider.
 */
export function openAiRouteOutputLimit(
  model: string,
  env: Readonly<Record<string, string | undefined>>,
  provider: Pick<ModelProvider, "route">,
): Pick<PidBudgetControllerOptions, "disableOutputTokenCap"> {
  const chosen = resolvePositiveIntLaunchOption([], "--max-output-tokens", env, [
    "OMEGA_MAX_OUTPUT_TOKENS",
  ]);
  return chosen === undefined &&
    model.includes("/") &&
    builtinModelRegistry().providerId(model.slice(0, model.indexOf("/"))) === "openai" &&
    provider.route?.providerId === "openai"
    ? { disableOutputTokenCap: true }
    : {};
}
