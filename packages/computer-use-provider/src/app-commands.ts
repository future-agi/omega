/**
 * Checks the `apps` and `browserApp` options of a sandbox desktop. Each message is fixed and does not repeat a
 * rejected value, since an app's command can hold a path or a token.
 */
import { ownOption } from "./own-options.js";

/** The id `open_url` looks for among the apps when `browserApp` is not set. */
export const DEFAULT_COMPUTER_USE_BROWSER_APP = "browser";

/** An app id is a short lowercase name, as the `open_app` action requires. */
export function isAppId(value: unknown): value is string {
  // a to z first, then a to z, 0 to 9, _ or -: no regular expression, so nothing a process-wide RegExp patch could answer
  if (typeof value !== "string" || value.length === 0 || value.length > 32) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    const letter = code >= 97 && code <= 122;
    if (!(letter || (index > 0 && ((code >= 48 && code <= 57) || code === 95 || code === 45)))) return false;
  }
  return true;
}

/**
 * Copies `apps` (app id to the argument vector that starts it) into a map that later edits to the caller's object
 * cannot change. A command is run as one program and its arguments, without a shell.
 */
export function checkAppCommands(apps: unknown): ReadonlyMap<string, readonly string[]> {
  if (typeof apps !== "object" || apps === null || Array.isArray(apps)) {
    throw new Error("apps must be an object of app ids to argument vectors");
  }
  const commands = new Map<string, readonly string[]>();
  for (const id of Object.keys(apps)) {
    if (!isAppId(id)) throw new Error("an app id must be a short lowercase name (a to z, 0 to 9, _ or -, starting with a letter, at most 32 characters)");
    const given: unknown = ownOption(apps, id);
    // One read of the caller's array: the copy is what gets checked, so a hole, getter or proxy cannot show the check one value and the copy another.
    const command: unknown[] | undefined = Array.isArray(given) ? Array.from(given as unknown[]) : undefined;
    if (
      command === undefined || command.length === 0 ||
      !command.every((part: unknown) => typeof part === "string" && part.length > 0 && !part.includes("\0")) ||
      (command[0] as string).startsWith("-")
    ) {
      throw new Error("an app's command must be a non-empty list of non-empty strings, run without a shell");
    }
    commands.set(id, Object.freeze(command as string[]));
  }
  return commands;
}

/** The id `open_url` starts: the option, or {@link DEFAULT_COMPUTER_USE_BROWSER_APP}. */
export function checkBrowserApp(value: unknown): string {
  if (value === undefined) return DEFAULT_COMPUTER_USE_BROWSER_APP;
  if (!isAppId(value)) throw new Error("browserApp must be the id of an app, a short lowercase name");
  return value;
}
