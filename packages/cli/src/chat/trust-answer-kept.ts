import { homedir } from "node:os";
import path from "node:path";
import { resolveDirectoryKey, resolveDirectoryTrust } from "./directory-trust.js";

/** Said once when the folder question at the start was answered, and the answer is kept. */
export const TRUSTED_FROM_NOW_ON = "Trusted from now on. /trust takes it back.";
export const NOT_TRUSTED_FROM_NOW_ON = "Not trusted from now on. /trust changes it.";

/** Said on the card where one key does not trust for good. */
export const HOME_NOT_KEPT =
  "Your home folder is more than one project, so this counts for this chat only.";
export const HOME_IN_GIT_NOT_KEPT =
  "Your home folder is one git project, so this counts for this chat only.";

/**
 * Whether the folder question at the start keeps the answer without being told to, and the words for the card where it
 * does not. Not where the log of earlier answers fails its check. And not for the home folder or a folder above it: those
 * hold far more than one project. What counts is the folder that gets trusted, which is the whole git project of the
 * folder the chat was started in (`gitRoot`). Space on the card still keeps it.
 */
export function startAnswerIsKept(
  workspaceRoot: string | undefined,
  env: NodeJS.ProcessEnv | undefined,
  gitRoot?: string,
): { readonly kept: boolean; readonly why?: string } {
  if (workspaceRoot === undefined) return { kept: true };
  const homes = [env?.HOME, env?.USERPROFILE, homedir()].filter(
    (home) => home !== undefined && home !== "",
  );
  const holdsHome = (folder: string): boolean =>
    homes.some((home) => holds(resolveDirectoryKey(folder), resolveDirectoryKey(home!)));
  if (holdsHome(workspaceRoot)) return { kept: false, why: HOME_NOT_KEPT };
  if (gitRoot !== undefined && gitRoot !== "" && holdsHome(gitRoot))
    return { kept: false, why: HOME_IN_GIT_NOT_KEPT };
  return {
    kept: resolveDirectoryTrust({ workspaceRoot, ...(env !== undefined ? { env } : {}) }).chainOk,
  };
}

/** Whether `inner` is `outer` or lies in it. */
function holds(outer: string, inner: string): boolean {
  const way = path.relative(outer, inner);
  return way === "" || (way !== ".." && !way.startsWith(`..${path.sep}`) && !path.isAbsolute(way));
}
