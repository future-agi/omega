import { commandRequestsHelp } from "./cli-command-help.js";
import {
  InvalidOmegaProfileError,
  OMEGA_PROFILE_ENV,
  validateOmegaProfileEnv,
} from "./connect/store.js";
import { stopStartupProgress } from "./startup-progress.js";

/** Commands that store, replace or delete a key, or sign in or out: all of the family, or the named subcommands. */
const KEY_CHANGES = new Map<string, "all" | readonly string[]>([
  ["login", "all"],
  ["logout", "all"],
  ["setup", "all"],
  ["connect", "all"],
  ["onboard", "all"],
  ["onboarding", "all"],
  ["auth", ["login", "logout", "switch", "remove", "refresh"]],
  ["account", ["login", "logout"]],
  ["provider", ["add", "edit", "rotate", "remove", "rm", "default"]],
  ["providers", ["add", "edit", "rotate", "remove", "rm", "default"]],
  ["mcp", ["login", "logout"]],
  ["hub", ["login", "logout"]],
  ["gateway", ["connect", "disconnect"]],
  // A plugin's secrets are asked for when it is added or enabled, and deleted with it.
  ["plugin", ["add", "install", "enable", "remove", "uninstall", "rm"]],
  ["plugins", ["add", "install", "enable", "remove", "uninstall", "rm"]],
]);

/** `omega setup` in these forms reports, or writes the project's chat config; it stores no key. */
const SETUP_WITHOUT_KEYS = [
  "--json",
  "--answers",
  "--dry-run",
  "--check",
  "--smoke",
  "--live",
  "--model-smoke",
  "--apply",
  "--write",
];

function changesKeys(args: readonly string[]): boolean {
  const changes = KEY_CHANGES.get(args[0] ?? "");
  if (changes === undefined) return false;
  if (changes !== "all") return changes.includes(args[1]?.toLowerCase() ?? "");
  return args[0] === "login" || args[0] === "logout"
    ? true
    : !args.some((arg) => SETUP_WITHOUT_KEYS.includes(arg));
}

/** One line at most, whatever the variable or the home holds. */
export const oneLine = (text: string): string => text.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "?");

let dropped: string | undefined;

/** The name that {@link settleProfileName} dropped in this process, as one short line of text. */
export function droppedProfileName(): string | undefined {
  if (dropped === undefined) return undefined;
  const name = oneLine(dropped);
  return name.length > 80 ? `${name.slice(0, 80)}...` : name;
}

/** `env` for a new start of the same command: with the dropped name, so that the new process says it again. */
export function withDroppedProfileName(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return dropped === undefined || env[OMEGA_PROFILE_ENV] !== undefined
    ? env
    : { ...env, [OMEGA_PROFILE_ENV]: dropped };
}

/**
 * What a command line does about an `OMEGA_PROFILE` that is no valid profile name. A command that changes keys is refused
 * (false: exit 2), because it would change another account than the one meant. Every other command goes on as if the
 * variable were not set, and one line on stderr says so and names the home whose keys are used (chat/key-homes.ts). The
 * variable is removed from `env` for that, so no later code reads the name, no folder comes from it, and the line is
 * written once. A request for help is left alone.
 */
export async function settleProfileName(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  stderr: { write(text: string): unknown },
): Promise<boolean> {
  dropped = undefined;
  if (["help", "--help", "-h"].includes(args[0] ?? "") || commandRequestsHelp(args)) return true;
  try {
    validateOmegaProfileEnv(env);
    return true;
  } catch (error) {
    if (!(error instanceof InvalidOmegaProfileError)) throw error;
    if (changesKeys(args)) {
      stopStartupProgress();
      stderr.write(`${oneLine(error.message)}\n`);
      return false;
    }
    dropped = error.rawValue;
  }
  delete env[OMEGA_PROFILE_ENV];
  const { commandEnvironment, keyHomes, keyHomesText } = await import("./chat/key-homes.js");
  const homes = keyHomesText(keyHomes(await commandEnvironment(args, env)));
  stopStartupProgress(); // "starting Omega… 2.6s" stands on the same line of a terminal
  stderr.write(
    `${OMEGA_PROFILE_ENV} "${droppedProfileName()}" is not a valid profile name, so omega goes on as if it were not set, with ${homes}. ` +
      `A profile name starts with a letter or digit and has only lower-case letters, digits, "-" or "_" (max 64 characters).\n`,
  );
  return true;
}
