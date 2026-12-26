/**
 * The strict verify gate on a headless `omega chat "<prompt>"` run.
 *
 * A one-shot run (a prompt given as an argument) passes core's strict verify gate (`OmegaRuntimeRunOptions.verifyGate`)
 * built on the chat workspace root by the harness's `createVerifyGate`, with a budget of
 * {@link CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES} reminders. The gate arms only when the run changed files of the project: after
 * a file write, edit, delete or move, or when the files are not as they were at the last look ({@link projectState}): before and
 * after each command, and at the end when a command may still go on beside the run. A command that changed none, such as a test run that fails, gets no reminder: "run the tests and tell me which fail"
 * asks for a report, and nobody asked for a repair. After a change, a successful run of one of the workdir's own test entry points clears it; with no entry
 * point in the workdir, any successful command does. Direct `vitest`, `jest` and `tsc` runs (also through `npx` or
 * `pnpm exec`) and a package's `typecheck` script count as checks, and a line that only reads (`git status`, `git diff`,
 * `ls`, `grep`, ...) neither arms the gate nor undoes a check that passed. The gate runs no command itself: it only sends the model back with
 * {@link REMINDER}, and after the last reminder the finish is allowed and counted as an override.
 *
 * `--verify-gate on|off`, else the chat config's `"verifyGate": "on" | "off"`, else on. An interactive session (TUI or
 * line mode) passes no gate whatever the setting.
 */
import { createHash } from "node:crypto";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { createVerifyGate } from "@omega/agent-harness/agent";
import type { VerifyGatePolicy } from "@omega/core";
import { execFile } from "../own-programs.js";
import { NO_GIT_FETCH, NO_GIT_PROGRAMS } from "./git-programs.js";

/** The launch flag that turns the headless gate on or off. */
export const CHAT_VERIFY_GATE_FLAG = "--verify-gate";

/** Reminders the headless gate sends before it allows an unverified finish (core `VerifyGatePolicy.maxNudges`). */
export const CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES = 1;

export type ChatVerifyGateSetting = "on" | "off";

type FlagValue = { readonly given: false } | { readonly given: true; readonly value: string | undefined };

/** The last `--verify-gate <value>` or `--verify-gate=<value>` in `args`; a following flag or the end is no value. */
function flagValue(args: readonly string[]): FlagValue {
  let found: FlagValue = { given: false };
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (token === CHAT_VERIFY_GATE_FLAG) {
      const next = args[index + 1];
      found = { given: true, value: next !== undefined && !next.startsWith("--") ? next : undefined };
    } else if (token.startsWith(`${CHAT_VERIFY_GATE_FLAG}=`)) {
      found = { given: true, value: token.slice(CHAT_VERIFY_GATE_FLAG.length + 1) };
    }
  }
  return found;
}

/** The usage error for a `--verify-gate` value other than `on` or `off`, or `undefined` when the flag is absent or valid. */
export function chatVerifyGateLaunchError(args: readonly string[]): string | undefined {
  const flag = flagValue(args);
  if (!flag.given || flag.value === "on" || flag.value === "off") return undefined;
  const got = flag.value === undefined ? "no value" : JSON.stringify(flag.value);
  return `omega chat: ${CHAT_VERIFY_GATE_FLAG} takes on or off; got ${got}.\n`;
}

/** The flag's value when given, else the chat config's `verifyGate`, else `"on"`. */
export function chatVerifyGateSetting(args: readonly string[], config: { readonly verifyGate?: ChatVerifyGateSetting }): ChatVerifyGateSetting {
  const flag = flagValue(args);
  if (flag.given && (flag.value === "on" || flag.value === "off")) return flag.value;
  return config.verifyGate ?? "on";
}

/**
 * The run option for one chat turn: a fresh gate on `workspaceRoot` for a one-shot run with the setting on, else nothing,
 * so an interactive turn and a run with the gate off pass the same options as before the gate existed.
 */
export function chatHeadlessVerifyGateOption(input: {
  readonly oneShot: boolean;
  readonly setting: ChatVerifyGateSetting;
  readonly workspaceRoot: string;
}): { readonly verifyGate?: VerifyGatePolicy } {
  if (!input.oneShot || input.setting === "off") return {};
  return {
    verifyGate: Object.assign(
      createVerifyGate(input.workspaceRoot, {
        strictFallbackCommands: true,
        extendedTestRunners: true,
        allowCompoundVerification: true,
        ignoreReadOnlyCommands: true
      }),
      { maxNudges: CHAT_HEADLESS_VERIFY_GATE_MAX_NUDGES, workspaceState: projectState(input.workspaceRoot), nudgeText: REMINDER }
    )
  };
}

/** What a changed run is told once. It orders no repair of a test that this run did not break. */
export const REMINDER =
  "You changed files. Run the project's tests that cover them. If they fail because of your change, repair your change; otherwise say which fail.";

/** More files than this are not looked at: then a command counts as a change, as before. */
const MOST_FILES = 50_000;
/** What a test run, a tool or Omega itself leaves behind. No change of the project, unless git keeps it as a part of it. */
const LEFT_BEHIND =
  /(?:^|\/)(?:node_modules|\.git|\.omega|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.nyc_output|coverage|htmlcov|test-results|playwright-report|\.turbo|\.cache)(?:\/|$)|\.(?:pyc|log|tsbuildinfo)$|(?:^|\/)(?:\.coverage|junit[^/]*\.xml)$/u;

/** What git prints in that folder, undefined when it ends with an error. It starts no program that the project names. */
function gitSays(root: string, args: readonly string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      [...NO_GIT_PROGRAMS, "-C", root, ...args],
      { env: { ...process.env, ...NO_GIT_FETCH, GIT_OPTIONAL_LOCKS: "0" }, timeout: 20_000, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout) => resolve(error === null ? stdout : undefined)
    );
  });
}

/** The files that git knows or would take; undefined where it says nothing about this folder. */
async function filesOfGit(root: string): Promise<readonly string[] | undefined> {
  const [ignored, kept, others] = await Promise.all([
    gitSays(root, ["check-ignore", "-q", "."]),
    gitSays(root, ["ls-files", "-z", "--cached"]),
    gitSays(root, ["ls-files", "-z", "--others", "--exclude-standard"])
  ]);
  if (ignored !== undefined || kept === undefined || others === undefined) return undefined;
  const files = new Set(kept.split("\0"));
  for (const file of others.split("\0")) if (!LEFT_BEHIND.test(file)) files.add(file);
  files.delete("");
  return files.size === 0 ? undefined : [...files];
}

/**
 * Looks at the files of a project, as often as it is called: one string for their names, sizes and times. The same string,
 * nothing changed. Undefined when there are more than `most`, and then it does not look again.
 */
export function projectState(root: string, most = MOST_FILES): () => Promise<string | undefined> {
  let isTooLarge = false;
  return async () => {
    if (isTooLarge) return undefined;
    const known = await filesOfGit(root);
    const seen = new Map<string, string>();
    // Without git the folder itself, and with git a folder that has a git of its own: git names only that folder.
    const folders = known === undefined ? [""] : [];
    let waiting = known ?? [];
    for (;;) {
      if (seen.size + waiting.length + folders.length > most) {
        isTooLarge = true;
        return undefined;
      }
      for (let at = 0; at < waiting.length; at += 200) {
        const some = waiting.slice(at, at + 200);
        const infos = await Promise.all(some.map((file) => lstat(path.join(root, file)).catch(() => undefined)));
        infos.forEach((info, index) => {
          if (info?.isDirectory() === true) folders.push(some[index]!);
          else seen.set(some[index]!, `${info?.size} ${info?.mtimeMs} ${info?.mode}`);
        });
      }
      const folder = folders.pop();
      if (folder === undefined) break;
      const entries = await readdir(path.join(root, folder)).catch(() => []);
      waiting = entries.map((entry) => path.join(folder, entry)).filter((file) => !LEFT_BEHIND.test(file.replaceAll("\\", "/")));
    }
    const sum = createHash("sha256");
    for (const file of [...seen.keys()].sort()) sum.update(JSON.stringify([file, seen.get(file)]));
    return sum.digest("hex");
  };
}
