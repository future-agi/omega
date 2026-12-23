import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync } from "node:fs";
import path from "node:path";
import type { SandboxCommandInspection, SandboxRunCommand } from "@omega/core";
import { loadManagedSettings } from "./managed-settings.js";
import { resolvePermissionProfile, type PermissionProfile } from "./permission-profiles.js";
import type { ChatCommandIo } from "./types.js";

/** The factor of a line the sandbox could not check to its end, on an inspection and on the card. */
export const UNFINISHED_LINE_FACTOR = "line_not_fully_checked";

/** What the rules in force are read from. */
type RulesIo = Pick<ChatCommandIo, "env" | "getPermissionProfile">;

/** A deny rule that can name a command line: one with a part for the line, or a wildcard. A bare tool name cannot. */
const NAMES_A_LINE = /[*:\s]/u;

/** Why a line the sandbox could not check to its end does not run where nobody can be asked; undefined for any other. */
export function unfinishedLine(
  inspection: SandboxCommandInspection | undefined,
): string | undefined {
  return inspection?.unresolved.find((entry) => entry.factor === UNFINISHED_LINE_FACTOR)?.detail;
}

/** For the card of such a line: where the check stopped. */
export function whereTheCheckStopped(inspection: SandboxCommandInspection | undefined): string[] {
  const part = unfinishedLine(inspection) === undefined ? undefined : inspection?.unresolved[1];
  return part === undefined ? [] : [`check stopped: ${part.detail}`];
}
/**
 * The same refusal where a person could be asked but may not decide: with a managed policy, or a deny rule for
 * commands in the active permission profile, nobody's yes may take the place of a rule Omega could not check.
 */
export function unfinishedLineRefusal(
  inspection: SandboxCommandInspection | undefined,
  io: RulesIo,
): string | undefined {
  const refusal = unfinishedLine(inspection);
  return refusal !== undefined && rulesForbidIt(io) ? refusal : undefined;
}

/** Parts the check leaves and then reads on: a denied program or a protected path in the rest of the line is still found. */
const LEFT_AND_READ_ON: readonly string[] = [
  "command lines nested too deeply",
  "brace expansion too large to enumerate",
  "more values of a loop or a variable than are checked",
];
/**
 * Full access where nobody can be asked (a one-shot chat, a script, a scheduled task): a line with such a part starts,
 * and the note that is returned says that the part was not checked. Only while nothing but Omega's own lists could stand
 * in it: undefined with a managed policy, a deny or ask rule in the profile, or protected paths the person added, and for
 * any other line. The start is prepared as a person's yes is: one run of this line, and the rules are read again before it.
 */
export function startsWithoutQuestion(
  inspection: SandboxCommandInspection | undefined,
  sandbox: object,
  command: SandboxRunCommand | undefined,
  io: RulesIo,
): string | undefined {
  if (unfinishedLine(inspection) === undefined || inspection?.refusal !== undefined)
    return undefined;
  const part = inspection?.unresolved[1]?.detail ?? "";
  const { primaryRoot, ownPaths } = sandbox as Partial<AskedSandbox>;
  const more = inspection?.unresolved.some((entry) => entry.factor === "confined_file_delete");
  if (!LEFT_AND_READ_ON.includes(part) || more === true) return undefined;
  if (primaryRoot === undefined || ownPaths !== false) return undefined;
  const allowed = (): boolean => !anyOwnRule(io, primaryRoot);
  if (!allowed()) return undefined;
  if (command !== undefined) oneRunOf(sandbox, command, allowed)();
  return `part of this command line was not checked against the protected paths (${part})`;
}

/** Whether the company, or the profile, set any deny or ask rule. */
function anyOwnRule(io: RulesIo, workspace: string): boolean {
  const ruled = (profile: PermissionProfile): boolean =>
    [...(profile.tools?.deny ?? []), ...(profile.tools?.ask ?? [])].length > 0;
  const env = io.env ?? process.env;
  if (loadManagedSettings(env).active) return true;
  const profile = io.getPermissionProfile?.();
  if (profile === undefined) return false;
  const saved = resolvePermissionProfile(profile.name, workspace, env);
  return ruled(profile) || (saved.ok && ruled(saved.profile));
}

/** Read each time. With `workspace`, the saved profile of that name is read too: a session may hold an older copy. */
function rulesForbidIt(io: RulesIo, workspace?: string): boolean {
  const env = io.env ?? process.env;
  if (loadManagedSettings(env).active) return true;
  const profile = io.getPermissionProfile?.();
  if (profile === undefined) return false;
  if (deniesLines(profile)) return true;
  if (workspace === undefined) return false;
  const saved = resolvePermissionProfile(profile.name, workspace, env);
  return saved.ok && deniesLines(saved.profile);
}

function deniesLines(profile: PermissionProfile): boolean {
  return (profile.tools?.deny ?? []).some((rule) => NAMES_A_LINE.test(rule.trim()));
}

/**
 * The chat's own sandbox, as far as a yes is concerned: `lines` names it (the same object through any wrapper around
 * the sandbox) and `primaryRoot` is where its commands run. A sandbox without them takes no yes. `ownPaths`: whether
 * the person protects paths of their own in it.
 */
export interface AskedSandbox {
  readonly lines: object;
  readonly primaryRoot: string;
  readonly ownPaths: boolean;
}

/** A person's yes to one run of one line. */
interface OneRun {
  readonly until: number;
  /** Reads the rules again, right before the line starts. */
  readonly stillAllowed: () => boolean;
}

const VALID_FOR_MS = 5 * 60_000;
/** The unused yeses of each sandbox, by line. In this process's memory only. */
const given = new WeakMap<object, Map<string, OneRun[]>>();
/** The yes the current `run` took, if it had one. */
const taken = new AsyncLocalStorage<OneRun | undefined>();

/**
 * Prepares the yes to `command`, before the card is shown; the caller calls the result once a person who saw the
 * whole card said yes. Only the chat's two cards for a command use it: the approval gate's and the `!` line's. One yes
 * is one run of exactly this line, in this folder and with this input, within some minutes.
 */
export function yesToUnfinishedLine(
  sandbox: object,
  command: SandboxRunCommand,
  io: RulesIo,
): () => void {
  const { primaryRoot } = sandbox as Partial<AskedSandbox>;
  return oneRunOf(sandbox, command, () => !rulesForbidIt(io, primaryRoot));
}

function oneRunOf(
  sandbox: object,
  command: SandboxRunCommand,
  stillAllowed: () => boolean,
): () => void {
  const { lines, primaryRoot } = sandbox as Partial<AskedSandbox>;
  if (lines === undefined || primaryRoot === undefined) return () => undefined;
  const key = keyOf(command, primaryRoot);
  let used = false;
  return () => {
    if (used) return;
    used = true;
    const all = given.get(lines) ?? new Map<string, OneRun[]>();
    given.set(lines, all);
    const yes = { until: Date.now() + VALID_FOR_MS, stillAllowed };
    all.set(key, [...(all.get(key) ?? []), yes]);
  };
}

/**
 * Runs `start`, one `run` of the sandbox, with the yes to its line if there is one. The yes is used up here, before
 * anything else happens: also when the command then does not start, and by the first of two runs at the same moment.
 */
export function withYesToLine<T>(
  sandbox: AskedSandbox,
  command: SandboxRunCommand,
  start: () => T,
): T {
  return taken.run(takeYes(sandbox, command), start);
}

/** Whether the current `run` has a yes to its line, and no rule was added since that forbids one. */
export function hasYesToLine(): boolean {
  const yes = taken.getStore();
  return yes !== undefined && yes.until > Date.now() && yes.stillAllowed();
}

function takeYes(sandbox: AskedSandbox, command: SandboxRunCommand): OneRun | undefined {
  const all = given.get(sandbox.lines);
  if (all === undefined || all.size === 0) return undefined;
  const key = keyOf(command, sandbox.primaryRoot);
  const [first, ...others] = (all.get(key) ?? []).filter((yes) => yes.until > Date.now());
  if (others.length === 0) all.delete(key);
  else all.set(key, others);
  return first;
}

/** The command's environment is not part of it: the host adds the session's own variables when the command starts. */
function keyOf(command: SandboxRunCommand, root: string): string {
  const folder = path.resolve(root, command.cwd ?? ".");
  const input = command.stdin === undefined ? "none" : `text ${command.stdin}`;
  const parts = [realFolder(folder), input, command.command, ...(command.args ?? [])];
  return parts.map((part) => `${part.length}:${part}`).join("");
}

function realFolder(folder: string): string {
  try {
    return realpathSync(folder);
  } catch {
    return folder;
  }
}
