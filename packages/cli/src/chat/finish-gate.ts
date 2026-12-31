/**
 * The finish gate of `omega chat`: core's reliability guard (`reliabilityGuard` in `@omega/core`), set for every run of a
 * chat runtime. It tells the model when it repeats one failure or goes back and forth between two versions of a file, and
 * sends an answer back once when the last test or build it ran still fails after it changed files.
 *
 * `--no-finish-gate`, else `OMEGA_FINISH_GATE=on|off`, else the chat config's `"finishGate": "on" | "off"`. `off` removes
 * all of it. `on` also sends an answer back when code was changed and nothing was run since. Without a setting that is
 * left to the strict verify gate of a one-shot run (`headless-verify-gate.ts`): with a person at the prompt it could cost
 * a question for a command nobody asked for. `--verify-gate off` keeps a one-shot answer from being sent back here, too.
 *
 * The launch flag is taken off the arguments before the chat checks them, as `--contract-verifier` is. This file loads
 * nothing at run time, because `cli-main.ts` reads the flag before `@omega/core` is loaded.
 */
import type { OmegaRuntimeOptions } from "@omega/core";

export const CHAT_NO_FINISH_GATE_FLAG = "--no-finish-gate";
/** How the config's `"on"` travels in the launch arguments made from the config; not a flag people type. */
export const CHAT_FINISH_GATE_ON_ARGUMENT = "--finish-gate-on";
export const CHAT_FINISH_GATE_ENV = "OMEGA_FINISH_GATE";

export type ChatFinishGateSetting = "on" | "off";

/** The arguments without the flag, or `undefined` when it is not there. What stands behind `--` is the prompt. */
export function withoutNoFinishGateFlag(args: readonly string[]): string[] | undefined {
  const end = args.indexOf("--");
  const isFlag = (token: string, index: number): boolean =>
    token === CHAT_NO_FINISH_GATE_FLAG && (end < 0 || index < end);
  return args.some(isFlag) ? args.filter((token, index) => !isFlag(token, index)) : undefined;
}

/** The setting in force, or `undefined` for the default. `args` are the launch arguments with the config's added. */
export function chatFinishGateSetting(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): ChatFinishGateSetting | undefined {
  const given = Object.hasOwn(env, CHAT_FINISH_GATE_ENV) ? env[CHAT_FINISH_GATE_ENV] : undefined;
  const fromEnv = given?.trim().toLowerCase();
  if (fromEnv === "on" || fromEnv === "off") return fromEnv;
  if (args.includes(CHAT_NO_FINISH_GATE_FLAG)) return "off";
  return args.includes(CHAT_FINISH_GATE_ON_ARGUMENT) ? "on" : undefined;
}

/** The runtime option for a chat. */
export function chatReliabilityGuardOption(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Pick<OmegaRuntimeOptions, "reliabilityGuard"> {
  const setting = chatFinishGateSetting(args, env);
  return setting === "off" ? {} : { reliabilityGuard: { remindUnchecked: setting === "on" } };
}
