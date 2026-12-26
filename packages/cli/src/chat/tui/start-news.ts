import { cliVersion } from "../../cli-version.js";
import { resolveOmegaDir } from "./fast-boot-start.js";
import { fileTuiPreferencesStore, tuiPreferencesFilePath } from "./preferences.js";
import { showFor, type StartShow } from "./start-picture.js";
import { newLines, noMessageSentYet } from "./whats-new.js";

/** Who names the chat that is opened, or says at once what to do, is not told of the last one. */
const OPENS_A_CHAT = ["--continue", "-c", "--resume", "-r", "--session", "--from", "--prompt"];

/** What the chat shows of this version at its start: the same as the first screen, which reads it from the same files. */
export function startNews(
  env: NodeJS.ProcessEnv,
  args: readonly string[] = [],
): { readonly version: string; readonly news: readonly string[]; readonly namesLastChat: boolean; readonly show: StartShow } {
  const version = cliVersion();
  const { startedVersion } = fileTuiPreferencesStore(tuiPreferencesFilePath(env), env).load();
  const namesLastChat = !args.some((arg) => OPENS_A_CHAT.includes(arg.split("=", 1)[0]!));
  return {
    version,
    namesLastChat,
    show: showFor(startedVersion, version),
    news: noMessageSentYet(resolveOmegaDir(env)) ? [] : newLines(startedVersion, version),
  };
}
