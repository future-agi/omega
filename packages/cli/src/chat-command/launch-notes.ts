/**
 * What a chat start does otherwise than its arguments say, one line each on standard error. The start goes on: a script
 * that ran with these arguments still runs. A start that has such a line leaves the fast first screen to chatCommand,
 * which writes it, so it is written once whichever way the chat opens.
 *
 * tui/fast-boot.tsx loads this file before its first screen, so what needs more code is imported only when it applies.
 */
import { chatProviderCatalogEntryForBackend } from "../chat/provider-catalog-data.js";
import { valueAfter } from "../chat/utils.js";
import { expandBackendModelArgument } from "./launch-args.js";

/** The lines for a start with these flags (as `separateFlagValues` and `splitAtPromptText` give them). */
export async function chatLaunchNotes(
  flags: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<readonly string[]> {
  if (flags.includes("--help") || flags.includes("-h")) return [];
  const shadowed = await shadowedBackendNote(flags, env);
  return [shadowed].flatMap((text) => (text === undefined ? [] : [`omega chat: ${text}\n`]));
}

/** The note for a backend name that is a provider the person added and also another name of a built-in one. */
async function shadowedBackendNote(
  flags: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const args = expandBackendModelArgument(flags);
  const model = valueAfter(args, "--model");
  const named =
    valueAfter(args, "--backend") ??
    (model?.includes("/") === true ? model.split("/")[0] : undefined);
  const builtIn = chatProviderCatalogEntryForBackend(named);
  if (named === undefined || builtIn === undefined || builtIn.backend === named.toLowerCase())
    return undefined;
  const { shadowedProviderInUse } = await import("../connect/custom-provider-name.js");
  return shadowedProviderInUse(named, env);
}
