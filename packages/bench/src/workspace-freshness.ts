import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalSandbox, type JsonObject, type Sandbox } from "@omega/core";
import { createTerminalBenchWorkspaceSnapshot } from "./workspace-snapshots.js";
import type { TerminalBenchTask, TerminalBenchWorkspaceSnapshot } from "./types.js";

/**
 * WORKSPACE FRESHNESS — provenance that says whether a benchmark pass belongs to
 * the agent that just ran.
 *
 * A task directory reused from an earlier run can already contain the answer. The
 * validator then greets the next agent with a passing exit code it did nothing to
 * earn, and the run receipt reports `validation.passed: true` beside an empty
 * tool-result list. That is a false benchmark pass: the strongest possible claim
 * a benchmark can make, produced by the weakest possible evidence.
 *
 * Two independent signals answer it, and both are kept because each catches what
 * the other misses:
 *
 *  1. MUTATION. The workspace is fingerprinted before and after the agent runs.
 *     An unchanged workspace whose validation passes inherited that pass — this
 *     needs no test execution and works in every sandbox mode.
 *  2. PRE-SOLVE PROBE. The task's own validator is executed against a STAGING
 *     COPY of the starting workspace, before the agent runs. A workspace that
 *     already passes was pre-solved, however much the agent then writes to it.
 *     The copy is why this is safe: the probe cannot touch the real workspace.
 *
 * The verdict is deliberately asymmetric. `workspace_not_fresh` requires positive
 * evidence of staleness and withdraws credit; a probe that could not run yields
 * `unverified`, which is reported but never invents a refusal. Nothing here
 * inspects task ids, file names or answers, so it applies to every task equally.
 */

export const OMEGA_BENCH_WORKSPACE_FRESHNESS_PROTOCOL = "omega-bench-workspace-freshness/v0" as const;

export type TerminalBenchWorkspaceFreshnessStatus = "fresh" | "workspace_not_fresh" | "unverified";

export type TerminalBenchPreSolveProbeStatus = "not_solved" | "pre_solved" | "skipped" | "error";

export interface TerminalBenchPreSolveProbe {
  readonly status: TerminalBenchPreSolveProbeStatus;
  /** Why the probe was skipped or errored; absent when it ran. */
  readonly reason?: string;
  readonly exitCode?: number;
  readonly timedOut?: boolean;
  readonly durationMs?: number;
}

export interface TerminalBenchWorkspaceFreshness {
  readonly protocol: typeof OMEGA_BENCH_WORKSPACE_FRESHNESS_PROTOCOL;
  readonly status: TerminalBenchWorkspaceFreshnessStatus;
  /** False when a pass may NOT be credited to this run's agent. */
  readonly credited: boolean;
  /** Human-readable findings, in the order they were decided. */
  readonly reasons: readonly string[];
  readonly preRunFingerprint?: string;
  readonly postRunFingerprint?: string;
  readonly preRunFileCount?: number;
  readonly postRunFileCount?: number;
  /** Whether the agent changed the workspace at all. Undefined when unsnapshotable. */
  readonly workspaceMutated?: boolean;
  readonly preSolve: TerminalBenchPreSolveProbe;
  readonly toolCalls: number;
  readonly validationPassed?: boolean;
}

export interface TerminalBenchPreSolveProbeOptions {
  /** The sandbox mode the run itself uses; the probe runs only for `local`. */
  readonly sandboxMode?: string;
  readonly testTimeoutMs?: number;
  readonly env?: Record<string, string>;
  /** Explicit staging directory; a temp dir is created and removed when omitted. */
  readonly stagingRoot?: string;
}

/**
 * Run the task's validator against a copy of the workspace AS IT STANDS NOW,
 * before any agent work. A passing exit code means the workspace already
 * satisfies the task.
 *
 * The probe is skipped rather than guessed when it cannot be trusted: a task
 * with no validator, or a run whose sandbox is not the local filesystem (the
 * staging copy would not carry that sandbox's toolchain, so a failure there
 * would say nothing about the real workspace).
 */
export async function probeTerminalBenchPreSolvedWorkspace(
  task: TerminalBenchTask,
  options: TerminalBenchPreSolveProbeOptions = {}
): Promise<TerminalBenchPreSolveProbe> {
  if (!task.paths.runTests) {
    return { status: "skipped", reason: "Task has no run-tests.sh to probe with." };
  }
  const mode = options.sandboxMode ?? "local";
  if (mode !== "local") {
    return {
      status: "skipped",
      reason: `Pre-solve probe runs on the local filesystem; this run uses the "${mode}" sandbox.`
    };
  }

  const ownsStaging = options.stagingRoot === undefined;
  const stagingRoot = options.stagingRoot
    ?? (await mkdtemp(path.join(tmpdir(), `omega-tbench-freshness-${task.id}-`)));
  const startedAt = Date.now();
  try {
    await cp(task.taskDir, stagingRoot, { recursive: true, force: true });
    const runTestsRelative = relativeInsideTask(task.taskDir, task.paths.runTests);
    const testDir = task.paths.testsDir ? relativeInsideTask(task.taskDir, task.paths.testsDir) : "tests";
    // Benchmark runs keep the host environment.
    const result = await new LocalSandbox({ mode: "local", root: stagingRoot, inheritEnv: true }).run({
      command: "bash",
      args: [runTestsRelative],
      cwd: ".",
      timeoutMs: options.testTimeoutMs ?? Math.ceil((task.maxTestTimeoutSec ?? 180) * 1000),
      env: { TEST_DIR: testDir, ...(options.env ?? {}) }
    });
    const solved = result.exitCode === 0 && !result.timedOut;
    return {
      status: solved ? "pre_solved" : "not_solved",
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      durationMs: Date.now() - startedAt
    };
  } catch (error) {
    return {
      status: "error",
      reason: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - startedAt
    };
  } finally {
    if (ownsStaging) {
      await rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/** Fingerprint the workspace a benchmark run is about to use, or just used. */
export async function captureTerminalBenchWorkspaceFingerprint(
  task: TerminalBenchTask,
  sandbox: Sandbox
): Promise<TerminalBenchWorkspaceSnapshot | undefined> {
  try {
    return await createTerminalBenchWorkspaceSnapshot(task, sandbox);
  } catch {
    // A snapshot that cannot be taken is reported as absent, never as "unchanged".
    return undefined;
  }
}

export interface TerminalBenchWorkspaceFreshnessInput {
  readonly preRun?: TerminalBenchWorkspaceSnapshot | undefined;
  readonly postRun?: TerminalBenchWorkspaceSnapshot | undefined;
  readonly preSolve: TerminalBenchPreSolveProbe;
  readonly toolCalls: number;
  /** Absent when the run did not validate; then no pass exists to credit or refuse. */
  readonly validationPassed?: boolean | undefined;
}

/**
 * Decide whether this run's workspace was fresh, and whether a pass may be
 * credited to its agent. See the module comment for the two signals.
 */
export function evaluateTerminalBenchWorkspaceFreshness(
  input: TerminalBenchWorkspaceFreshnessInput
): TerminalBenchWorkspaceFreshness {
  const reasons: string[] = [];
  const workspaceMutated = input.preRun !== undefined && input.postRun !== undefined
    ? input.preRun.fingerprint !== input.postRun.fingerprint
    : undefined;

  if (input.preSolve.status === "pre_solved") {
    reasons.push("The task validator already passed against the starting workspace: the answer pre-existed this run.");
  }
  if (workspaceMutated === false && input.validationPassed === true) {
    reasons.push("The agent left the workspace byte-identical, so a passing validation was inherited, not earned.");
  }
  if (workspaceMutated === false && input.toolCalls === 0) {
    reasons.push("The agent performed no tool calls and changed nothing.");
  }

  const notFresh = input.preSolve.status === "pre_solved"
    || (workspaceMutated === false && input.validationPassed === true);
  if (notFresh) {
    return freshness({
      status: "workspace_not_fresh",
      credited: false,
      reasons,
      input,
      workspaceMutated
    });
  }

  const probeInconclusive = input.preSolve.status === "skipped" || input.preSolve.status === "error";
  if (probeInconclusive && workspaceMutated === undefined) {
    reasons.push("Neither the pre-solve probe nor a workspace fingerprint was available; freshness is unverified.");
    return freshness({ status: "unverified", credited: true, reasons, input, workspaceMutated });
  }
  if (probeInconclusive) {
    reasons.push(`Pre-solve probe ${input.preSolve.status}; freshness rests on the workspace fingerprint alone.`);
  }
  return freshness({ status: "fresh", credited: true, reasons, input, workspaceMutated });
}

/** Compact freshness block for a run receipt or manifest. */
export function summarizeTerminalBenchWorkspaceFreshness(
  freshnessRecord: TerminalBenchWorkspaceFreshness
): JsonObject {
  return {
    protocol: freshnessRecord.protocol,
    status: freshnessRecord.status,
    credited: freshnessRecord.credited,
    preSolve: freshnessRecord.preSolve.status,
    ...(freshnessRecord.workspaceMutated !== undefined ? { workspaceMutated: freshnessRecord.workspaceMutated } : {}),
    ...(freshnessRecord.preRunFingerprint !== undefined ? { preRunFingerprint: freshnessRecord.preRunFingerprint } : {}),
    ...(freshnessRecord.postRunFingerprint !== undefined ? { postRunFingerprint: freshnessRecord.postRunFingerprint } : {}),
    reasons: [...freshnessRecord.reasons]
  } as unknown as JsonObject;
}

// --- internals ---

function freshness(input: {
  readonly status: TerminalBenchWorkspaceFreshnessStatus;
  readonly credited: boolean;
  readonly reasons: readonly string[];
  readonly input: TerminalBenchWorkspaceFreshnessInput;
  readonly workspaceMutated: boolean | undefined;
}): TerminalBenchWorkspaceFreshness {
  return {
    protocol: OMEGA_BENCH_WORKSPACE_FRESHNESS_PROTOCOL,
    status: input.status,
    credited: input.credited,
    reasons: [...input.reasons],
    ...(input.input.preRun !== undefined
      ? { preRunFingerprint: input.input.preRun.fingerprint, preRunFileCount: input.input.preRun.fileCount }
      : {}),
    ...(input.input.postRun !== undefined
      ? { postRunFingerprint: input.input.postRun.fingerprint, postRunFileCount: input.input.postRun.fileCount }
      : {}),
    ...(input.workspaceMutated !== undefined ? { workspaceMutated: input.workspaceMutated } : {}),
    preSolve: input.input.preSolve,
    toolCalls: input.input.toolCalls,
    ...(input.input.validationPassed !== undefined ? { validationPassed: input.input.validationPassed } : {})
  };
}

function relativeInsideTask(root: string, target: string): string {
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`Path escapes Terminal-Bench task root: ${target}`);
  }
  return relative;
}
