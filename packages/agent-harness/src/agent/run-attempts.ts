// K parallel attempts on private copies of one workdir, kept by the attempt's OWN check. One concern: the helper the Harbor
// entry and `agent-harness run` both call; the runtime still runs ONE task in ONE workdir, each attempt is an ordinary `runTask`.
//
// What it does, for `attempts > 1`: copy the workdir K times (plus one pristine copy) outside it, start the K attempts together
// under ONE wall-clock limit and ONE dollar budget, re-run each attempt's own checks in its copy, keep one attempt and make the
// real workdir equal its copy. Side effects outside a copy (installed packages, services, files at absolute paths) are SHARED:
// the copies isolate the workdir only. The result's `usage.costUsd` is the SUM over all attempts.
//
// The dollar total is checked as each reply settles and before each call starts. A call cut in flight is not in `usage.costUsd`
// (it settles after the cost is read), and an `attempts.cost_unsettled` event then marks the sum as a lower bound: the total can
// still pass the budget by up to one call per attempt.
//
// The selector never reads, lists, opens or runs anything outside the attempt's copy (no grader or hidden location) and makes
// no model call.
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  accessSync, chmodSync, closeSync, constants, cpSync, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, readlinkSync,
  opendirSync, realpathSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, utimesSync, writeFileSync, type BigIntStats, type Stats
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import {
  OmegaSpendBudgetExceededError, createSpendBudgetLedger, createSpendBudgetedModelProvider, keepInternalCallsOnGenerate, knownModelPrice, modelCallPrice, priceTokensUsd, registerTraceEventDetailConsumer, traceEventDetail,
  type ModelProvider, type ModelRequest, type ModelResponse, type OmegaModelPrice, type OmegaSpendAttemptSettlement, type OmegaSpendBudgetLedger, type TraceEvent, type TraceSink
} from "@omega/core";
import { planAttemptLinks } from "./attempt-link-policy.js";
import type { AgentRunner, AgentTaskInput, AgentTaskResult } from "./contract.js";
import { swarmCriticFromResolvedReview, type CriticOptions, type CriticVerdict } from "./critic-review.js";
import { createSwarmBoard, readSwarmChanges, type SwarmCritic, type SwarmKind, type SwarmScanLimit, type SwarmStatus, type SwarmView } from "./swarm-board.js";
import type { HarnessProfile } from "./profiles.js";
export type { SwarmChange, SwarmCritic, SwarmKind, SwarmScanLimit, SwarmStatus, SwarmView } from "./swarm-board.js";

/** Where a grader keeps its tests while the agent runs (Harbor 0.24: `tests_dir`, `solution_dir` of its trial paths). */
export const GRADER_PATHS: readonly string[] = ["/tests", "/solution"];
/** The most attempts one run starts. */
export const MAX_ATTEMPTS = 8;

/** Invalid attempts configuration or workdir setup, reported before any model call. */
export class AttemptsUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AttemptsUsageError";
  }
}

/** True for an absolute path that is already normalized: no `.` or `..` part, no doubled or trailing slash, not the root. */
export function isNormalizedAbsolutePath(path: string): boolean {
  return typeof path === "string" && path.startsWith("/") && path !== "/" && !path.includes("\0") && !path.endsWith("/") && posix.normalize(path) === path;
}

/** A copy of `request` that carries `seed`, keeping the hidden own fields a plain spread would drop. */
function requestWithSeed(request: ModelRequest, seed: number): ModelRequest {
  const copy: ModelRequest = { ...request };
  for (const key of Reflect.ownKeys(request)) {
    const descriptor = Object.getOwnPropertyDescriptor(request, key);
    if (descriptor !== undefined && descriptor.enumerable !== true) Object.defineProperty(copy, key, descriptor);
  }
  Object.defineProperty(copy, "seed", { value: seed, enumerable: true, writable: true, configurable: true });
  return copy;
}

/** A layer over `provider` that sets `request.seed` to `seed` on every generate and stream request. The caller's request is not changed. */
export function seedModelProvider(provider: ModelProvider, seed: number): ModelProvider {
  if (!Number.isSafeInteger(seed) || seed < 0) throw new AttemptsUsageError("the attempts seed must be a whole number, 0 or more");
  return keepInternalCallsOnGenerate(provider, Object.create(provider, {
    generate: { value: (request: ModelRequest): Promise<ModelResponse> => provider.generate(requestWithSeed(request, seed)) },
    ...(provider.stream === undefined ? {} : {
      stream: { value: (request: ModelRequest) => provider.stream!(requestWithSeed(request, seed)) }
    })
  }) as ModelProvider);
}

/** `profile` with its curiosity organ seeded by `seed`; the same profile when that organ is off. The input is not changed. */
export function profileWithSeed(profile: HarnessProfile, seed: number): HarnessProfile {
  const organs = profile.organs;
  if (organs === undefined || organs.curiosity === false) return profile;
  return { ...profile, organs: { ...organs, curiosity: { baseSeed: seed } } };
}

/** What `runAttempts` passes to the factory for each attempt: its index, seed, abort signal, trace sinks and provider wrapper. */
export interface AttemptContext {
  readonly index: number;
  /** Per-run board and peer tools, present in shared-board mode. */
  readonly swarm?: SwarmView;
  /** `seedBase + index`; present only when the run has a `seedBase`. The provider `wrapProvider` returns already sends it on every request. */
  readonly seed?: number;
  /** Fires at the run's abort, the dollar or wall-clock limit, peer promotion or a pristine integrity stop. */
  readonly signal: AbortSignal;
  /** Sinks the attempt's agent must be built with: they record its tool calls for its own check. */
  readonly traceSinks: readonly TraceSink[];
  /** Meters the attempt's model calls against the shared budget; build the attempt's agent over the provider it returns. */
  wrapProvider(provider: ModelProvider): ModelProvider;
}

/** Builds the agent of one attempt. Called once per attempt, before any starts. */
export type AttemptFactory = (context: AttemptContext) => {
  readonly runTask: AgentRunner;
  /** Review mode only: use the context's metered provider and the critic's sandbox and trace sinks. */
  readonly createCriticAgent?: CriticOptions["createCriticAgent"];
};

/** A value-free event: a name and a count. */
export type AttemptsEvent =
  | { readonly kind: "attempts.grader_path_present"; readonly count: number }
  /** The real workdir differs from its state before the run, before the kept attempt is applied: something wrote to it directly. */
  | { readonly kind: "attempts.workdir_touched"; readonly count: number }
  /**
   * If preflight finds any blocked changes, the whole apply plan is refused without writes. The count identifies how many
   * entries blocked preflight, such as special entries, occupied targets or target links absent from the baseline, unwritable
   * targets, or mode changes when a non-root runner does not own the directory being changed (the workdir root or an existing
   * subdirectory). If a host abort blocks an unverified copy, the apply deadline expires, the workdir identity changes, or a
   * verified copy fails integrity validation, the event reports one skipped apply instead of an entry count. Write-time skips,
   * including filesystem errors, count the affected steps and leave completed writes in place. A verified apply authenticates
   * its source and retains at most 256 MiB of changed file contents in memory. A rejected verified copy is not replaced with a fallback.
   */
  | { readonly kind: "attempts.apply_skipped"; readonly count: number }
  /**
   * When the cost is read: how many attempts still have a model call in flight (cut by a stop, its reservation not yet settled).
   * That call is not in `costUsd` or `perAttempt`, so the sum is a lower bound.
   */
  | { readonly kind: "attempts.cost_unsettled"; readonly count: number }
  /**
   * Swarm mode with a critic: how many attempts got no critic check because reading their change set passed a scan limit
   * (a file over 8 MiB or 64 MiB read in all, or more than 16,384 entries across the pristine snapshot and the copy), changed or not.
   */
  | { readonly kind: "attempts.critic_size_limit" | "attempts.critic_entry_limit"; readonly count: number }
  /**
   * The pristine snapshot could not be verified: `count` is the number of entries that differ from the recorded digest (entry
   * types, file contents, link targets, file or directory mode bits), or 1 if a scan reached a limit or could not read the tree.
   * No attempt is applied, kept or promoted. The failed result names a scan limit if one was reached. Each scan accepts at
   * most 131,072 entries (including the root), 128 levels below the root, 256 MiB per file and 1 GiB total. It checks for a
   * two-second scan timeout or the end of the run budget between filesystem operations. A larger run budget does not raise
   * these per-scan limits. Copies can be staged before the initial validation refuses the run without starting workers.
   */
  | { readonly kind: "attempts.pristine_changed"; readonly count: number };

type SwarmSelector = { readonly critic: "own-check" | "review" };

/** A shared-board run can omit the width to use four private copies. */
export interface SwarmAttemptsOptions extends Omit<AttemptsOptions, "attempts"> {
  readonly swarm: true | SwarmSelector;
  readonly attempts?: number;
}

/** Settings for a run with an explicit width. */
export interface AttemptsOptions {
  /** Integer from 1 to 8. A single isolated-mode attempt runs in the real workdir. */
  readonly attempts: number;
  /** Share a board across private copies and promote the first verified result. */
  readonly swarm?: boolean | SwarmSelector;
  /** Optional host check for `swarm: true`. Absence selects the copy's own checks. */
  readonly critic?: SwarmCritic;
  /**
   * The sum of the cost of every attempt's model calls, priced as core's spend ledger prices them, with a long prompt at its
   * model's long-prompt list price. Required. A model the ledger cannot price counts as exceeding it: the call is refused.
   */
  readonly budgetUsd: number;
  /** Authoritative per-model USD prices for the ledger; absent: core's built-in table. */
  readonly priceTable?: Readonly<Record<string, OmegaModelPrice>>;
  /**
   * Wall clock from the start, for everything: attempts, selection and the apply step. Both stop timers count from the start of
   * the run, so copies that take time shorten the wait; copies that outlast the limit stop the attempts at once. Own-check
   * approval must fit in the check phase, and revalidation for apply must fit in the full run budget. A zero exit keeps
   * its selection credit even if the approval scan expires. Checks between synchronous operations cannot interrupt I/O.
   */
  readonly budgetMs?: number;
  /**
   * Wall clock from the start that the hard stop (the wait for an attempt that ignores its signal) never passes: the host's kill
   * time. The grace after the limit shrinks to fit under it, to nothing at `budgetMs` itself. A safe integer, `budgetMs` or more.
   * Absent: no ceiling. A library option: neither the CLI nor the Harbor adapter has a flag for it.
   */
  readonly hardStopCeilingMs?: number;
  /**
   * The seed of attempt 0 (a safe integer, 0 or more); attempt j gets `seedBase + j`. Absent: no seed is set. The provider
   * `wrapProvider` returns puts it on every model request, so a provider that honors `request.seed` samples reproducibly; one
   * that ignores it does not.
   */
  readonly seedBase?: number;
  /** Normalized absolute grader locations. They augment {@link GRADER_PATHS} in swarm mode and replace them in isolated mode. */
  readonly graderPaths?: readonly string[];
  /** Where the private copies go; must be outside the workdir. Default the OS temp dir. */
  readonly tempRoot?: string;
  /** Time kept at the end of the limit for selection and the apply step. Default min(300 s, a quarter of the limit). */
  readonly selectionReserveMs?: number;
  /** Cap of one re-run check (default 120 s). */
  readonly checkTimeoutMs?: number;
  /** Cap of all re-run checks of one attempt (default 300 s). */
  readonly checksTotalMs?: number;
  /** A value-free event: a name and a count. */
  readonly onEvent?: (event: AttemptsEvent) => void;
}

interface ReviewMetrics {
  readonly criticMode: CriticVerdict["executionMode"];
  readonly criticTurns: number;
  readonly criticTokens: number;
  readonly criticMs: number;
}

/** Value-free counts and timing from the shared-board run. */
export interface SwarmReceipt {
  readonly mode: "swarm";
  readonly boardTotals: Readonly<Record<SwarmKind, number>>;
  /** Index of the promoted copy, or -1 if no promotion was kept. Peer stops are counted even if promotion is revoked. */
  readonly promotedIndex: number;
  /** Elapsed milliseconds at promotion, or null if the selector chose the result. */
  readonly promotedAtMs: number | null;
  readonly stoppedByPromotion: number;
  readonly criticChecksRun: number;
  readonly perAttempt: readonly (Partial<ReviewMetrics> & {
    /**
     * A reviewer verdict counts as `passed-critic` only when the promotion decision validates its edit. A dollar stop
     * that interrupts only the review reports `failed` verification; the completed worker can still be selected.
     * `changed-after-critic` can also describe an approved copy whose edit differs at the apply boundary.
     */
    readonly status: SwarmStatus; readonly stoppedByPromotion: boolean; readonly costUsd: number | null; readonly ms: number; readonly posts: number;
    /** Present when a scan limit kept the critic from checking this attempt. */
    readonly criticDisabled?: SwarmScanLimit;
  })[];
}

/** The `attempts` block of a `runAttempts` result: how many attempts ran and passed their own check, which one was kept, and per-attempt cost and time. */
export interface AttemptsBlock {
  readonly swarm?: SwarmReceipt;
  readonly attemptsRun: number;
  readonly attemptsPassedOwnCheck: number;
  /** Zero-based index of the selected candidate, even if its plan was refused or made no writes. -1 if none was selected. */
  readonly selectedIndex: number;
  readonly selectorRanTests: boolean;
  readonly selectorHiddenTestsAbsent: boolean;
  /** Attempts stopped by the dollar budget or the wall-clock limit. */
  readonly budgetStops: number;
  /** Settled cost only: a call cut in flight is not in `costUsd`; `attempts.cost_unsettled` then marks the sum as a lower bound. */
  readonly perAttempt: readonly { readonly costUsd: number | null; readonly ms: number }[];
  /** Present when the pristine digest could not be verified (`attempts.pristine_changed`): no attempt was applied. */
  readonly pristineChanged?: true;
}

/**
 * The kept attempt's task result (attempt 0's when none is kept) and the `attempts` block. A refusal to apply for integrity
 * reports `failed` with `attempts_integrity_refused` and retains the receipt and aggregate spend. A host abort with no writes,
 * including an empty plan, reports `canceled` unless integrity validation refused the apply. Without a host abort or refusal,
 * an empty plan preserves the selected attempt's result.
 */
export interface RunAttemptsResult {
  readonly result: AgentTaskResult;
  readonly attempts: AttemptsBlock;
}

/** The limits `resolveAttemptsBudget` returns: the dollar total and the wall-clock limit in milliseconds, each present only when it applies. */
export interface AttemptsBudget {
  readonly budgetUsd?: number;
  readonly budgetMs?: number;
}

/**
 * Checks the option values and resolves the wall-clock limit. `runDeadlineMs` is the single-attempt limit when the run has a
 * deadline (the entry's `--deadline-sec` minus its margin): it is the default limit and the ceiling of `budgetSec`.
 * Throws {@link AttemptsUsageError}.
 */
export function resolveAttemptsBudget(input: {
  readonly attempts: number; readonly budgetUsd?: number; readonly budgetSec?: number; readonly runDeadlineMs?: number;
}): AttemptsBudget {
  const { attempts, budgetUsd, budgetSec, runDeadlineMs } = input;
  if (!Number.isSafeInteger(attempts) || attempts < 1 || attempts > MAX_ATTEMPTS) {
    throw new AttemptsUsageError(`attempts must be a whole number from 1 to ${MAX_ATTEMPTS}`);
  }
  if (budgetUsd !== undefined && !(Number.isFinite(budgetUsd) && budgetUsd > 0)) throw new AttemptsUsageError("the attempts budget in USD must be a positive number");
  if (budgetSec !== undefined && !(Number.isSafeInteger(budgetSec) && budgetSec >= 1)) throw new AttemptsUsageError("the attempts budget in seconds must be a whole number, 1 or more");
  if (attempts === 1 && budgetUsd === undefined) {
    if (budgetSec !== undefined) throw new AttemptsUsageError("an attempts budget in seconds needs more than one attempt or a budget in USD");
    return {};
  }
  if (budgetUsd === undefined) throw new AttemptsUsageError("attempts needs a budget in USD");
  const limit = budgetSec === undefined ? runDeadlineMs : budgetSec * 1000;
  if (runDeadlineMs !== undefined && limit !== undefined && limit > runDeadlineMs) {
    throw new AttemptsUsageError("the attempts budget in seconds must not exceed the run deadline");
  }
  if (limit === undefined && attempts > 1) throw new AttemptsUsageError("attempts needs a budget in seconds when the run has no deadline");
  return { budgetUsd, ...(limit === undefined ? {} : { budgetMs: limit }) };
}

// ---- the attempt's own check ------------------------------------------------------------------------------------------------

const FILE_CHANGE_TOOL = /(write|edit|patch|create|delete|remove|move|rename|replace)/i;
const TEST_FILE = /(^|[\\/])(test_[^\\/\s]*|[^\\/\s]*[._-](test|spec)\.[A-Za-z0-9]+|[^\\/\s]*_test\.[A-Za-z0-9]+|tests?[\\/][^\\/\s]+)$/;
const TEST_PROGRAMS = new Set(["pytest", "py.test", "jest", "vitest", "mocha", "tap", "bats", "ctest", "tox"]);
const CHECK_PROGRAMS = new Set(["tsc", "eslint", "ruff", "mypy", "flake8", "cmp", "diff"]);
const INTERPRETERS = new Set(["python", "python3", "node", "bash", "sh", "ruby", "perl", "php", "deno", "bun"]);
/** Interpreter flags whose next word is code, not a file: the interpreter executes no file. */
const INLINE_CODE = new Set(["-c", "-e", "--eval", "-p", "--print"]);
const READ_ONLY_PROGRAMS = new Set(["ls", "cat", "head", "tail", "grep", "rg", "find", "wc", "pwd", "echo", "stat", "file", "which"]);
const READ_ONLY_GIT = new Set(["status", "diff", "log", "show"]);

interface TracedCall {
  readonly name: string;
  readonly command?: string;
}

function recorder(attempt: Attempt): TraceSink {
  return {
    record(event: TraceEvent): void {
      if (event.kind === "model.requested" && Object.hasOwn(event.data, "turn") && typeof event.data.turn === "number") attempt.step = event.data.turn;
      if (event.kind !== "tool.started") return;
      const name = typeof event.data.name === "string" ? event.data.name : "";
      const detail = traceEventDetail(event);
      const args = detail !== undefined && Object.hasOwn(detail, "arguments") ? detail.arguments : undefined;
      const command = args !== undefined && Object.hasOwn(args, "command") && typeof args.command === "string" ? args.command : undefined;
      attempt.calls.push({ name, ...(command === undefined ? {} : { command }) });
    }
  };
}

type SegmentKind = "test" | "check" | "read" | "other";

/** The segments of a command split at `&&`, `||`, `;` and `|`, each as its words without the leading `NAME=value` words. */
function segmentsOf(command: string): string[][] {
  return command.split(/&&|\|\||;|\|/u).map((segment) => {
    const words = segment.trim().split(/\s+/u).filter((word) => word !== "");
    let at = 0;
    while (at < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[at]!)) at += 1;
    return words.slice(at);
  });
}

/**
 * What one segment runs, by its program: a test runner, or an interpreter or `./file` executing a test file, is a test; a
 * type checker, linter or comparison, `make`, or an interpreter or `./file` executing another file, is a check; a program
 * that only reads is a read; anything else may change files.
 */
function segmentKind(words: readonly string[], isTestFile: (word: string) => boolean): SegmentKind {
  const [program, ...args] = words;
  if (program === undefined) return "read";
  if (program.startsWith("./")) return isTestFile(program) ? "test" : "check";
  const name = basename(program);
  if (TEST_PROGRAMS.has(name)) return "test";
  if (name === "go" || name === "cargo") return args[0] === "test" ? "test" : "other";
  if (name === "make") return args.includes("test") ? "test" : "check";
  if (name === "npm" || name === "pnpm" || name === "yarn") {
    const script = args[0] === "run" ? args[1] : args[0];
    return script?.startsWith("test") === true ? "test" : "other";
  }
  if (name === "bun" || name === "deno") {
    // A subcommand is not a file: `bun|deno [run] <file>` executes a file; `bun [run] test…` and `deno test` run tests.
    const words = args.filter((arg) => !arg.startsWith("-"));
    const target = words[0] === "run" ? words[1] : words[0];
    if (target === undefined) return "other";
    if (target.startsWith("test") && !/[./]/u.test(target)) return "test";
    if (!/[./]/u.test(target)) return "other";
    return isTestFile(target) ? "test" : "check";
  }
  if (INTERPRETERS.has(name)) {
    for (let at = 0; at < args.length; at += 1) {
      const arg = args[at]!;
      if (arg === "-m" && (name === "python" || name === "python3")) return args[at + 1] === "pytest" || args[at + 1] === "unittest" ? "test" : "other";
      if (INLINE_CODE.has(arg)) return "other";
      if (arg.startsWith("-")) continue;
      return isTestFile(arg) ? "test" : "check";
    }
    return "other";
  }
  if (CHECK_PROGRAMS.has(name)) return "check";
  if (READ_ONLY_PROGRAMS.has(name)) return "read";
  if (name === "git" && args[0] !== undefined && READ_ONLY_GIT.has(args[0])) return "read";
  return "other";
}

function kindsOf(command: string, isTestFile: (word: string) => boolean): SegmentKind[] {
  return segmentsOf(command).map((words) => segmentKind(words, isTestFile));
}

/**
 * The commands an attempt ran as checks: every command with a test segment, and those after its last change with a check
 * segment. A file-changing tool moves the last change, and so does a shell command with no test or check segment unless every
 * segment only reads and nothing is redirected with `>`. A word that only names a test file is not a test.
 */
function ownChecks(calls: readonly TracedCall[], isTestFile: (word: string) => boolean): string[] {
  let lastChange = -1;
  calls.forEach((call, index) => {
    if (call.command === undefined) {
      if (FILE_CHANGE_TOOL.test(call.name)) lastChange = index;
      return;
    }
    const kinds = kindsOf(call.command, isTestFile);
    if (kinds.includes("test") || kinds.includes("check")) return;
    if (kinds.every((kind) => kind === "read") && !call.command.includes(">")) return;
    lastChange = index;
  });
  const commands: string[] = [];
  calls.forEach((call, index) => {
    const command = call.command;
    if (command === undefined || commands.includes(command)) return;
    const kinds = kindsOf(command, isTestFile);
    if (kinds.includes("test") || (index > lastChange && kinds.includes("check"))) commands.push(command);
  });
  return commands;
}

/**
 * A re-run command runs only when it is plain: words, `&&`, `||`, `;` and `|`, with no quoting, escapes, expansion, globs,
 * redirection, subshell or `..` ("skip": not a check, never run, not counted), and every word that is a path resolves
 * (symlinks followed) inside the attempt's copy, with no `cd` and no grader location ("outside": refused, never run, a failed
 * check). The only paths allowed outside the copy are executables named directly under /bin or /usr/bin. The check is deliberately narrow: a script inside the copy is the attempt's own code and runs as the attempt wrote it.
 */
function commandStaysInside(command: string, copy: string, graderPaths: readonly string[] = GRADER_PATHS): "run" | "skip" | "outside" {
  if (command.trim() === "" || /[\\'"`$*?\[\]{}~<>()!#\n\r\t]|\.\./u.test(command) || /(?<!&)&(?!&)/u.test(command)) return "skip";
  const root = realpathOf(copy);
  for (const word of command.split(/\s+|&&|\|\||;|\|/u)) {
    if (word === "" || (word.startsWith("-") && !word.includes("/"))) continue;
    if (word === "cd" || word === "pushd" || word === "source" || word === "eval" || word === "exec") return "outside";
    const flagged = word.startsWith("-") ? word.replace(/^-+[^=/]*=?/u, "") : word;
    for (const piece of flagged.split(/[=:,]/u)) {
      if (piece === "" || !piece.includes("/") && !isAbsolute(piece) && !existsOrLink(resolve(copy, piece))) continue;
      const named = resolve(copy, piece);
      const target = realpathOf(named);
      if (graderPaths.some((grader) => within(named, grader) || within(target, grader))) return "outside";
      if (isAbsolute(piece) && /^\/(usr\/)?bin\/[A-Za-z0-9._+-]+$/u.test(piece)) continue;
      if (!within(target, root)) return "outside";
    }
  }
  return "run";
}

/** True when `path` is `dir` or lies under it (separator-aware; the root contains everything). */
function within(path: string, dir: string): boolean {
  return dir === sep || path === dir || path.startsWith(dir + sep);
}

/** The real path of `path`, or of its nearest existing ancestor with the rest appended, so a link in the way is followed. */
function realpathOf(path: string): string {
  let rest = "";
  for (let at = resolve(path); ; at = dirname(at)) {
    try { return join(realpathSync(at), rest); } catch { /* not there yet */ }
    if (dirname(at) === at) return resolve(path);
    rest = join(basename(at), rest);
  }
}

/** A failed launch counts as a failed check. A stopped check settles after its child closes. */
function runCheck(command: string, copy: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((done) => {
    if (signal?.aborted) { done(false); return; }
    let child: ReturnType<typeof spawn>;
    try { child = spawn("bash", ["-c", command], { cwd: copy, stdio: "ignore", detached: true }); }
    catch { done(false); return; }
    let settled = false, stopped = false;
    const finish = (ok: boolean): void => { if (!settled) { settled = true; clearTimeout(timer); signal?.removeEventListener("abort", stop); done(ok); } };
    const stop = (): void => {
      if (stopped || settled) return;
      stopped = true;
      if (child.pid === undefined) { finish(false); return; }
      try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* gone */ } }
    };
    const timer = setTimeout(stop, Math.max(1, timeoutMs));
    child.on("error", stop);
    child.on("close", (code) => finish(!stopped && code === 0));
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
  });
}

// ---- trees -----------------------------------------------------------------------------------------------------------------

function copyTree(from: string, to: string, links?: ReadonlyMap<string, string>): void {
  cpSync(from, to, {
    recursive: true, verbatimSymlinks: true, force: true, dereference: false, preserveTimestamps: true,
    filter(source, target) {
      const text = links?.get(source);
      if (text !== undefined) {
        // Materialize the planned link while the copy is populating its parent, before restoring the parent's mode.
        symlinkSync(text, target);
        return false;
      }
      // Sockets, FIFOs and devices are not copied.
      return isPlainEntry(lstatSync(source));
    }
  });
}

const inheritedLinkRefusal = "attempt copies require verifiable in-workdir symbolic links";

/** The original text of the links rewritten by `relinkPristine`, by absolute path, so the real workdir's links compare equal to them. */
const pristineLinks = new Map<string, string>();

const directoryFlags = constants.O_DIRECTORY | constants.O_NOFOLLOW;
const readDirectoryFlags = constants.O_RDONLY | directoryFlags;
const linuxPathFlag = 0o10000000; // O_PATH: even a mode-000 directory can be pinned for cleanup.
const traverseDirectoryFlags = process.platform === "linux" ? linuxPathFlag | directoryFlags : readDirectoryFlags;
const dirRef = (fd: number): string => `${process.platform === "linux" ? "/proc/self/fd" : "/dev/fd"}/${fd}`;
const sameDirectory = (a: BigIntStats, b: BigIntStats): boolean => b.isDirectory() && a.dev === b.dev && a.ino === b.ino;

/** Opens a child through a directory descriptor, distinguishing an unavailable descriptor path from a changed child. */
function openPinnedChild(fd: number, name: string, flags: number): number {
  const ref = dirRef(fd);
  const unavailable = (error: unknown): boolean => {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOTDIR" || code === "ENOENT" || code === "EACCES";
  };
  try { return openSync(join(ref, name), flags); } catch (error) {
    if (unavailable(error)) {
      // Keep the final `.` component so the kernel tests traversal, not just the descriptor name itself.
      try { closeSync(openSync(`${ref}${sep}.`, traverseDirectoryFlags)); } catch (probeError) {
        if (unavailable(probeError)) throw new AttemptsUsageError("attempt copies cannot rewrite inherited links on this platform");
      }
    }
    throw error;
  }
}

/**
 * Opens each directory component without following links and checks its identity against the named path.
 * Use `assertReachable` before mutating through the descriptor: pinning an inode does not pin its name.
 * Reachability checks and writes are separate syscalls. A same-user process able to rename directories can still race
 * them. Scratch requires a trusted parent and is not a filesystem sandbox.
 */
function withPinnedDirectory<T>(path: string, use: (fd: number, ref: string, assertReachable: () => void) => T, flags = readDirectoryFlags): T {
  const names = path.split(sep).filter(Boolean);
  let fd = openSync(sep, names.length === 0 ? flags : traverseDirectoryFlags);
  try {
    let named: string = sep;
    const components: Array<{ path: string; stat: BigIntStats }> = [];
    for (const [index, name] of names.entries()) {
      named = join(named, name);
      const expected = lstatSync(named, { bigint: true });
      if (!expected.isDirectory()) throw new AttemptsUsageError("attempt directory is not a directory");
      const next = openPinnedChild(fd, name, index === names.length - 1 ? flags : traverseDirectoryFlags);
      closeSync(fd);
      fd = next;
      const stat = fstatSync(fd, { bigint: true });
      if (!sameDirectory(expected, stat)) throw new AttemptsUsageError("attempt directory changed");
      components.push({ path: named, stat });
    }
    return use(fd, dirRef(fd), () => {
      for (const { path, stat } of components) {
        const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
        if (current === undefined || !sameDirectory(stat, current)) throw new AttemptsUsageError("attempt directory changed");
      }
    });
  } finally {
    closeSync(fd);
  }
}

/** Stages link replacements in scratch and swaps them into verified snapshot directories. */
function relinkPristine(scratch: string, pristine: string, links: NonNullable<ReturnType<typeof planAttemptLinks>>): void {
  for (const [path, link] of links) {
    if (link.text === link.original) continue;
    const at = join(pristine, path);
    withPinnedDirectory(scratch, (_scratchFd, stage, assertScratch) => {
      withPinnedDirectory(dirname(at), (fd, parent, assertParent) => {
        const entry = join(parent, basename(at));
        const staged = join(stage, `relink-${randomUUID()}`);
        assertParent();
        let original: string;
        try { original = readlinkSync(entry); } catch { throw new AttemptsUsageError(inheritedLinkRefusal); }
        if (original !== link.original) throw new AttemptsUsageError(inheritedLinkRefusal);
        assertScratch();
        symlinkSync(link.text, staged);
        // A read-only directory (a module cache) needs owner write and search access during the swap.
        const mode = fstatSync(fd).mode & 0o7777;
        const openForSwap = (mode & 0o300) !== 0o300;
        assertParent();
        if (openForSwap) fchmodSync(fd, mode | 0o300);
        try {
          assertScratch();
          assertParent();
          renameSync(staged, entry);
        } finally {
          assertParent();
          if (openForSwap) {
            fchmodSync(fd, mode);
            assertParent();
          }
        }
      });
    });
    pristineLinks.set(at, link.original);
  }
}

/** The modes the pristine snapshots had before they were made read-only, by absolute path. */
const pristineModes = new Map<string, number>();
const pristineDirectories = new Map<string, BigIntStats>();
const modeOf = (path: string, stat: Stats): number => pristineModes.get(path) ?? stat.mode;

/** Clears the write bits of every file and directory under `root`, keeping the old modes for comparisons and cleanup. */
function lockTree(root: string): void {
  const stat = lstatSync(root, { bigint: true });
  if (stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    for (const name of readdirSync(root)) lockTree(join(root, name));
    pristineDirectories.set(root, stat);
  }
  const mode = Number(stat.mode);
  pristineModes.set(root, mode);
  chmodSync(root, mode & 0o7555);
}

/** Restores write access through a directory descriptor whose device and inode match the snapshot record. */
function unlockTree(root: string): void {
  const usePathHandle = process.platform === "linux";
  for (const [path, mode] of pristineModes) {
    if (!within(path, root)) continue;
    const expected = pristineDirectories.get(path);
    if (expected !== undefined) try {
      const fd = openSync(path, traverseDirectoryFlags);
      try {
        const ref = dirRef(fd);
        const assertReachable = () => {
          // Scratch paths are canonical. Reject a matching inode reached through a redirected ancestor.
          if (!sameDirectory(expected, lstatSync(path, { bigint: true })) || (usePathHandle && readlinkSync(ref) !== path)) {
            throw new AttemptsUsageError("attempt directory changed");
          }
        };
        if (sameDirectory(expected, fstatSync(fd, { bigint: true }))) {
          assertReachable();
          const writable = (mode & 0o7777) | 0o700;
          if (usePathHandle) chmodSync(ref, writable); // An O_PATH handle cannot take fchmod.
          else fchmodSync(fd, writable);
          assertReachable();
        }
      } finally { closeSync(fd); }
    } catch { /* absent, replaced or unreadable */ }
    pristineDirectories.delete(path);
    pristineModes.delete(path);
  }
  for (const path of pristineLinks.keys()) if (within(path, root)) pristineLinks.delete(path);
}

const MAX_DIGEST_DEPTH = 128;
const MAX_DIGEST_ENTRIES = 128 * 1024;
const MAX_DIGEST_FILE_BYTES = 256 * 1024 * 1024;
const MAX_DIGEST_BYTES = 1024 * 1024 * 1024;
const MAX_DIGEST_MS = 2_000;
const digestLimitMessages = {
  depth: "tree exceeds 128 levels below the root",
  entries: "tree exceeds 131,072 entries",
  file: "file exceeds 256 MiB",
  bytes: "tree exceeds 1 GiB of file contents",
  time: "scan time limit reached",
  deadline: "scan time limit reached",
} as const;
type DigestLimit = keyof typeof digestLimitMessages;
class DigestLimitError extends Error {
  constructor(readonly limit: DigestLimit) { super(digestLimitMessages[limit]); }
}
const digestLimit = (limit: DigestLimit): never => { throw new DigestLimitError(limit); };
type DigestResult = { readonly entries: Map<string, string>; readonly failure?: undefined }
  | { readonly entries?: undefined; readonly failure: DigestLimit | "read" };
interface DigestBudget { bytesLeft: number; checkTime(): void }
const MAX_APPLY_CAPTURE_BYTES = 256 * 1024 * 1024;
interface CapturedFile { data: Buffer; atime: Date; mtime: Date }
interface FileCapture { base: Baseline; files: Map<string, CapturedFile>; bytesLeft: number }
const stableEntry = (a: Stats, b: Stats): boolean => a.dev === b.dev && a.ino === b.ino && a.mode === b.mode
  && a.size === b.size && a.nlink === b.nlink && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
const unstableEntry = (): never => { throw new Error("Could not capture a stable apply source"); };

/**
 * Includes the root, entry types, live file and directory modes, file SHA-256s and link targets. A read error or scan limit
 * gives no digest, rather than a partial one. Time is checked between synchronous filesystem calls.
 */
function treeDigest(root: string, deadlineAt = Infinity, capture?: FileCapture): DigestResult {
  const ends = performance.now() + MAX_DIGEST_MS;
  const budget: DigestBudget = { bytesLeft: MAX_DIGEST_BYTES, checkTime() {
    if (Date.now() >= deadlineAt) digestLimit("deadline");
    if (performance.now() >= ends) digestLimit("time");
  } };
  const out = new Map<string, string>();
  const walk = (dir: string, depth: number): void => {
    budget.checkTime();
    const entries = opendirSync(join(root, dir));
    try {
      for (;;) {
        budget.checkTime();
        const entry = entries.readSync();
        if (entry === null) break;
        if (out.size >= MAX_DIGEST_ENTRIES) digestLimit("entries");
        if (depth >= MAX_DIGEST_DEPTH) digestLimit("depth");
        const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
        const full = join(root, path);
        const stat = lstatSync(full);
        if (capture && out.has(path)) unstableEntry();
        if (stat.isSymbolicLink()) out.set(path, `link:${readlinkSync(full)}`);
        else if (stat.isDirectory()) { out.set(path, `dir:${(stat.mode & 0o7777).toString(8)}`); walk(path, depth + 1); }
        else if (stat.isFile()) {
          const hash = capture === undefined ? contentHash(full, budget) : captureFile(full, path, stat, budget, capture);
          out.set(path, `file:${(stat.mode & 0o7777).toString(8)}:${hash}`);
        } else out.set(path, "special");
        if (capture && !stableEntry(stat, lstatSync(full))) unstableEntry();
      }
    } finally { entries.closeSync(); }
  };
  try {
    budget.checkTime();
    const stat = lstatSync(root);
    if (!stat.isDirectory()) return { failure: "read" };
    out.set("", `dir:${(stat.mode & 0o7777).toString(8)}`);
    walk("", 0);
    if (capture && !stableEntry(stat, lstatSync(root))) unstableEntry();
    budget.checkTime();
    return { entries: out };
  } catch (error) {
    return { failure: error instanceof DigestLimitError ? error.limit : "read" };
  }
}

const hashChunk = Buffer.allocUnsafe(1 << 20);

/** SHA-256 of a regular file, read in chunks; a link or special entry swapped in at `path` is refused. */
function contentHash(path: string, budget?: DigestBudget, expected?: Stats, bytes?: Buffer): string {
  budget?.checkTime();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (expected !== undefined && !stableEntry(expected, stat))) unstableEntry();
    let fileLeft = MAX_DIGEST_FILE_BYTES;
    if (budget !== undefined) {
      if (stat.size > fileLeft) digestLimit("file");
      if (stat.size > budget.bytesLeft) digestLimit("bytes");
    }
    const hash = createHash("sha256");
    let length = 0;
    for (;;) {
      budget?.checkTime();
      const room = budget === undefined ? Infinity : Math.min(fileLeft, budget.bytesLeft);
      // Read at most one byte past the remaining allowance to distinguish EOF from a file that grew.
      const read = readSync(fd, hashChunk, 0, Math.min(hashChunk.length, room + 1), null);
      if (read === 0) break;
      if (read > room) digestLimit(read > fileLeft ? "file" : "bytes");
      if (budget !== undefined) { fileLeft -= read; budget.bytesLeft -= read; }
      if (bytes !== undefined) {
        if (length + read > bytes.length) unstableEntry();
        hashChunk.copy(bytes, length, 0, read);
      }
      length += read;
      hash.update(hashChunk.subarray(0, read));
    }
    if (expected !== undefined && (length !== expected.size || !stableEntry(expected, fstatSync(fd)))) unstableEntry();
    budget?.checkTime();
    return hash.digest("hex");
  } finally {
    closeSync(fd);
  }
}

/** Hash exactly the bytes retained for apply. An oversized unedited file does not consume the payload allowance. */
function captureFile(full: string, path: string, stat: Stats, budget: DigestBudget, capture: FileCapture): string {
  budget.checkTime();
  accessSync(full, constants.R_OK);
  const bytes = stat.size <= Math.min(capture.bytesLeft, budget.bytesLeft, MAX_DIGEST_FILE_BYTES)
    ? Buffer.allocUnsafe(stat.size) : undefined;
  const hash = contentHash(full, budget, stat, bytes);
  if (!matchesBaseFile(capture.base, path, stat.mode, hash)) {
    if (bytes === undefined) throw new Error("Apply capture exceeds its payload limit");
    capture.files.set(path, { data: bytes, atime: stat.atime, mtime: stat.mtime });
    capture.bytesLeft -= bytes.length;
  }
  return hash;
}

/** How many paths have another entry in `b` than in `a`, counting both sides. */
function differingDigests(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): number {
  let count = 0;
  for (const path of new Set([...a.keys(), ...b.keys()])) if (a.get(path) !== b.get(path)) count += 1;
  return count;
}

/** Opens inaccessible scratch directories for removal without chmod on a replaceable pathname. */
function openTree(root: string): void {
  const usePathHandle = process.platform === "linux";
  try {
    withPinnedDirectory(root, (fd, ref, assertReachable) => {
      const mode = fstatSync(fd).mode & 0o7777;
      if ((mode & 0o700) !== 0o700) {
        assertReachable();
        if (usePathHandle) chmodSync(ref, mode | 0o700); // An O_PATH handle cannot take fchmod.
        else fchmodSync(fd, mode | 0o700);
      }
      assertReachable();
      for (const entry of readdirSync(ref, { withFileTypes: true })) if (entry.isDirectory()) openTree(join(root, entry.name));
    }, traverseDirectoryFlags);
  } catch { /* absent, replaced or inaccessible */ }
}

function isPlainEntry(stat: Stats): boolean {
  return stat.isFile() || stat.isDirectory() || stat.isSymbolicLink();
}

function filesOf(root: string, dir = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...filesOf(root, path));
    else if (entry.isFile() || entry.isSymbolicLink()) out.push(path);
  }
  return out;
}

function sameFile(a: string, b: string): boolean {
  const left = lstatSync(a), right = lstatSync(b);
  if (left.isSymbolicLink() || right.isSymbolicLink()) return left.isSymbolicLink() && right.isSymbolicLink() && readlinkSync(a) === readlinkSync(b);
  if (!left.isFile() || !right.isFile() || left.size !== right.size || (modeOf(a, left) & 0o7777) !== (modeOf(b, right) & 0o7777)) return false;
  return readFileSync(a).equals(readFileSync(b));
}

/**
 * A change at `target`. A directory step holds the changes inside it. `opens` sets the mode of an existing directory before
 * its inner changes; `createMode` is the final mode if the step recreates a directory. A skipped new tree can represent
 * multiple unsupported entries.
 */
type ApplyStep = { target: string; before: string | undefined } & (
  | { kind: "remove" }
  | { kind: "skip"; count?: number }
  | { kind: "dir"; mode: number | undefined; createMode?: number; opens: boolean; inner: ApplyStep[] }
  | { kind: "tree"; source: string; mode: number; links: ReadonlyMap<string, string> }
  | { kind: "captured-tree"; capture: CapturedTree; path: string; links: ReadonlyMap<string, string> }
  | { kind: "captured-file"; file: CapturedFile; mode: number }
  | { kind: "link"; text: string }
  | { kind: "file"; source: string; mode: number });

/** The pristine snapshot as the run recorded it before any attempt started: its digest entries, and the names in each directory. */
interface Baseline { root: string; entries: ReadonlyMap<string, string>; children: ReadonlyMap<string, readonly string[]> }
interface CapturedTree extends Baseline { files: ReadonlyMap<string, CapturedFile> }
const digestMode = (entry: string): number => Number.parseInt(entry.split(":", 3)[1]!, 8);
const digestHash = (entry: string): string => entry.slice(entry.lastIndexOf(":") + 1);

function baselineOf(root: string, entries: ReadonlyMap<string, string>): Baseline {
  const children = new Map<string, string[]>();
  for (const path of entries.keys()) {
    if (path === "") continue;
    const at = path.lastIndexOf("/");
    const parent = at < 0 ? "" : path.slice(0, at);
    const names = children.get(parent) ?? [];
    names.push(path.slice(at + 1));
    children.set(parent, names);
  }
  return { root, entries, children };
}

/** The mode a baseline file or directory had before the snapshot was made read-only. */
const baseMode = (base: Baseline, path: string): number => pristineModes.get(join(base.root, path)) ?? -1;

/** Whether the file at `file` (with `stat`) has the content and mode the baseline recorded at `path`. */
function sameAsBase(base: Baseline, path: string, file: string, stat: Stats): boolean {
  return stat.isFile() && sameBaseFileMode(base, path, stat.mode) && digestHash(base.entries.get(path)!) === contentHash(file);
}

function sameBaseFileMode(base: Baseline, path: string, mode: number): boolean {
  return base.entries.get(path)?.startsWith("file:") === true && (mode & 0o7777) === (baseMode(base, path) & 0o7777);
}

function matchesBaseFile(base: Baseline, path: string, mode: number, hash: string): boolean {
  return sameBaseFileMode(base, path, mode) && digestHash(base.entries.get(path)!) === hash;
}

/** Translate absolute link text naming a location in the selected copy, without following any link hops. */
/** Replaces only the copy-root prefix, keeping `..` components and a trailing separator exactly as written. */
function rebaseAppliedLink(text: string, copyRoot: string, workdir: string): string {
  const prefixed = text === copyRoot || text.startsWith(copyRoot.endsWith(sep) ? copyRoot : `${copyRoot}${sep}`);
  return isAbsolute(text) && prefixed && within(resolve(text), copyRoot) ? `${workdir}${text.slice(copyRoot.length)}` : text;
}

/** Whether a real directory holds an entry absent from the baseline, which clearing the directory would delete. */
function unrecordedBelow(dir: string, base: Baseline, path: string): boolean {
  try {
    if (!lstatSync(dir).isDirectory()) return false;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const inner = path === "" ? entry.name : `${path}/${entry.name}`;
      if (!base.entries.has(inner)) return true;
      if (entry.isDirectory() && unrecordedBelow(join(dir, entry.name), base, inner)) return true;
    }
    return false;
  } catch { return true; }
}

type RebaseLink = (text: string) => string;
type PlanTreeLink = (source: string, text: string) => void;

/**
 * Write-free preflight for `applyChanges`: plans the additions, changes (content, link target, mode) and deletions against
 * the recorded baseline, not the live snapshot. A source read or search failure during preflight rejects the copy before
 * writing to the real workdir; a real target the runner cannot access is planned as a `skip` step. An unverified apply can reopen sources. Apply does not roll back after a failure. Only an absent entry reads
 * as absent. A socket, FIFO or device in the copy, and a change a read-only real directory cannot take, are planned as `skip`
 * steps. A non-root runner must own an existing directory, including the workdir root, to change its mode. The removal of
 * another user's entry from a sticky directory the runner does not own is also blocked for a non-root runner. A baseline
 * directory the real tree holds as another kind of entry is skipped with its subtree. A mode change is applied after the
 * changes inside a directory unless it grants owner write and search access to an existing directory that needs them.
 * A recreated directory receives the selected copy's mode after its inner changes.
 */
function planChanges(kept: string, base: Baseline, real: string, rebaseLink: RebaseLink, mode: number,
  capture?: CapturedTree, deadline = Infinity): ApplyStep[] {
  if (mode === (baseMode(base, "") & 0o7777)) return planEntries(kept, base, "", real, rebaseLink, false, capture, deadline);
  const before = base.entries.get("");
  const there = lstatSync(real, { throwIfNoEntry: false });
  if (!there?.isDirectory() || !canSetDirectoryMode(there)) return [{ kind: "skip", target: real, before }];
  const opens = opensDirectory(real, mode);
  const inner = planEntries(kept, base, "", real, rebaseLink, opens, capture, deadline);
  return [{ kind: "dir", target: real, before, mode, opens, inner }];
}

function planEntries(kept: string, base: Baseline, rel: string, real: string, rebaseLink: RebaseLink, opened: boolean,
  capture: CapturedTree | undefined, deadline: number): ApplyStep[] {
  const steps: ApplyStep[] = [];
  const sourceNames = capture === undefined ? readdirSync(kept) : capture.children.get(rel) ?? [];
  const names = new Set([...sourceNames, ...(base.children.get(rel) ?? [])]);
  const open = opened || writableDir(real);
  let planning = "";
  const plan = (step: ApplyStep): void => {
    // Clearing a baseline directory must not delete entries the real tree gained after the snapshot.
    const keeps = step.before?.startsWith("dir:") === true && unrecordedBelow(step.target, base, planning);
    steps.push(!keeps && canFree(step, open) ? step : { kind: "skip", target: step.target, before: step.before });
  };
  for (const name of names) {
    const path = rel === "" ? name : `${rel}/${name}`;
    planning = path;
    const source = join(kept, name), target = join(real, name);
    if (Date.now() >= deadline) digestLimit("deadline");
    const captured = capture?.entries.get(path);
    const current = capture === undefined ? lstatSync(source, { throwIfNoEntry: false }) : undefined;
    const before = base.entries.get(path);
    if (captured === undefined && current === undefined) { plan({ kind: "remove", target, before }); continue; }
    if (captured === "special" || (current !== undefined && !isPlainEntry(current))) { steps.push({ kind: "skip", target, before }); continue; }
    if (captured?.startsWith("dir:") || current?.isDirectory()) {
      const currentMode = captured === undefined ? current!.mode & 0o7777 : digestMode(captured);
      if (before?.startsWith("dir:") === true) {
        const mode = currentMode !== (baseMode(base, path) & 0o7777) ? currentMode : undefined;
        let there: Stats | undefined;
        try { there = lstatSync(target, { throwIfNoEntry: false }); } catch { steps.push({ kind: "skip", target, before }); continue; }
        // A directory absent from the real tree is made by the step, so its parent must take that; another entry there is the caller's.
        if (there === undefined ? !open : !there.isDirectory()) { steps.push({ kind: "skip", target, before }); continue; }
        if (there !== undefined && mode !== undefined && !canSetDirectoryMode(there)) {
          steps.push({ kind: "skip", target, before });
          continue;
        }
        const opens = there !== undefined && mode !== undefined && opensDirectory(target, mode);
        const inner = planEntries(source, base, path, target, rebaseLink, opens, capture, deadline);
        if (mode !== undefined || inner.length > 0) steps.push({ kind: "dir", target, before, mode, createMode: currentMode, opens, inner });
      } else {
        const links = new Map<string, string>();
        const planTreeLink: PlanTreeLink = (source, text) => {
          const rebased = rebaseLink(text);
          if (rebased !== text) links.set(source, rebased);
        };
        const specials = capture === undefined ? checkReadable(source, planTreeLink) : capturedSpecials(capture, path, planTreeLink);
        if (specials > 0) steps.push({ kind: "skip", target, before, count: specials });
        else if (capture !== undefined) plan({ kind: "captured-tree", target, before, capture, path, links });
        else plan({ kind: "tree", target, before, source, mode: currentMode, links });
      }
      continue;
    }
    if (capture !== undefined) {
      if (captured?.startsWith("link:")) {
        if (captured !== before) plan({ kind: "link", target, before, text: rebaseLink(captured.slice("link:".length)) });
      } else {
        const file = capture.files.get(path);
        if (file !== undefined) plan({ kind: "captured-file", target, before, file, mode: digestMode(captured!) });
      }
    } else if (current!.isSymbolicLink()) {
      const text = readlinkSync(source);
      if (before !== `link:${text}`) plan({ kind: "link", target, before, text: rebaseLink(text) });
    } else if (!sameAsBase(base, path, source, current!)) {
      accessSync(source, constants.R_OK);
      plan({ kind: "file", target, before, source, mode: current!.mode & 0o7777 });
    }
  }
  return steps;
}

/** A non-root runner on a platform with user IDs can change the mode only on a directory it owns. */
function canSetDirectoryMode(stat: Stats): boolean {
  const uid = process.geteuid?.() ?? process.getuid?.();
  return uid === undefined || uid === 0 || stat.uid === uid;
}

/** Whether this mode grants owner write and search to an existing directory that needs them. */
function opensDirectory(target: string, mode: number): boolean {
  return (mode & 0o300) === 0o300 && !writableDir(target);
}

/** Whether entries can be made and removed in the real directory `dir`; an absent one is made by the apply step. */
function writableDir(dir: string): boolean {
  try { accessSync(dir, constants.W_OK | constants.X_OK); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
}

/** Whether the real entry can be cleared without touching a special entry or an entry absent from the baseline. */
function canFree({ target, before, kind }: ApplyStep, open: boolean): boolean {
  let stat: Stats | undefined;
  try { stat = lstatSync(target, { throwIfNoEntry: false }); } catch { return false; }
  if (stat === undefined) return kind === "remove" || open;
  try { if (stickyKeeps(lstatSync(dirname(target)), stat)) return false; } catch { return false; }
  return open && before !== undefined && isPlainEntry(stat) && (!stat.isDirectory() || canEmpty(target));
}

/** A sticky directory lets a non-root runner remove only entries in a directory it owns, or entries it owns. */
function stickyKeeps(dir: Stats, entry: Stats): boolean {
  const euid = process.geteuid?.();
  return euid !== undefined && euid !== 0 && (dir.mode & 0o1000) !== 0 && dir.uid !== euid && entry.uid !== euid;
}

function canEmpty(dir: string): boolean {
  try {
    const entries = readdirSync(dir, { withFileTypes: true });
    if (entries.length === 0) return true; // Removing an empty directory only needs write and search access to its parent.
    accessSync(dir, constants.W_OK | constants.X_OK);
    const self = lstatSync(dir);
    return entries.every((entry) => !stickyKeeps(self, lstatSync(join(dir, entry.name)))
      && (entry.isFile() || entry.isSymbolicLink() || (entry.isDirectory() && canEmpty(join(dir, entry.name)))));
  } catch {
    return false;
  }
}

/**
 * Throws when a directory or file under `root` that `copyTree` copies cannot be read, or a directory cannot be searched.
 * Visits symbolic links and returns how many sockets, FIFOs and devices under `root` the copy leaves out.
 */
function checkReadable(root: string, planLink: PlanTreeLink): number {
  accessSync(root, constants.R_OK | constants.X_OK);
  let specials = 0;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) specials += checkReadable(path, planLink);
    else if (entry.isFile()) accessSync(path, constants.R_OK);
    else if (entry.isSymbolicLink()) planLink(path, readlinkSync(path));
    else specials += 1;
  }
  return specials;
}

function capturedSpecials(capture: CapturedTree, path: string, planLink: PlanTreeLink): number {
  let count = 0;
  for (const name of capture.children.get(path) ?? []) {
    const child = `${path}/${name}`, entry = capture.entries.get(child)!;
    if (entry === "special") count += 1;
    else if (entry.startsWith("dir:")) count += capturedSpecials(capture, child, planLink);
    else if (entry.startsWith("link:")) planLink(join(capture.root, child), entry.slice("link:".length));
  }
  return count;
}

function countPreflightSkips(steps: readonly ApplyStep[]): number {
  let count = 0;
  for (const step of steps) {
    if (step.kind === "skip") count += step.count ?? 1;
    else if (step.kind === "dir") count += countPreflightSkips(step.inner);
  }
  return count;
}

interface ApplyProgress { writes: number; skipped: number }

function writeCapturedFile(target: string, file: CapturedFile, mode: number, progress: ApplyProgress): void {
  const fd = openSync(target, "wx", mode & 0o777);
  progress.writes += 1;
  try { writeFileSync(fd, file.data); } finally { closeSync(fd); }
  utimesSync(target, file.atime, file.mtime);
  chmodSync(target, mode);
}

/** Writes only buffered source bytes and metadata for a new authenticated tree. */
function writeCapturedTree(capture: CapturedTree, path: string, target: string, links: ReadonlyMap<string, string>, progress: ApplyProgress): void {
  mkdirSync(target, { mode: 0o700 });
  progress.writes += 1;
  for (const name of capture.children.get(path) ?? []) {
    const inner = `${path}/${name}`, dest = join(target, name), entry = capture.entries.get(inner)!;
    if (entry === "special") throw new Error("Cannot write a special entry");
    if (entry.startsWith("dir:")) writeCapturedTree(capture, inner, dest, links, progress);
    else if (entry.startsWith("link:")) {
      symlinkSync(links.get(join(capture.root, inner)) ?? entry.slice("link:".length), dest);
      progress.writes += 1;
    } else writeCapturedFile(dest, capture.files.get(inner)!, digestMode(entry), progress);
  }
  chmodSync(target, digestMode(capture.entries.get(path)!));
}

/** Node filesystem errors include system errno codes and copy-specific errors. */
function isApplyIoError(error: unknown): error is NodeJS.ErrnoException {
  const failure = error as NodeJS.ErrnoException | null | undefined;
  const code = failure?.code;
  return typeof code === "string" && (typeof failure?.syscall === "string" || /^E[A-Z0-9]+$/u.test(code) || code.startsWith("ERR_FS_CP_"));
}

/**
 * Applies the plan without rollback. Record writes as they land, even if a later operation in the same step fails.
 * Count filesystem errors and other write-time blockers as skipped steps, separately from successful writes.
 */
function applyChanges(steps: readonly ApplyStep[], progress: ApplyProgress): void {
  for (const step of steps) {
    const { target, before } = step;
    if (step.kind === "skip") throw new Error("Cannot apply a refused step");
    try {
      if (step.kind === "remove") { clearTarget(target, before, progress); continue; }
      if (step.kind === "dir") {
        let finalMode = step.opens ? undefined : step.mode;
        if (!lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) {
          if (step.createMode === undefined) { progress.skipped += 1; continue; }
          if (!clearTarget(target, before, progress)) continue;
          mkdirSync(target, { mode: 0o700 });
          progress.writes += 1;
          // A umask can clear owner bits from the requested mode; the inner steps need owner access.
          if ((lstatSync(target).mode & 0o700) !== 0o700) { chmodSync(target, 0o700); progress.writes += 1; }
          finalMode = step.createMode;
        } else if (step.opens && step.mode !== undefined) { chmodSync(target, step.mode); progress.writes += 1; }
        applyChanges(step.inner, progress);
        if (finalMode !== undefined) { chmodSync(target, finalMode); progress.writes += 1; }
        continue;
      }
      if (!clearTarget(target, before, progress)) continue;
      if (step.kind === "link") { symlinkSync(step.text, target); progress.writes += 1; }
      else if (step.kind === "file") {
        try {
          cpSync(step.source, target, { verbatimSymlinks: true, force: false, errorOnExist: true, mode: constants.COPYFILE_EXCL });
        } catch (error) {
          // cpSync sets the destination mode after copying its bytes.
          if (isApplyIoError(error) && error.syscall === "chmod" && error.path === target) progress.writes += 1;
          throw error;
        }
        progress.writes += 1;
        chmodSync(target, step.mode);
      } else if (step.kind === "captured-file") writeCapturedFile(target, step.file, step.mode, progress);
      else if (step.kind === "captured-tree") writeCapturedTree(step.capture, step.path, target, step.links, progress);
      else {
        mkdirSync(target);
        progress.writes += 1;
        copyTree(step.source, target, step.links);
        chmodSync(target, step.mode);
      }
    } catch (error) {
      if (!isApplyIoError(error)) throw error;
      progress.skipped += 1;
    }
  }
}

/**
 * Frees `target` for the apply step. A special entry or an entry absent from the baseline is skipped without modification.
 * If a directory cannot be removed after clearing its children, count the skip and any writes to those children.
 */
function clearTarget(target: string, before: string | undefined, progress: ApplyProgress): boolean {
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (stat === undefined) return true;
  if (before === undefined || !isPlainEntry(stat)) { progress.skipped += 1; return false; }
  removeEntry(target, progress);
  if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) { progress.skipped += 1; return false; }
  return true;
}

/** Removes ordinary entries only and records each successful removal. */
function removeEntry(path: string, progress: ApplyProgress): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined || !isPlainEntry(stat)) return;
  try {
    if (stat.isDirectory()) {
      for (const name of readdirSync(path)) removeEntry(join(path, name), progress);
      rmdirSync(path);
    } else rmSync(path);
    progress.writes += 1;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * Counts workdir entries that differ from the recorded baseline, ignoring special entries and directory modes.
 * A rewrite of the live snapshot does not count as a workdir change.
 */
function touchedEntries(real: string, base: Baseline): number {
  const left = entriesOf(real);
  const right = [...base.entries].filter(([path, entry]) => path !== "" && entry !== "special").map(([path]) => path);
  let count = 0;
  for (const path of new Set([...left.keys(), ...right])) {
    const here = left.get(path), there = base.entries.get(path);
    if (here === undefined || there === undefined) count += 1;
    else if (here === "dir") { if (!there.startsWith("dir:")) count += 1; }
    else if (here === "file") { if (!sameAsBase(base, path, join(real, path), lstatSync(join(real, path)))) count += 1; }
    else if (here !== `link:${pristineLinks.get(join(base.root, path)) ?? there.slice("link:".length)}` || !there.startsWith("link:")) count += 1;
  }
  return count;
}

function entriesOf(root: string, dir = "", out = new Map<string, string>()): Map<string, string> {
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) { out.set(path, "dir"); entriesOf(root, path, out); }
    else if (entry.isSymbolicLink()) out.set(path, `link:${pristineLinks.get(join(root, path)) ?? readlinkSync(join(root, path))}`);
    else if (entry.isFile()) out.set(path, "file");
  }
  return out;
}

function existsOrLink(path: string): boolean {
  try { lstatSync(path); return true; } catch { return false; }
}

function sameTree(a: string, b: string): boolean {
  const left = filesOf(a), right = filesOf(b);
  return left.length === right.length && left.every((file, index) => file === right[index] && sameFile(join(a, file), join(b, file)));
}

// ---- the budget meter ------------------------------------------------------------------------------------------------------

function aborted(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new Error(typeof reason === "string" ? reason : "aborted");
}

function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // A refusal can abort the signal before the call returns: its rejection is expected and handled here.
    work.catch(() => undefined);
    return Promise.reject(aborted(signal));
  }
  return new Promise<T>((resolveWork, rejectWork) => {
    const onAbort = (): void => rejectWork(aborted(signal));
    signal.addEventListener("abort", onAbort, { once: true });
    work.then((value) => { signal.removeEventListener("abort", onAbort); resolveWork(value); },
      (error: unknown) => { signal.removeEventListener("abort", onAbort); rejectWork(error); });
  });
}

interface Meter {
  exceeded: boolean;
}

/** Attributes even a late physical settlement to the call chain that started it. */
const reviewUsage = new AsyncLocalStorage<{ ledger: OmegaSpendBudgetLedger; turns: number; tokens: number }>();

// ---- the run ---------------------------------------------------------------------------------------------------------------

type ApprovalMatch = "match" | "changed" | "deadline";
type CopyApproval = { kind: "own-check" | "review"; entries: ReadonlyMap<string, string> };

interface Attempt {
  reviewMetrics?: ReviewMetrics;
  criticDisabled?: SwarmScanLimit;
  step: number;
  status: SwarmStatus;
  ownCheckEvaluated: boolean;
  /** Revalidates the state approved by a passing own check or a promotion. */
  approvalMatches?: (deadlineAt: number) => ApprovalMatch;
  approval?: CopyApproval;
  readonly index: number;
  readonly controller: AbortController;
  readonly calls: TracedCall[];
  readonly copy: string;
  readonly ledger: OmegaSpendBudgetLedger;
  /** What its long prompts cost beyond the ledger's one price per model ({@link longPromptExtraUsd}). */
  longPromptUsd: number;
  unpriced: boolean;
  startedAt: number;
  endedAt: number | undefined;
  result: AgentTaskResult | undefined;
  stopped: boolean;
  /** Its `runTask` promise ended. */
  settled: boolean;
  /** The runner stopped waiting for it: settled, or still running at the hard stop. */
  finished: boolean;
  passed: boolean;
  zeroExits: number;
  ranTests: boolean;
  /** Its copy could not be read: it is not selected. */
  unreadable: boolean;
}

/**
 * Runs `task` as `options.attempts` attempts. With 1 and no budget it is exactly `factory(...).runTask(task)`'s result, with no
 * `attempts` block (the caller adds none): call it only when the option is set.
 * Private-copy setup throws {@link AttemptsUsageError} before calling `factory` if an inherited symbolic link's verified
 * target is the physical workdir root or an ancestor (compared by device and inode), an unverifiable relative link can
 * leave the copy, or an unresolved absolute link climbs with `..` after entering the workdir. A required link rewrite also
 * fails setup with this error if the platform does not provide traversable directory descriptor paths.
 */
export async function runAttempts(factory: AttemptFactory, task: AgentTaskInput, options: AttemptsOptions | SwarmAttemptsOptions): Promise<RunAttemptsResult> {
  const selector = options.swarm;
  if (selector !== undefined && typeof selector !== "boolean" && (selector === null || typeof selector !== "object"
    || (selector.critic !== "own-check" && selector.critic !== "review"))) throw new AttemptsUsageError("unknown swarm critic selector");
  const swarm = selector === true || typeof selector === "object";
  const review = typeof selector === "object" && selector.critic === "review";
  if (options.critic !== undefined) {
    if (!swarm) throw new AttemptsUsageError("a critic needs swarm mode");
    if (selector !== true) throw new AttemptsUsageError("cannot combine a swarm critic selector with a host critic");
    if (typeof options.critic !== "function") throw new AttemptsUsageError("a host critic must be a function");
  }
  const count = swarm && options.attempts === undefined ? 4 : options.attempts!;
  const privateCopies = swarm || count > 1;
  if (!Number.isSafeInteger(count) || count < 1 || count > MAX_ATTEMPTS) throw new AttemptsUsageError(`attempts must be a whole number from 1 to ${MAX_ATTEMPTS}`);
  if (!(Number.isFinite(options.budgetUsd) && options.budgetUsd > 0)) throw new AttemptsUsageError("attempts needs a budget in USD");
  if (swarm && !(Number.isSafeInteger(options.budgetMs) && options.budgetMs! > 0)) throw new AttemptsUsageError("swarm needs a positive wall-clock limit");
  if (privateCopies && options.budgetMs === undefined) throw new AttemptsUsageError("attempts needs a wall-clock limit");
  if (privateCopies && task.workdir === undefined) throw new AttemptsUsageError("attempts needs a workdir to copy");
  const seedBase = options.seedBase;
  if (seedBase !== undefined && !(Number.isSafeInteger(seedBase) && seedBase >= 0 && Number.isSafeInteger(seedBase + count - 1))) {
    throw new AttemptsUsageError("the attempts seed must be a whole number, 0 or more");
  }
  const ceiling = options.hardStopCeilingMs;
  if (ceiling !== undefined && !(Number.isSafeInteger(ceiling) && ceiling >= (options.budgetMs ?? 0))) {
    throw new AttemptsUsageError("the attempts hard stop ceiling must be a whole number of milliseconds, not below the wall-clock limit");
  }
  if (options.graderPaths !== undefined && !options.graderPaths.every((path) => isNormalizedAbsolutePath(path))) {
    throw new AttemptsUsageError("attempts grader paths must be absolute and normalized");
  }

  const start = Date.now();
  const limit = options.budgetMs;
  const digestDeadline = limit === undefined ? Infinity : start + limit;
  const reserve = limit === undefined || !privateCopies ? 0 : (options.selectionReserveMs ?? Math.min(300_000, Math.floor(limit / 4)));
  const attemptLimit = limit === undefined ? undefined : Math.max(1, limit - reserve);
  // Kept at the end of the limit for the apply step: the re-run checks end before it.
  const applyReserveMs = privateCopies ? Math.max(1, Math.min(60_000, Math.floor(reserve / 4))) : 0;
  const meter: Meter = { exceeded: false };
  const namedWorkdir = task.workdir === undefined ? undefined : resolve(task.workdir);
  // Copies are made from the real directory: a link given as the workdir would be copied as a link to the live project.
  const workdir = privateCopies && namedWorkdir !== undefined ? realpathOf(namedWorkdir) : namedWorkdir;
  const workdirIdentity = privateCopies ? lstatSync(workdir!, { bigint: true }) : undefined;
  if (workdirIdentity !== undefined && !workdirIdentity.isDirectory()) throw new AttemptsUsageError("attempts workdir is not a directory");
  // Resolve relative reviewer paths against the original project before copying it, not against a later attempt copy.
  const reviewRoots = review ? ["/logs/verifier", ...(process.env.TEST_DIR ? [resolve(workdir!, process.env.TEST_DIR)] : [])] : [];
  const graderPaths = swarm ? [...new Set([...GRADER_PATHS, ...reviewRoots, ...(options.graderPaths ?? [])].flatMap((p) => [p, realpathOf(p)]))]
    : options.graderPaths ?? GRADER_PATHS;
  const overlapsGrader = (dir: string): boolean => graderPaths.some((g) => within(dir, g) || within(g, dir));
  const tempRoot = resolve(options.tempRoot ?? tmpdir());
  if (privateCopies && workdir !== undefined) {
    const copiesRoot = realpathOf(tempRoot);
    if (swarm && (overlapsGrader(namedWorkdir!) || overlapsGrader(workdir) || [tempRoot, copiesRoot].some((root) =>
      options.tempRoot !== undefined ? overlapsGrader(root) : graderPaths.some((g) => within(root, g))))) {
      throw new AttemptsUsageError("the workdir and attempt copies must be separate from grader paths");
    }
    if (workdir === dirname(workdir) || within(copiesRoot, realpathOf(workdir))) {
      throw new AttemptsUsageError("the attempt copies must be outside the workdir");
    }
  }
  const scratch = privateCopies ? mkdtempSync(join(realpathOf(tempRoot), "omega-attempts-")) : undefined;
  if (scratch !== undefined && workdir !== undefined) {
    const copyRoot = realpathOf(scratch);
    if (within(copyRoot, realpathOf(workdir)) || (swarm && overlapsGrader(copyRoot))) {
      rmSync(scratch, { recursive: true, force: true });
      throw new AttemptsUsageError("the attempt copies must be outside the workdir and grader paths");
    }
  }
  const releaseDetail = registerTraceEventDetailConsumer(() => true);
  const timers: ReturnType<typeof setTimeout>[] = [];
  try {
    const attempts: Attempt[] = [];
    const pristine = scratch === undefined ? undefined : join(scratch, "pristine");
    let baseline: Map<string, string> | undefined;
    let pristineFailure: DigestResult["failure"];
    // How many snapshot entries differ from the baseline digest; once above 0 the run fails closed and is not checked again.
    let pristineChanged = 0;
    const baselineIntact = (): boolean => {
      if (pristineChanged > 0) return false;
      if (pristine === undefined) return true;
      const live = baseline === undefined ? undefined : treeDigest(pristine, digestDeadline);
      if (live !== undefined) pristineFailure = live.failure;
      pristineChanged = baseline === undefined || live?.entries === undefined ? 1 : differingDigests(baseline, live.entries);
      if (pristineChanged === 0) return true;
      // Integrity refusal is distinct from budget and promotion stops. Do not wait for an uncooperative worker.
      const reason = new Error("pristine snapshot could not be verified");
      const peers = attempts.filter((attempt) => !attempt.finished && !attempt.controller.signal.aborted);
      for (const peer of peers) peer.status = "stopped";
      verification.abort(reason);
      ownCheckStop.abort(reason);
      for (const peer of peers) peer.controller.abort(reason);
      for (const stop of hardStops) stop();
      return false;
    };
    if (scratch !== undefined && workdir !== undefined && pristine !== undefined) {
      copyTree(workdir, pristine);
      // Normalize one snapshot before populating either kind of copy. The initial workdir copy is not atomic.
      const links = planAttemptLinks(pristine, workdir);
      if (links === undefined) throw new AttemptsUsageError(inheritedLinkRefusal);
      relinkPristine(scratch, pristine, links);
      for (let index = 0; index < count; index += 1) {
        const copy = join(scratch, `attempt-${index}`);
        copyTree(pristine, copy);
        attempts.push(newAttempt(index, copy));
      }
      // Read-only, so a copy cannot rewrite the baseline through `../pristine`. Root ignores mode bits, and a copy can chmod
      // them back: the digest, taken before any attempt starts, is what the critic and the apply step check.
      lockTree(pristine);
      const initial = treeDigest(pristine, digestDeadline);
      baseline = initial.entries;
      pristineFailure = initial.failure;
    } else {
      attempts.push(newAttempt(0, workdir ?? ""));
    }

    const verification = new AbortController();
    // Own checks make no model call: a dollar stop leaves a finished copy's checks running. The time limit and a promotion stop them.
    const ownCheckStop = new AbortController();
    const board = swarm ? createSwarmBoard(count, graderPaths, (i) => attempts[i]!.step, (i) => attempts[i]!.status) : undefined;
    const deadlineAt = limit === undefined ? Infinity : start + limit - applyReserveMs;
    // Custom checks supplement the selector: preserve its reserved window when a callback stalls.
    const criticDeadline = review || options.critic !== undefined ? Math.min(deadlineAt, start + attemptLimit!) : deadlineAt;
    const activeReviews = new Set<Attempt>();
    const reviewBudgetStops = new Set<Attempt>();
    let verificationStoppedForSpend = false;
    const stopVerificationForBudget = (): void => {
      // The time limit stops own checks too; after a dollar stop they end at their own time bound.
      if (!meter.exceeded) ownCheckStop.abort();
      if (verification.signal.aborted) return;
      verificationStoppedForSpend = meter.exceeded;
      // A stopped reviewer does not disqualify its completed worker from fallback selection.
      if (!task.signal?.aborted) for (const attempt of activeReviews) reviewBudgetStops.add(attempt);
      verification.abort();
    };
    if (swarm) timers.push(setTimeout(stopVerificationForBudget, Math.max(1, criticDeadline - Date.now())));
    const promotionStops = new Set<number>();
    let promotedIndex = -1, promotedAtMs: number | null = null, criticChecksRun = 0;
    const stopAll = (reason: string): void => {
      for (const attempt of attempts) {
        if (attempt.finished || (swarm && attempt.status === "stopped")) continue;
        attempt.stopped = true;
        attempt.status = "stopped";
        attempt.controller.abort(new Error(reason));
      }
    };
    const crossed = (): void => {
      meter.exceeded = true;
      stopVerificationForBudget();
      stopAll("attempts budget reached");
    };
    const checkBudget = (): void => {
      if (attempts.reduce((sum, attempt) => sum + spentUsd(attempt), 0) >= options.budgetUsd) crossed();
    };
    for (const attempt of attempts) {
      attempt.ledger.subscribe((event) => {
        if (event.kind === "blocked") {
          // A refusal stops every attempt. The attempt's spend is unknown only when its model has no price in the table the
          // ledger prices by (the ledger looks the price up by the provider id); a priced call refused by its estimate keeps it.
          if (priceTokensUsd(1, 1, event.providerId, options.priceTable) === undefined) attempt.unpriced = true;
          crossed();
        } else if (event.kind === "settled") {
          attempt.longPromptUsd += longPromptExtraUsd(event.settlement, options.priceTable);
          // A worker call may settle late on this same ledger. Only the review's own
          // completed physical calls can fill a response trace lost to cancellation.
          const usage = reviewUsage.getStore();
          if (usage?.ledger === attempt.ledger && event.settlement.outcome === "completed" && !event.settlement.conservative) {
            usage.turns++;
            usage.tokens += event.settlement.chargedUsage.totalTokens;
          }
          checkBudget();
        }
      });
    }

    const hardStops: (() => void)[] = [];
    if (attemptLimit !== undefined) {
      // Both delays count from the start, after the copies: copies that outlast the limit stop the attempts at once.
      const elapsed = Date.now() - start;
      if (swarm && elapsed >= attemptLimit) stopAll("attempts time limit reached");
      timers.push(setTimeout(() => stopAll("attempts time limit reached"), Math.max(1, attemptLimit - elapsed)));
      // The wait for attempts that ignore their signal; with several attempts it ends inside the checks window, and it never
      // ends after the host's ceiling.
      const grace = Math.min(5_000, Math.max(50, Math.floor((limit ?? 0) / 20)),
        privateCopies ? Math.max(1, Math.floor((reserve - applyReserveMs) / 2)) : Infinity,
        ceiling === undefined ? Infinity : Math.max(0, ceiling - attemptLimit));
      timers.push(setTimeout(() => hardStops.forEach((hard) => hard()), Math.max(1, attemptLimit + grace - elapsed)));
    }

    // Failed initial verification refuses the run before starting any attempt.
    if (pristine !== undefined && baseline === undefined) baselineIntact();
    const startedAttempts = pristineChanged === 0 ? attempts : [];
    const running = startedAttempts.map((attempt) => {
      const own = { signal: task.signal === undefined ? attempt.controller.signal : AbortSignal.any([task.signal, attempt.controller.signal]) };
      const seed = seedBase === undefined ? undefined : seedBase + attempt.index;
      const wrapProvider = (provider: ModelProvider): ModelProvider => {
        const metered = meterProvider(createSpendBudgetedModelProvider(provider, attempt.ledger, { signal: own.signal }), own.signal, () => meter.exceeded);
        return seed === undefined ? metered : seedModelProvider(metered, seed);
      };
      const handle = factory({ index: attempt.index, ...(seed === undefined ? {} : { seed }), signal: own.signal, traceSinks: [recorder(attempt)], wrapProvider, ...(board ? { swarm: board.view(attempt.index) } : {}) });
      const verifySignal = AbortSignal.any([own.signal, verification.signal]);
      let critic = options.critic;
      if (review) {
        if (typeof handle.createCriticAgent !== "function") throw new AttemptsUsageError("swarm critic review requires createCriticAgent for each attempt");
        const physical = { ledger: attempt.ledger, turns: 0, tokens: 0 };
        const check = swarmCriticFromResolvedReview({ workdir: attempt.copy, signal: verifySignal, deadline: { atMs: criticDeadline },
          createCriticAgent: handle.createCriticAgent.bind(handle), onEvent: ({ executionMode, usage }) => {
            attempt.reviewMetrics = { criticMode: executionMode, criticTurns: Math.max(usage.turns, physical.turns),
              criticTokens: Math.max(usage.tokens, physical.tokens), criticMs: usage.ms };
          } }, graderPaths);
        critic = async (goal, changes) => {
          activeReviews.add(attempt);
          try { return await reviewUsage.run(physical, check, goal, changes); }
          finally { activeReviews.delete(attempt); }
        };
      }
      return { attempt, handle, signal: own.signal, verifySignal: critic === undefined ? AbortSignal.any([own.signal, ownCheckStop.signal]) : verifySignal, critic };
    });

    // Share one decision across passes observed before the next event-loop check phase.
    const candidates: { attempt: Attempt; atMs: number; matches: (deadlineAt: number) => ApprovalMatch; approval: CopyApproval }[] = [];
    let decision: Promise<void> | undefined;
    function nominate(attempt: Attempt, matches: (deadlineAt: number) => ApprovalMatch, approval: CopyApproval): Promise<void> {
      candidates.push({ attempt, atMs: Math.floor(performance.now()), matches, approval });
      decision ??= new Promise<void>((done) => setImmediate(() => {
        const window = candidates.splice(0).sort((a, b) => a.atMs - b.atMs || a.attempt.index - b.attempt.index);
        decision = undefined;
        const eligible = () => !verification.signal.aborted && !task.signal?.aborted && Date.now() < criticDeadline && !graderPaths.some(existsOrLink);
        let winner: Attempt | undefined;
        // A copy whose approved edit changed before the decision is not promoted, and its status says why.
        if (eligible()) for (const c of window) {
          const match = c.matches(criticDeadline);
          if (match === "match") { winner = c.attempt; break; }
          if (match === "deadline") break;
          c.attempt.status = "changed-after-critic";
        }
        if (winner && eligible()) {
          promotedIndex = winner.index;
          promotedAtMs = Math.max(0, Date.now() - start);
          winner.status = "passed-critic";
          const selected = window.findIndex((c) => c.attempt === winner);
          winner.approvalMatches = window[selected]!.matches;
          winner.approval = window[selected]!.approval;
          // A later pass in the same window lost the tie: promotion did not stop it.
          for (const { attempt } of window.slice(selected + 1)) attempt.status = "tie-lost";
          for (const peer of attempts) {
            if (peer === winner) continue;
            if (peer.status === "running") { peer.status = "stopped"; promotionStops.add(peer.index); }
            peer.controller.abort(new Error("peer promoted"));
          }
          verification.abort();
          ownCheckStop.abort();
          for (const stop of hardStops) stop();
        }
        done();
      }));
      return decision;
    }

    async function verify(attempt: Attempt, signal: AbortSignal, critic: SwarmCritic | undefined): Promise<void> {
      let pass = false;
      let approval: CopyApproval | undefined;
      if (!signal.aborted && attempt.result?.status === "completed" && Date.now() < criticDeadline && !graderPaths.some(existsOrLink)) {
        // A changed baseline gives no pass, and a pass is promoted only while the baseline holds.
        let matches: (deadlineAt: number) => ApprovalMatch = () => "changed";
        try {
          if (!baselineIntact()) {
            // The critic is not asked against a rewritten baseline.
          } else if (critic === undefined) {
            criticChecksRun++;
            await evaluateOwnChecks(attempt, pristine!, graderPaths, options, deadlineAt, signal);
            pass = attempt.passed;
            approval = attempt.approval;
            const approvalMatches = attempt.approvalMatches;
            matches = (cutoff) => baselineIntact() ? approvalMatches?.(cutoff) ?? "changed" : "changed";
          } else {
            const changes = readSwarmChanges(pristine!, attempt.copy, graderPaths, pristineModes,
              (reason) => { attempt.criticDisabled = reason; }, ({ pristine: seen, copy }) => {
                if (baseline !== undefined && differingDigests(baseline, seen) === 0) approval = { kind: "review", entries: copy };
              });
            // Checked again after the read, so a snapshot changed while it was read gives the critic nothing.
            if (baselineIntact() && changes !== undefined && approval !== undefined && Date.now() < criticDeadline) {
              criticChecksRun++;
              const check = Promise.resolve(critic(task.goal, changes));
              // The built-in reviewer observes this signal and accounts interrupted usage during cleanup.
              // An arbitrary host callback may ignore cancellation indefinitely.
              const verdict = await (review ? check : raceAbort(check, signal));
              // A background writer can change the edit while the host checks it.
              matches = (cutoff) => {
                if (Date.now() >= cutoff) return "deadline";
                if (!baselineIntact()) return "changed";
                const current = readSwarmChanges(pristine!, attempt.copy, graderPaths, pristineModes);
                const same = baselineIntact() && current !== undefined && current.length === changes.length && current.every((c, i) => {
                  const original = changes[i]!;
                  return c.path === original.path && c.before === original.before && c.after === original.after;
                });
                return Date.now() >= cutoff ? "deadline" : same ? "match" : "changed";
              };
              pass = verdict !== null && typeof verdict === "object" && Object.hasOwn(verdict, "pass") && verdict.pass === true
                && Object.hasOwn(verdict, "failures") && Array.isArray(verdict.failures) && verdict.failures.length === 0;
            }
          }
        } catch { /* An invalid or interrupted check supplies no pass. */ }
        if (pass && approval !== undefined && !signal.aborted && Date.now() < criticDeadline) await nominate(attempt, matches, approval);
      }
      if (attempt.status === "running") {
        const onlyReviewStopped = critic !== undefined && verificationStoppedForSpend
          && attempt.result?.status === "completed" && !task.signal?.aborted;
        const stopped = attempt.result?.status === "canceled" || (signal.aborted && !onlyReviewStopped);
        // A reviewer verdict needs the decision's edit recheck. Own checks can pass without a promotion.
        attempt.status = stopped ? "stopped" : critic === undefined && pass ? "passed-critic" : "failed";
      }
    }

    await Promise.all(running.map(({ attempt, handle, signal, verifySignal, critic }) => {
      attempt.startedAt = Date.now();
      const left = attemptLimit === undefined ? undefined : Math.max(1, attemptLimit - (Date.now() - start));
      const taskFor: AgentTaskInput = {
        ...task,
        ...(privateCopies && attempt.copy !== "" ? { workdir: attempt.copy } : {}),
        signal,
        ...(privateCopies && left !== undefined ? { deadline: { inMs: left } } : {})
      };
      const stopped = new Promise<undefined>((done) => hardStops.push(() => done(undefined)));
      const run = Promise.resolve().then(() => handle.runTask(taskFor)).catch((): undefined => undefined)
        // Settled only when it ends before the runner stops waiting: one that ends later stays out of the selection.
        .then((result) => { if (!attempt.finished) attempt.settled = true; return result; });
      return Promise.race([run, stopped]).then(async (result) => {
        attempt.endedAt = Date.now();
        attempt.finished = true;
        // An attempt still running at the hard stop has no result: it is never selected, its copy is never read.
        attempt.result = attempt.settled ? result : undefined;
        if (swarm) {
          // A task that replaces its copy root with a link cannot supply a candidate.
          if (attempt.settled && !lstatSync(attempt.copy, { throwIfNoEntry: false })?.isDirectory()) {
            attempt.settled = false;
            attempt.result = undefined;
          }
          await verify(attempt, verifySignal, critic);
        }
      });
    }));
    for (const timer of timers) clearTimeout(timer);
    for (const reason of ["size_limit", "entry_limit"] as const) {
      const disabled = attempts.filter((a) => a.criticDisabled === reason).length;
      if (disabled > 0) options.onEvent?.({ kind: `attempts.critic_${reason}`, count: disabled });
    }

    // One attempt in the real workdir: nothing to select.
    if (!privateCopies) {
      // Still running at the hard stop: returned as a budget stop. The callers end the process after writing the result
      // (the Harbor entry calls process.exit, the CLI binary exits with main's code), which ends the attempt too.
      const only = attempts[0]!;
      const result = only.result ?? failed(task);
      const graders = options.graderPaths ?? GRADER_PATHS;
      const found = graders.filter((path) => existsOrLink(path)).length;
      if (found > 0) options.onEvent?.({ kind: "attempts.grader_path_present", count: found });
      flagUnsettled(attempts, options);
      return { result: withSummedCost(result, attempts), attempts: block(attempts, 0, false, found === 0, only.stopped || !only.settled ? 1 : 0, 0) };
    }

    let workdirChanged = false;
    const workdirIntact = (): boolean => {
      if (workdirChanged) return false;
      try {
        const current = lstatSync(workdir!, { bigint: true, throwIfNoEntry: false });
        workdirChanged = current === undefined || !sameDirectory(workdirIdentity!, current);
      } catch { workdirChanged = true; }
      return !workdirChanged;
    };
    // Something wrote straight into the real workdir (an absolute path): say so by count, before the kept attempt is applied.
    if (workdirIntact() && pristine !== undefined && baseline !== undefined && workdir !== undefined && options.onEvent !== undefined) {
      let touched = 0;
      try { touched = touchedEntries(workdir, baselineOf(pristine, baseline)); } catch { /* unreadable: no event */ }
      if (touched > 0) options.onEvent({ kind: "attempts.workdir_touched", count: touched });
    }

    // Selection, inside the limit: the attempt's own checks, re-run in its copy.
    const present = graderPaths.filter((path) => existsOrLink(path));
    if (present.length > 0) options.onEvent?.({ kind: "attempts.grader_path_present", count: present.length });
    // The run's abort starts no further check.
    const needsChecks = !workdirChanged && promotedIndex < 0 && present.length === 0 && pristineChanged === 0 && task.signal?.aborted !== true
      && attempts.some((a) => a.settled && !a.ownCheckEvaluated && a.status !== "changed-after-critic" && Date.now() < deadlineAt);
    if (needsChecks && baselineIntact()) {
      const checks = attempts.filter((a) => a.settled && !a.ownCheckEvaluated && a.status !== "changed-after-critic"
        && Date.now() < deadlineAt && task.signal?.aborted !== true).map((a) =>
        evaluateOwnChecks(a, pristine!, graderPaths, options, deadlineAt, task.signal));
      try { await Promise.all(checks); } catch (error) {
        // Drain any checks still using the copies before scratch cleanup.
        await Promise.allSettled(checks);
        throw error;
      }
    }
    const select = () => choose(attempts, pristine!, task.signal?.aborted === true);
    const allowed = (index: number) => !task.signal?.aborted || index === promotedIndex || attempts[index]!.passed;
    // Checked before selection, as its fallback can compare against the live snapshot: a changed baseline fails closed, with
    // nothing applied and no promotion kept.
    let kept = baselineIntact() && workdirIntact() ? (promotedIndex >= 0 ? promotedIndex : select()) : -1;
    let steps: ApplyStep[] = [];
    let preflightSkips = 0;
    let applyRefused = false;
    let applyDeadlineReached = false;
    // Ordinary selection can try the next readable copy. Promotion stopped peers, so it cannot substitute another copy.
    for (; kept >= 0 && allowed(kept) && workdirIntact(); kept = select()) {
      const candidate = attempts[kept]!;
      const rebaseLink: RebaseLink = (text) => rebaseAppliedLink(text, candidate.copy, workdir!);
      let match: ApprovalMatch = "match";
      try {
        const base = baselineOf(pristine!, baseline!);
        if (candidate.approval === undefined) {
          const root = lstatSync(candidate.copy);
          if (!root.isDirectory()) throw new Error("private copy root is not a directory");
          steps = planChanges(candidate.copy, base, workdir!, rebaseLink, root.mode & 0o7777);
        } else {
          const files = new Map<string, CapturedFile>();
          const staged = treeDigest(candidate.copy, digestDeadline, { base, files, bytesLeft: MAX_APPLY_CAPTURE_BYTES });
          if (staged.failure === "deadline") match = "deadline";
          else if (staged.entries === undefined) throw new Error("Unable to capture the approved copy");
          else if (differingDigests(candidate.approval.entries, staged.entries) !== 0) match = "changed";
          else {
            const capture = { ...baselineOf(candidate.copy, staged.entries), files };
            if (!workdirIntact()) break;
            steps = planChanges(candidate.copy, base, workdir!, rebaseLink, digestMode(staged.entries.get("")!), capture, digestDeadline);
            // Review also checks its path, ownership and link-count constraints. The plan itself uses only the capture.
            if (candidate.approval.kind === "review") match = candidate.approvalMatches?.(digestDeadline) ?? "changed";
          }
        }
        if (match === "match") preflightSkips = countPreflightSkips(steps);
      } catch (error) {
        candidate.unreadable = true;
        if (candidate.approval !== undefined || kept === promotedIndex) {
          applyDeadlineReached = (error instanceof DigestLimitError && error.limit === "deadline") || Date.now() >= digestDeadline;
          applyRefused = true;
          kept = -1;
          break;
        }
        if (Date.now() >= digestDeadline) {
          applyDeadlineReached = true;
          applyRefused = true;
          kept = -1;
          break;
        }
        continue;
      }
      applyDeadlineReached = match === "deadline" || Date.now() >= digestDeadline;
      if (match !== "match" || applyDeadlineReached) {
        candidate.status = applyDeadlineReached ? "failed" : "changed-after-critic";
        applyRefused = true;
        kept = -1;
      }
      break;
    }
    if (kept < 0 && attempts.some((a) => a.status === "changed-after-critic")) applyRefused = true;
    // Planning reads the live workdir. Verify its identity again at the write boundary, then the run deadline.
    if (!workdirIntact()) kept = -1;
    if (kept >= 0 && !applyRefused && Date.now() >= digestDeadline) {
      applyDeadlineReached = true;
      applyRefused = true;
      kept = -1;
    }
    if (pristineChanged > 0 || applyRefused || workdirChanged) {
      promotedIndex = -1;
      promotedAtMs = null;
      // Preserve a copy-change refusal, but attribute the refusal to the baseline if it failed validation too.
      for (const attempt of attempts) if (attempt.status === "passed-critic" || attempt.status === "tie-lost"
        || (pristineChanged > 0 && attempt.status === "changed-after-critic")) attempt.status = "failed";
    }
    if (pristineChanged > 0) options.onEvent?.({ kind: "attempts.pristine_changed", count: pristineChanged });
    if (workdirChanged || (pristineChanged === 0 && applyRefused)) options.onEvent?.({ kind: "attempts.apply_skipped", count: 1 });
    // Recheck host cancellation at the write boundary, after planning and synchronous event callbacks.
    if (pristineChanged === 0 && !applyRefused && !workdirChanged && task.signal?.aborted && (kept < 0 || !allowed(kept))) {
      kept = -1;
      options.onEvent?.({ kind: "attempts.apply_skipped", count: 1 });
    }
    const keptAttempt = kept < 0 ? undefined : attempts[kept]!;
    const progress = { writes: 0, skipped: 0 };
    if (keptAttempt !== undefined && preflightSkips > 0) options.onEvent?.({ kind: "attempts.apply_skipped", count: preflightSkips });
    else if (keptAttempt !== undefined) {
      applyChanges(steps, progress);
      if (progress.skipped > 0) options.onEvent?.({ kind: "attempts.apply_skipped", count: progress.skipped });
    }
    const planNotApplied = keptAttempt !== undefined && steps.length > 0 && progress.writes === 0;
    const base = (keptAttempt ?? attempts[0]!).result ?? failed(task);
    const refusal = workdirChanged ? "The workdir directory changed before apply."
      : pristineChanged > 0
        ? pristineFailure !== undefined && pristineFailure !== "read"
          ? `The pristine snapshot failed validation: ${digestLimitMessages[pristineFailure]}.`
          : "The pristine snapshot failed validation."
        : applyRefused ? applyDeadlineReached ? "The run reached its deadline before a private copy was applied."
          : "An approved private copy failed apply validation." : undefined;
    // With nothing applied, a worker's completed result does not describe the real workdir: the host abort reports a cancel,
    // and a run whose completed copies were all refused (unreadable, unverified or changed) reports a failure.
    const result: AgentTaskResult = refusal !== undefined
      ? { ...base, status: "failed", error: refusal, failureCode: "attempts_integrity_refused", output: "", artifacts: [] }
      : progress.writes === 0 && task.signal?.aborted === true
        ? { ...base, status: "canceled", error: "The run was canceled before a verified private copy was applied.", failureCode: "aborted",
          output: "", artifacts: [] }
        : progress.writes > 0 && progress.skipped > 0
          ? { ...base, status: "failed", error: "The apply was incomplete: one or more private-copy changes were skipped.",
            failureCode: "attempts_partially_applied", output: "", artifacts: [] }
          : planNotApplied || (keptAttempt === undefined && base.status === "completed")
            ? { ...base, status: "failed", error: "No private copy was applied.", failureCode: "attempts_not_applied", output: "", artifacts: [] }
            : base;
    flagUnsettled(attempts, options);
    const counted = block(startedAttempts, kept, startedAttempts.some((attempt) => attempt.ranTests), present.length === 0,
      startedAttempts.filter((attempt) => attempt.stopped || reviewBudgetStops.has(attempt)).length,
      startedAttempts.filter((attempt) => attempt.passed).length);
    const receipt: AttemptsBlock = pristineChanged > 0 ? { ...counted, pristineChanged: true } : counted;
    return { result: withSummedCost(result, attempts), attempts: board === undefined ? receipt : { ...receipt, swarm: {
      mode: "swarm", promotedIndex, promotedAtMs, criticChecksRun, stoppedByPromotion: promotionStops.size, boardTotals: board.totals(),
      perAttempt: startedAttempts.map((a) => ({ ...receipt.perAttempt[a.index]!, ...a.reviewMetrics, status: a.status, stoppedByPromotion: promotionStops.has(a.index), posts: board.posts(a.index),
        ...(a.criticDisabled === undefined ? {} : { criticDisabled: a.criticDisabled }) }))
    } } };
  } finally {
    for (const timer of timers) clearTimeout(timer);
    releaseDetail();
    // A still-running attempt may write into its copy while it is removed: retry once, and never throw from here.
    if (scratch !== undefined) {
      unlockTree(scratch);
      try { rmSync(scratch, { recursive: true, force: true }); } catch {
        // A read-only or unreadable directory a copy holds (a Go module cache) blocks the removal: open the scratch tree first.
        openTree(scratch);
        try { rmSync(scratch, { recursive: true, force: true }); } catch { /* left in the temp dir */ }
      }
    }
  }

  function newAttempt(index: number, copy: string): Attempt {
    const ledger = createSpendBudgetLedger({ id: `attempt-${index}`, policy: { maxRunUsd: options.budgetUsd, mode: "block", ...(options.priceTable === undefined ? {} : { priceTable: options.priceTable }) } });
    return { index, controller: new AbortController(), calls: [], copy, ledger, longPromptUsd: 0, unpriced: false, startedAt: Date.now(), endedAt: undefined, result: undefined,
      step: 0, status: "running", ownCheckEvaluated: false, stopped: false, settled: false, finished: false, passed: false, zeroExits: 0, ranTests: false,
      unreadable: false };
  }
}

/**
 * Evaluate the traced checks, recording their scores for the selector. A run cut by `signal` keeps the credit of the checks it
 * finished, does not pass, and is not run again by the selection pass.
 */
async function evaluateOwnChecks(attempt: Attempt, pristine: string, graderPaths: readonly string[], options: AttemptsOptions | SwarmAttemptsOptions, deadlineAt: number, signal?: AbortSignal): Promise<void> {
  // Marked first, so a check that throws is not run a second time. A cut run keeps the mark: its checks may have side effects
  // in the copy that is applied.
  attempt.ownCheckEvaluated = true;
  let files: string[];
  // A copy that cannot be read passes no check and is not selected.
  try { files = filesOf(attempt.copy); } catch { attempt.unreadable = true; return; }
  const created = new Set(files.filter((file) => TEST_FILE.test(file) && !existsOrLink(join(pristine, file))));
  const isTestFile = (word: string): boolean => TEST_FILE.test(word) || created.has(word.replace(/^(\.\/)+/u, ""));
  const commands = ownChecks(attempt.calls, isTestFile);
  const total = options.checksTotalMs ?? 300_000;
  const budgetEnd = Math.min(Date.now() + total, deadlineAt);
  let ran = 0, zero = 0, refused = false, cut = false;
  for (const command of commands) {
    const room = budgetEnd - Date.now();
    if (signal?.aborted) { cut = true; break; }
    if (room <= 0 || (options.swarm && graderPaths.some(existsOrLink))) { refused = true; break; }
    const verdict = commandStaysInside(command, attempt.copy, graderPaths);
    if (verdict === "skip") continue;
    if (verdict === "outside") { refused = true; continue; }
    const isTest = kindsOf(command, isTestFile).includes("test");
    const ok = await runCheck(command, attempt.copy, Math.min(options.checkTimeoutMs ?? 120_000, room), signal);
    if (!ok && signal?.aborted) { cut = true; break; }
    ran += 1;
    if (isTest) attempt.ranTests = true;
    if (ok) zero += 1; else refused = true;
  }
  // A cut run keeps the credit of the checks it finished: the selector does not run them again.
  attempt.zeroExits = zero;
  attempt.passed = !cut && ran > 0 && !refused && zero === ran;
  if (attempt.passed) {
    const approved = treeDigest(attempt.copy, budgetEnd);
    if (approved.entries === undefined || Date.now() >= budgetEnd) {
      attempt.passed = false;
      if (approved.failure !== undefined && approved.failure !== "deadline") attempt.unreadable = true;
    } else {
      const entries = approved.entries;
      attempt.approval = { kind: "own-check", entries };
      attempt.approvalMatches = (cutoff) => {
        const current = treeDigest(attempt.copy, cutoff);
        if (current.failure === "deadline" || Date.now() >= cutoff) return "deadline";
        return current.entries !== undefined && differingDigests(entries, current.entries) === 0 ? "match" : "changed";
      };
    }
  }
}

function failed(task: AgentTaskInput): AgentTaskResult {
  return { taskId: task.taskId, status: "failed", output: "", turns: 0, toolCalls: 0, toolsUsed: [], toolFailures: 0, startedAtMs: Date.now(), endedAtMs: Date.now() } as unknown as AgentTaskResult;
}

/** Sends one `attempts.cost_unsettled` event with the number of attempts that still have a call in flight, when there are any. */
function flagUnsettled(attempts: readonly Attempt[], options: AttemptsOptions | SwarmAttemptsOptions): void {
  const open = attempts.filter((attempt) => { const reserved = attempt.ledger.reservedSnapshot(); return reserved.usd > 0 || reserved.totalTokens > 0; }).length;
  if (open > 0) options.onEvent?.({ kind: "attempts.cost_unsettled", count: open });
}

function costOf(attempt: Attempt): number | null {
  return attempt.unpriced ? null : spentUsd(attempt);
}

function spentUsd(attempt: Attempt): number {
  return attempt.ledger.snapshot().usd + attempt.longPromptUsd;
}

/**
 * What a call with a long prompt cost beyond the price the ledger counted it at: the ledger has one price per model, and the
 * list's long-prompt price is higher. The charge, cached input included, is scaled by what the call's tokens cost at the two
 * prices. A failed call keeps the ledger's reservation, an upper bound of its tokens. A charge OpenRouter reported has the
 * long-prompt price in it already.
 */
function longPromptExtraUsd(settlement: OmegaSpendAttemptSettlement, priceTable: AttemptsOptions["priceTable"]): number {
  const id = settlement.reservation.providerId;
  const price = priceTable === undefined ? knownModelPrice(id) : priceTable[id];
  if (price === undefined || settlement.outcome !== "completed" || settlement.providerReportedUsd !== undefined) return 0;
  const { inputTokens, outputTokens } = settlement.chargedUsage;
  const long = modelCallPrice(price, { inputTokens });
  if (long === price) return 0;
  const usd = (rate: OmegaModelPrice): number => priceTokensUsd(inputTokens, outputTokens, id, { [id]: rate }) ?? 0;
  const short = usd(price);
  return short > 0 ? Math.max(0, settlement.chargedSpend.usd * (usd(long) / short - 1)) : 0;
}

function withSummedCost(result: AgentTaskResult, attempts: readonly Attempt[]): AgentTaskResult {
  const costs = attempts.map(costOf).filter((cost): cost is number => cost !== null);
  if (costs.length === 0) return result;
  return { ...result, usage: { ...(result.usage ?? {}), costUsd: costs.reduce((sum, cost) => sum + cost, 0) } } as AgentTaskResult;
}

function block(attempts: readonly Attempt[], selectedIndex: number, ranTests: boolean, hiddenAbsent: boolean, stops: number, passed: number): AttemptsBlock {
  return {
    attemptsRun: attempts.length,
    attemptsPassedOwnCheck: passed,
    selectedIndex,
    selectorRanTests: ranTests,
    selectorHiddenTestsAbsent: hiddenAbsent,
    budgetStops: stops,
    perAttempt: attempts.map((attempt) => ({ costUsd: costOf(attempt), ms: Math.max(0, Math.round((attempt.endedAt ?? Date.now()) - attempt.startedAt)) }))
  };
}

/**
 * Index of the attempt to keep, or -1 for the pristine state. The pool is the attempts that finished (ended and not stopped);
 * when none did, the stopped attempts that ended. An attempt still running is never in it. In the pool: the lowest-index pass;
 * else the most checks exiting 0, then completed, then the lowest index. After host cancellation, only a passing copy qualifies.
 */
function choose(attempts: readonly Attempt[], pristine: string, verifiedOnly: boolean): number {
  const settled = attempts.filter((attempt) => attempt.settled && !attempt.unreadable
    && attempt.status !== "changed-after-critic" && (!verifiedOnly || attempt.passed));
  const finished = settled.filter((attempt) => !attempt.stopped);
  const pool = finished.length > 0 ? finished : settled;
  const passing = pool.find((attempt) => attempt.passed);
  if (passing !== undefined) return passing.index;
  const produced = pool.filter((attempt) => {
    try { return attempt.result?.status === "completed" || !sameTree(attempt.copy, pristine); } catch { attempt.unreadable = true; return false; }
  });
  if (produced.length === 0) return -1;
  return [...produced].sort((a, b) => b.zeroExits - a.zeroExits
    || Number(b.result?.status === "completed") - Number(a.result?.status === "completed") || a.index - b.index)[0]!.index;
}

/** A layer over `provider`: refuses a call once the shared budget is crossed, and stops an in-flight call at the attempt's abort. */
function meterProvider(provider: ModelProvider, signal: AbortSignal, exhausted: () => boolean): ModelProvider {
  const admit = (): void => {
    if (exhausted()) throw new OmegaSpendBudgetExceededError({ status: "block", reason: "The attempts budget is reached: the call was refused before it was sent." });
    if (signal.aborted) throw aborted(signal);
  };
  const metered = keepInternalCallsOnGenerate(provider, Object.create(provider, {
    generate: {
      value: async (request: ModelRequest): Promise<ModelResponse> => {
        admit();
        const response = await raceAbort(provider.generate(request), signal);
        return response;
      }
    },
    ...(provider.stream === undefined ? {} : {
      stream: {
        value: async function* (request: ModelRequest) {
          admit();
          const events = provider.stream!(request)[Symbol.asyncIterator]();
          try {
            for (;;) {
              const next = await raceAbort(events.next(), signal);
              if (next.done === true) return;
              yield next.value;
            }
          } finally {
            // After an abort the pending `next()` may never settle: ask the source to close, never wait for it.
            if (signal.aborted) void Promise.resolve(events.return?.(undefined)).catch(() => undefined); else await events.return?.(undefined);
          }
        }
      }
    })
  }) as ModelProvider);
  return metered;
}
