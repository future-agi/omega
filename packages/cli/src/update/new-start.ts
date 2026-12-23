/**
 * What the person's next `omega` would run: the command of this install and the version behind it. `/restart` runs that
 * command, and an open chat compares that version with its own to say that a new one is ready. It covers every way a
 * version gets there: Omega's background update, `omega update`, npm or Homebrew in another terminal.
 *
 * npm in another terminal also removes the files an open window runs from. So the window asks for the command when it
 * opens (chat/update-watch.ts), not only when `/restart` needs it.
 */
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { homebrewKegOf } from "./package-manager-update.js";
import { manifestOf, startVersionOf } from "./ready-copy.js";
import type { InstallMethod } from "./update-command.js";

/** The directory of the running entry script. */
function entryDir(entry: string): string {
  try {
    return path.dirname(realpathSync(entry));
  } catch {
    return path.dirname(path.resolve(entry)); // replaced under this process
  }
}

export function newStartCommand(
  method: InstallMethod,
  entry: string | undefined = process.argv[1],
): string | undefined {
  if (
    (method.kind === "npm-registry" || method.kind === "homebrew") &&
    method.prefix !== undefined &&
    process.platform !== "win32"
  )
    return path.join(method.prefix, "bin", "omega");
  if (entry === undefined || entry.length === 0) return undefined;
  const launcher = path.join(entryDir(entry), "omega-launch.cjs");
  return existsSync(launcher) ? launcher : path.resolve(entry);
}

/** The version a new start runs; undefined for a source checkout and when it cannot be told. */
export function newStartVersion(
  method: InstallMethod,
  entry: string | undefined = process.argv[1],
): string | undefined {
  if (method.kind === "npm-registry" && method.prefix !== undefined && process.platform !== "win32")
    return startVersionOf(method.prefix, method.packageName);
  if (method.kind === "homebrew") {
    if (method.prefix === undefined) return undefined;
    try {
      // Homebrew adds `_<revision>` when only the formula changed.
      return homebrewKegOf(
        realpathSync(path.join(method.prefix, "bin", "omega")),
      )?.kegVersion.replace(/_\d+$/u, "");
    } catch {
      return undefined;
    }
  }
  if ((method.kind !== "npm-registry" && method.kind !== "npm-bundle") || entry === undefined)
    return undefined;
  const { version } = manifestOf(entryDir(entry));
  return typeof version === "string" ? version : undefined;
}
