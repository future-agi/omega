// The cross-bench runner — one concern: drive tasks × trials of ONE bench through ONE AgentRunner.
//
// Ownership boundaries (kept strict so adapters stay small and honest):
//   - The RUNNER owns: task selection, the per-attempt timeout (AbortController), attempt workdirs,
//     persistence (attempts.jsonl + run.json), and infra-skip semantics (a missing requirement or a
//     prepare() crash is recorded as skipped — it is evidence about the HOST, not the agent).
//   - The ADAPTER owns: task loading, the AgentTaskInput, grading, and attempt-env teardown.
//   - The AGENT owns: everything between input and result (it must honor input.signal).
//
// Grading is authoritative even on timeout: the attempt's result goes to the adapter's grader, and a
// verifier that still passes counts as a pass (mirrors TB2's semantics where the verifier runs after
// the agent window). Failure-pattern analysis reads the canceled status separately.

import { mkdirSync, appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentRunner, AgentTaskResult } from "../agent/contract.js";
import type {
  AttemptRecord,
  BenchAdapter,
  BenchRequirement,
  BenchRunConfig,
  BenchRunResult,
  BenchTaskDescriptor,
  TaskScore
} from "./types.js";

const DEFAULT_TIMEOUT_MS = 300_000;
const MAX_NODE_TIMEOUT_MS = 2_147_483_647;

export interface RunBenchOptions {
  /**
   * Host capability probe (docker/network/dataset); `createHostRequirementProbe` builds the CLI's.
   * Absent ⇒ all requirements assumed satisfied.
   */
  readonly checkRequirement?: (req: BenchRequirement) => Promise<boolean>;
  /** Progress hook (CLI prints; tests observe). */
  readonly onAttempt?: (attempt: AttemptRecord) => void;
  /** Clock seam for tests. */
  readonly now?: () => number;
}

/** Run one bench end-to-end. Never throws for task-level problems — everything lands in the result. */
export async function runBench(
  adapter: BenchAdapter,
  agent: AgentRunner,
  config: BenchRunConfig,
  options: RunBenchOptions = {}
): Promise<BenchRunResult> {
  const now = options.now ?? Date.now;
  const startedAtMs = now();
  const runId = `${config.benchId}-${new Date(startedAtMs).toISOString().replace(/[:.]/g, "-")}`;
  const outDir = config.outDir;
  mkdirSync(outDir, { recursive: true });
  const attemptsPath = join(outDir, "attempts.jsonl");
  const attempts: AttemptRecord[] = [];
  const skipped: { taskId: string; reason: string }[] = [];

  // Host requirement pre-check: a bench the host cannot run is a SKIP report, not a zero score.
  const missing: BenchRequirement[] = [];
  for (const req of adapter.requires) {
    const ok = options.checkRequirement === undefined ? true : await options.checkRequirement(req);
    if (!ok) missing.push(req);
  }

  const listOptions = {
    ...(config.taskIds !== undefined ? { taskIds: config.taskIds } : {}),
    ...(config.limit !== undefined ? { limit: config.limit } : {}),
    ...(config.datasetPath !== undefined ? { datasetPath: config.datasetPath } : {})
  };

  if (missing.length > 0) {
    const reason = `missing host requirement: ${missing.join(", ")}`;
    // A missing dataset usually means the tasks cannot even be listed: skip the bench as a whole.
    const tasks = await adapter.listTasks(listOptions).catch(() => [{ id: adapter.id }]);
    for (const task of tasks) skipped.push({ taskId: task.id, reason });
    const endedAtMs = now();
    const result: BenchRunResult = { runId, config, startedAtMs, endedAtMs, attempts, skipped };
    writeFileSync(join(outDir, "run.json"), JSON.stringify(result, null, 2));
    return result;
  }

  const tasks = await adapter.listTasks(listOptions);
  const trials = config.trials ?? 1;
  for (const task of tasks) {
    for (let trialIndex = 0; trialIndex < trials; trialIndex += 1) {
      const attempt = await runAttempt(adapter, agent, config, task, { runId, trialIndex, outDir, now });
      if (attempt === undefined) {
        skipped.push({ taskId: task.id, reason: "prepare failed (infra)" });
        continue;
      }
      attempts.push(attempt);
      // Persist WITHOUT the in-memory transcript handle: the full transcript lives in the trace
      // JSONL; duplicating a whole RunOutput per line would bloat attempts.jsonl unusably.
      const { transcriptRef: _omit, ...persistableResult } = attempt.result;
      appendFileSync(attemptsPath, `${JSON.stringify({ ...attempt, result: persistableResult })}\n`);
      options.onAttempt?.(attempt);
    }
  }

  const endedAtMs = now();
  const result: BenchRunResult = { runId, config, startedAtMs, endedAtMs, attempts, skipped };
  writeFileSync(join(outDir, "run.json"), JSON.stringify(result, null, 2));
  return result;
}

interface AttemptContext {
  readonly runId: string;
  readonly trialIndex: number;
  readonly outDir: string;
  readonly now: () => number;
}

/** One attempt: prepare → run (timeout-owned) → grade → cleanup. Undefined = infra skip (prepare crashed). */
async function runAttempt(
  adapter: BenchAdapter,
  agent: AgentRunner,
  config: BenchRunConfig,
  task: BenchTaskDescriptor,
  ctx: AttemptContext
): Promise<AttemptRecord | undefined> {
  const workdirRoot = join(ctx.outDir, "work", `${sanitize(task.id)}-t${ctx.trialIndex}`);
  mkdirSync(workdirRoot, { recursive: true });
  const traceFile = join(ctx.outDir, "traces", `${sanitize(task.id)}-t${ctx.trialIndex}.jsonl`);
  mkdirSync(join(ctx.outDir, "traces"), { recursive: true });

  let prepared;
  try {
    prepared = await adapter.prepare(task, { runId: ctx.runId, trialIndex: ctx.trialIndex, workdirRoot });
  } catch (error) {
    // A prepare crash is a HOST/adapter problem — never scored against the agent.
    return undefined;
  }

  const timeoutMs = task.timeoutMs ?? config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = scheduleLongTimeout(
    () => controller.abort(new Error(`bench timeout after ${timeoutMs}ms`)),
    timeoutMs
  );

  let result: AgentTaskResult;
  const startedAtMs = ctx.now();
  try {
    result = await agent({
      ...prepared.input,
      signal: controller.signal,
      metadata: { ...(prepared.input.metadata ?? {}), traceFile, benchId: config.benchId, runId: ctx.runId }
    });
  } catch (error) {
    // The agent contract says runners resolve, not throw — but a throw must still become evidence.
    result = {
      taskId: prepared.input.taskId,
      status: "failed",
      output: "",
      turns: 0,
      toolCalls: 0,
      toolsUsed: [],
      toolFailures: 0,
      artifacts: [],
      startedAtMs,
      endedAtMs: ctx.now(),
      error: `agent threw: ${error instanceof Error ? error.message : String(error)}`
    };
  } finally {
    timer.clear();
  }

  let score: TaskScore;
  try {
    score = await prepared.score(result);
  } catch (error) {
    // Grader crash: an ungradable attempt is an honest fail with the grader error as the reason.
    score = {
      pass: false,
      grader: "grader-error",
      reason: `grader threw: ${error instanceof Error ? error.message : String(error)}`
    };
  } finally {
    try {
      await prepared.cleanup?.();
    } catch {
      // cleanup best-effort; never affects the score
    }
  }

  return {
    runId: ctx.runId,
    benchId: config.benchId,
    category: adapter.category,
    taskId: task.id,
    trialIndex: ctx.trialIndex,
    profileId: config.profileId, ...(config.society !== undefined ? { society: config.society } : {}), // BenchRunConfig.society
    model: config.model,
    goal: prepared.input.goal.length > 2_000 ? `${prepared.input.goal.slice(0, 2_000)}…[truncated]` : prepared.input.goal,
    result,
    score,
    traceFile
  };
}

function sanitize(id: string): string {
  return id.replace(/[^A-Za-z0-9_.-]/g, "_");
}

function scheduleLongTimeout(callback: () => void, delayMs: number): { clear(): void } {
  if (!Number.isSafeInteger(delayMs) || delayMs <= 0) {
    throw new RangeError(`bench timeout must be a positive safe integer, got ${String(delayMs)}.`);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let remainingMs = delayMs;
  let cleared = false;
  const arm = (): void => {
    const delay = Math.min(MAX_NODE_TIMEOUT_MS, remainingMs);
    timer = setTimeout(() => {
      remainingMs -= delay;
      if (!cleared && remainingMs > 0) arm();
      else if (!cleared) callback();
    }, delay);
  };
  arm();
  return {
    clear() {
      cleared = true;
      if (timer !== undefined) clearTimeout(timer);
    }
  };
}
