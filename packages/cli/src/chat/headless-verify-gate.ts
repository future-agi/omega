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
 * `pnpm exec`), a package's `typecheck` and `check:*` scripts and `pnpm --filter <package> test` count as checks, and a line that only reads (`git status`, `git diff`,
 * `ls`, `grep`, ...) neither arms the gate nor undoes a check that passed. The gate runs no command itself: it only sends the model back with
 * {@link REMINDER}, and after the last reminder the finish is allowed and counted as an override.
 *
 * `--verify-gate on|off`, else the chat config's `"verifyGate": "on" | "off"`, else on. An interactive session (TUI or
 * line mode) passes no gate whatever the setting.
 *
 * The reminder makes the model run code of the project, so it needs a trusted folder: {@link chatVerificationInFolder}.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { createVerifyGate } from "@omega/agent-harness/agent";
import type { Message, ToolCall, ToolResult, VerifyGatePolicy } from "@omega/core";
import { execFile } from "../own-programs.js";
import { ownField } from "../own-fields.js";
import { NO_GIT_FETCH, NO_GIT_PROGRAMS } from "./git-programs.js";
import { directoryTrustAutoApprovalGate } from "./directory-trust.js";
import { isChatContractVerifierExplicitlyOff, resolveChatContractVerifierSetting } from "./headless-contract-verifier.js";
import { contentToText } from "./utils.js";
import { resolveVerifyTreeMode } from "./verify-tree.js";
import { testInvocation } from "./tui/red-green-invocation.js";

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

/** What a one-shot run verifies in this folder. */
export interface ChatVerification {
  readonly setting: ChatVerifyGateSetting;
  /** This run was asked for a check by name, and the folder is not trusted. */
  readonly refusal?: string;
  /** Only the default or a saved setting wants checks, and the folder is not trusted: the message is answered without them. */
  readonly isWithheld?: true;
}

/** What stderr says when files changed and {@link ChatVerification.isWithheld} holds. */
export const VERIFICATION_WITHHELD =
  "omega chat: Omega did not ask for a check of the changed files, because this directory is not trusted. To trust it, run `omega permissions trust-directory trusted` in it.\n";

/**
 * Verification starts code of the project (its tests after the reminder, the shell probes of the contract verifier), so none
 * starts in a folder that is not trusted, in full access neither. A check that this run asks for by name (`--verify-gate on`,
 * `--contract-verifier on`, `--verify-tree deep`, or a variable of the last two) is refused. Without one a message is only a
 * message: it is answered, and the setting is off here.
 */
export function chatVerificationInFolder(input: {
  readonly args: readonly string[];
  readonly config: { readonly verifyGate?: ChatVerifyGateSetting };
  readonly env: NodeJS.ProcessEnv;
  readonly workspaceRoot: string;
}): ChatVerification {
  const { args, env, workspaceRoot } = input;
  const setting = chatVerifyGateSetting(args, input.config);
  if (setting === "off" || directoryTrustAutoApprovalGate({ workspaceRoot, env })()) return { setting };
  const flag = flagValue(args);
  const isAskedFor =
    (flag.given && flag.value === "on") ||
    (!isChatContractVerifierExplicitlyOff(args, env) &&
      (resolveChatContractVerifierSetting(args, env) === "on" || resolveVerifyTreeMode({ args, env }) === "deep"));
  return isAskedFor
    ? { setting: "off", refusal: "omega chat: verification is refused until this workspace is trusted (use --trust-directory trusted)" }
    : { setting: "off", isWithheld: true };
}

/**
 * The run option for one chat turn: a fresh gate on `workspaceRoot` for a one-shot run with the setting on, else nothing,
 * so an interactive turn and a run with the gate off pass the same options as before the gate existed. It throws the
 * `refusal`, before any request to the model.
 */
export function chatHeadlessVerifyGateOption(input: {
  readonly oneShot: boolean;
  readonly setting: ChatVerifyGateSetting;
  readonly workspaceRoot: string;
  readonly refusal?: string | undefined;
}): { readonly verifyGate?: VerifyGatePolicy & Pick<ReturnType<typeof createVerifyGate>, "compareRegressions"> } {
  if (input.oneShot && input.refusal !== undefined) throw new Error(input.refusal);
  if (!input.oneShot || input.setting === "off") return {};
  const gate = withPackageScripts(input.workspaceRoot, createVerifyGate(input.workspaceRoot, {
    strictFallbackCommands: true,
    extendedTestRunners: true,
    allowCompoundVerification: true,
    ignoreReadOnlyCommands: true
  })) as ReturnType<typeof createVerifyGate>;
  return {
    verifyGate: Object.assign(
      gate,
      passingTests(gate, input.workspaceRoot),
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

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null ? ownField(value, key) : undefined;

/** A script by which a repository checks itself, such as `check:late-imports`. */
const CHECK_SCRIPT = /^check(?::[\w.-]+)+$/u;
/** One package by its name or its folder. A pattern can stand for none, and pnpm then ends well without a test. */
const ONE_PACKAGE = /^(?:\.\/)?[\w@][\w@./-]*$/u;
/** More folders than this are not searched for a package. */
const MOST_FOLDERS = 2_000;

/** One line that runs one script of one package: the script and the package's folder; undefined for any other line. */
function packageScript(root: string, call: ToolCall): { readonly script: string; readonly folder: string } | undefined {
  if (call.name !== "shell" && call.name !== "terminal_exec") return undefined;
  const command = field(call.arguments, "command");
  // Nothing that hides the exit code, starts a second program or is not plain words.
  if (typeof command !== "string" || !/^[\w@:./= \t-]+$/u.test(command.trim())) return undefined;
  const [program, ...words] = command.trim().split(/[ \t]+/u);
  if (program !== "pnpm" && program !== "npm" && program !== "yarn") return undefined;
  let wanted: string | undefined;
  if (program === "pnpm" && (words[0] === "--filter" || words[0] === "-F")) wanted = words.splice(0, 2)[1] ?? "";
  else if (program === "pnpm" && words[0]?.startsWith("--filter=") === true) wanted = words.shift()!.slice("--filter=".length);
  if (words[0] === "run") words.shift();
  const [script] = words;
  if (script === undefined || words.length !== 1) return undefined;
  // Without a filter the harness's own gate knows `test`.
  if (!CHECK_SCRIPT.test(script) && !(wanted !== undefined && script === "test")) return undefined;
  const cwd = field(call.arguments, "cwd");
  const start = path.resolve(root, typeof cwd === "string" ? cwd : ".");
  if (!isInside(root, start)) return undefined;
  const folder = wanted === undefined ? start : folderOfPackage(root, start, wanted);
  if (folder === undefined || typeof field(field(manifestIn(folder), "scripts"), script) !== "string") return undefined;
  return { script, folder };
}

const isInside = (root: string, folder: string): boolean => {
  const relative = path.relative(path.resolve(root), folder);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

function manifestIn(folder: string): unknown {
  try {
    return JSON.parse(readFileSync(path.join(folder, "package.json"), "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

function folderOfPackage(root: string, start: string, wanted: string): string | undefined {
  if (!ONE_PACKAGE.test(wanted) || wanted.includes("..")) return undefined;
  if (wanted.startsWith("./")) return isInside(root, path.resolve(start, wanted)) ? path.resolve(start, wanted) : undefined;
  const folders = [path.resolve(root)];
  for (let at = 0; at < folders.length && at < MOST_FOLDERS; at += 1) {
    const folder = folders[at]!;
    if (field(manifestIn(folder), "name") === wanted) return folder;
    try {
      for (const entry of readdirSync(folder, { withFileTypes: true }))
        if (entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "node_modules") folders.push(path.join(folder, entry.name));
    } catch {
      // A folder that cannot be read holds no package for us.
    }
  }
  return undefined;
}

/** The harness's gate, which also takes a repository's own `check:*` scripts and the tests of one package of a workspace. */
function withPackageScripts(root: string, gate: VerifyGatePolicy): VerifyGatePolicy {
  let isFound = false;
  // A filtered test must resolve to a package with that script. The generic runner
  // also accepts workspace selectors, including ones that match no packages.
  const filteredTest = (call: ToolCall): boolean => {
    const command = field(call.arguments, "command");
    return typeof command === "string" && /^pnpm\s+(?:--filter[=\s]|-F\s)\S+\s+(?:run\s+)?test$/u.test(command.trim());
  };
  return {
    ...gate,
    invokesEntryPoint(call) {
      if (packageScript(root, call) === undefined) return !filteredTest(call) && gate.invokesEntryPoint(call);
      isFound = true;
      return true;
    },
    entryPointsFound: () => isFound || gate.entryPointsFound(),
    testsRan(call: ToolCall, result: ToolResult) {
      const ran = packageScript(root, call);
      if (ran === undefined) return !filteredTest(call) && gate.testsRan?.(call, result) === true;
      const { content } = result;
      if (result.ok !== true || field(content, "exitCode") !== 0 || field(content, "timedOut") === true || field(content, "cancelled") === true) return false;
      // A check prints what it likes. A test run has to show that tests ran, as one in that folder would.
      if (ran.script !== "test") return true;
      const there: ToolCall = { ...call, arguments: { command: "pnpm test", cwd: ran.folder } };
      return gate.invokesEntryPoint(there) && gate.testsRan?.(there, result) === true;
    }
  };
}

/** Said by a runner that ends with exit code 0 and ran nothing, or that hides a failure. */
const NOTHING_RAN = /\bno tests? (?:ran|found|files? found|to run|specified)\b|\bno test files\b|(?:^|[^\d.])0 (?:tests?|passed|passing)\b|\b(?:ran|tests?:?|collected) 0\b/iu;
const SOME_FAILED = /(?:^|[^\d.])[1-9]\d* (?:failed|failing|failures?|errors?)\b|^not ok\b|\bfail(?:ed|ures?)?[:=] ?[1-9]|^# fail [1-9]|^FAIL\b/imu;

/**
 * The gate reads a pass from the summary of the runners it knows. `node test.js` with a few asserts prints nothing, or "ok", and ends
 * with exit code 0: the small fix was done, and the model was sent back to run the tests it had just run. So a plain test command
 * whose exit code is the tests' own counts, unless its output says that nothing ran or something failed, or this run rewrote what
 * the command starts (`package.json`, a makefile).
 */
function passingTests(
  gate: ReturnType<typeof createVerifyGate>,
  root: string
): Pick<ReturnType<typeof createVerifyGate>, "invokesEntryPoint" | "testsRan"> {
  const invokes = gate.invokesEntryPoint.bind(gate);
  const ran = gate.testsRan?.bind(gate);
  const startsTests = scriptsOf(root);
  const isPlainTest = (call: ToolCall): boolean => {
    if (call.name !== "shell" && call.name !== "terminal_exec") return false;
    if (ownField(call.arguments, "background") === true || !gate.graderPathsAbsent()) return false;
    const words = ownField(call.arguments, "args");
    const line = [ownField(call.arguments, "command"), ...(Array.isArray(words) ? words : [])].join(" ");
    const run = testInvocation({ name: call.name, ok: true, detail: line, arguments: call.arguments }, root);
    return run !== undefined && run.pure && run.exitIsTheTests && scriptsOf(root) === startsTests;
  };
  return {
    invokesEntryPoint: (call) => invokes(call) || isPlainTest(call),
    testsRan: (call, result) => {
      if (ran?.(call, result) === true) return true;
      const { content } = result;
      if (!result.ok || !isPlainTest(call) || content === null || typeof content !== "object" || Array.isArray(content)) return false;
      if (ownField(content, "exitCode") !== 0 || ownField(content, "timedOut") === true || ownField(content, "cancelled") === true) return false;
      const said = [ownField(content, "stdout"), ownField(content, "stderr")].filter((text) => typeof text === "string").join("\n").replace(COLOURS, "");
      return !NOTHING_RAN.test(said) && !SOME_FAILED.test(said);
    }
  };
}

const COLOURS = /\u001b\[[0-?]*[ -/]*[@-~]/gu;

/** The files that say what `npm test` and `make test` start, as one string. */
function scriptsOf(root: string): string {
  return ["package.json", "GNUmakefile", "makefile", "Makefile"].map((name) => {
    try {
      const text = readFileSync(path.join(root, name), "utf8");
      return name === "package.json" ? JSON.stringify(ownField(JSON.parse(text) as object, "scripts")) : text;
    } catch {
      return "";
    }
  }).join("\0");
}

/**
 * The answer of a run whose first answer the gate sent back: that one, and behind it what the model said after the
 * reminder, which is often only the result of the tests. `messages` are the run's own. An answer that is not the model's
 * last message, such as one that an output rule replaced, stays as it is.
 */
export function answerWithFirstSummary(answer: string, messages: readonly Message[]): string {
  const at = messages.map((message) => field(message.metadata, "runtimeContinuation") === "verify_before_finish" && message.content === REMINDER).lastIndexOf(true);
  const first = messages[at - 1];
  const last = messages.at(-1);
  if (at < 0 || first?.role !== "assistant" || last?.role !== "assistant") return answer;
  const [summary, after] = [contentToText(first.content).trim(), contentToText(last.content).trim()];
  if (summary === "" || after !== answer.trim() || after.includes(summary)) return answer;
  return after === "" || summary.includes(after) ? summary : `${summary}\n\n${after}`;
}
