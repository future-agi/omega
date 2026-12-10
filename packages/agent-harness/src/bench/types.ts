// The cross-benchmark contract: how ANY benchmark plugs the ONE composed harness agent in.
//
// One concern: types only. An adapter turns a bench's native task format into an `AgentTaskInput`
// (the pure agent contract in ../agent/contract.ts) and grades the `AgentTaskResult` into a
// `TaskScore`. The runner (runner.ts) is the only thing that touches both sides; adapters never
// import the agent implementation and the agent never imports adapters — so a new bench is one
// folder under adapters/ and zero changes anywhere else.

import type { AgentRunner, AgentTaskInput, AgentTaskResult } from "../agent/contract.js";

/** Where a bench sits on the diversity map (mirrors the benchlm.ai grouping we curate from). */
export type BenchCategory =
  | "smoke" // in-repo deterministic pipeline proof (not a public benchmark)
  | "agentic" // terminal / assistant / long-horizon tool workflows (TB2, GAIA, τ²)
  | "coding" // program synthesis + repo repair (LiveCodeBench, SWE-bench, HumanEval)
  | "tool-use" // function-calling fidelity (BFCL, MCP suites)
  | "web" // browsing / research (BrowseComp, WebArena)
  | "gui" // desktop / mobile GUI control (OSWorld, AndroidWorld)
  | "reasoning" // multi-step reasoning (ARC-AGI, BBH, MuSR)
  | "knowledge" // expert QA (GPQA, HLE, MMLU-Pro)
  | "math" // competition math (AIME, FrontierMath)
  | "instruction" // verifiable instruction following (IFEval, IFBench)
  | "long-context"; // context-window utilization (LongBench, MRCR)

/** What a bench needs from the host before it can actually run (the runner checks + reports). */
export type BenchRequirement = "docker" | "network" | "dataset" | "model-grader";

/** One task as the adapter lists it — enough for selection/reporting, cheap to enumerate. */
export interface BenchTaskDescriptor {
  /** Stable task id within the bench (this is the pass^k grouping key across trials). */
  readonly id: string;
  readonly title?: string;
  readonly tags?: readonly string[];
  /** Per-task timeout override; absent ⇒ the run config's timeout. */
  readonly timeoutMs?: number;
  /** Free-form descriptor payload the adapter's `prepare` may want back (kept opaque here). */
  readonly meta?: Readonly<Record<string, unknown>>;
}

/** The graded outcome of one attempt. `pass` is authoritative; `score` adds partial credit when the bench has it. */
export interface TaskScore {
  readonly pass: boolean;
  /** Optional graded value in [0,1] (defaults to pass ? 1 : 0 downstream when absent). */
  readonly score?: number;
  /** Which grader produced this (e.g. "tb2-reward-txt", "exact-match", "pytest"). Never a model name unless model-graded. */
  readonly grader: string;
  /** Short human-readable reason, REQUIRED on fails so failure-pattern analysis has substance. */
  readonly reason?: string;
  /** Grader-specific evidence (expected vs actual, test output tail, …). */
  readonly details?: Readonly<Record<string, unknown>>;
}

/**
 * One prepared attempt: the input to hand the agent, the grader closure bound to this attempt's
 * environment (workdir / container), and the cleanup that tears that environment down. Closure-based
 * so per-attempt state (a docker container id, a temp dir) never leaks into shared adapter state.
 */
export interface PreparedAttempt {
  readonly input: AgentTaskInput;
  /** Grade the finished attempt. MUST be honest: an ungradable result is a fail with a reason, never a guess. */
  score(result: AgentTaskResult): Promise<TaskScore>;
  /** Tear down attempt-scoped resources. Idempotent; the runner always calls it (finally). */
  cleanup?(): Promise<void>;
  /**
   * Attempt-scoped extra tools the agent needs for THIS bench (e.g. TB2's container-exec shell, a
   * toolcall bench's recording stubs). The runner passes them to the agent handle; absent ⇒ the
   * profile's default toolkit only.
   */
  readonly extraToolsHint?: "replace-shell-with-container" | "stub-tools-only" | undefined;
}

/** What the runner gives an adapter when preparing one attempt. */
export interface PrepareContext {
  /** Unique id of this whole bench run (directory-safe). */
  readonly runId: string;
  /** 0-based trial index for this task within the run. */
  readonly trialIndex: number;
  /** Absolute path the adapter may create the attempt workspace under (already exists). */
  readonly workdirRoot: string;
}

/** Options for listing tasks (subset selection happens here so adapters can lazy-load datasets). */
export interface ListTasksOptions {
  /** Only these task ids (exact match). Absent ⇒ all. */
  readonly taskIds?: readonly string[];
  /** Cap on number of tasks returned (applied after taskIds filtering, stable order). */
  readonly limit?: number;
  /** Adapter-specific dataset location (e.g. a JSONL path) when the bundled samples aren't enough. */
  readonly datasetPath?: string;
}

/**
 * A benchmark adapter — the ONLY thing a new bench implements. Stateless across attempts except
 * for dataset caching; all attempt state lives in the `PreparedAttempt` closure.
 */
export interface BenchAdapter {
  readonly id: string;
  readonly title: string;
  readonly category: BenchCategory;
  /** Host capabilities this bench needs; the runner pre-checks and reports missing ones as skips, not failures. */
  readonly requires: readonly BenchRequirement[];
  listTasks(options?: ListTasksOptions): Promise<readonly BenchTaskDescriptor[]>;
  prepare(task: BenchTaskDescriptor, ctx: PrepareContext): Promise<PreparedAttempt>;
  /**
   * Where `listTasks` reads its dataset when the run gives no `datasetPath` (an env override or a
   * default directory). A bench that `requires` "dataset" names it so the host probe can check it
   * exists; without it the dataset counts as missing.
   */
  datasetLocation?(options?: ListTasksOptions): string | undefined;
}

/** Configuration of one bench run (the CLI builds this). */
export interface BenchRunConfig {
  readonly benchId: string;
  /** Task subset (exact ids); absent ⇒ all tasks the adapter lists. */
  readonly taskIds?: readonly string[];
  /** Cap on tasks when taskIds absent. */
  readonly limit?: number;
  /** Trials per task (k for pass^k). Default 1. */
  readonly trials?: number;
  /** Harness profile id the agent was composed with (recorded for ablation comparison). */
  readonly profileId: string;
  /** Model spec recorded on the run (e.g. "vertex:gemini-3.5-flash" or "echo"). */
  readonly model: string;
  /** Per-task wall-clock timeout; the runner aborts the attempt's signal past it. Default 300_000. */
  readonly timeoutMs?: number;
  /** Where run artifacts (traces, records, scorecard, report) are written. */
  readonly outDir: string;
  /** Adapter dataset override, forwarded to listTasks. */
  readonly datasetPath?: string;
}

/** One finished attempt, as persisted (attempts.jsonl) and consumed by normalize/score/failure-patterns. */
export interface AttemptRecord {
  readonly runId: string;
  readonly benchId: string;
  readonly category: BenchCategory;
  readonly taskId: string;
  readonly trialIndex: number;
  readonly profileId: string;
  /** The run's `BenchRunConfig.society`: the society the agent's profile runs, on every attempt of a run that states one. */
  readonly society?: HarnessSocietyDeclaration;
  readonly model: string;
  /** The goal string handed to the agent (truncated by the runner) — the durable "what was asked". */
  readonly goal: string;
  readonly result: AgentTaskResult;
  readonly score: TaskScore;
  /** Relative path (within outDir) of this attempt's trace JSONL, when one was captured. */
  readonly traceFile?: string;
  /** Set when the attempt never ran (missing requirement, prepare error) — excluded from agent stats. */
  readonly infra?: { readonly skipped: boolean; readonly reason: string };
}

/** The full result of a bench run (run.json). */
export interface BenchRunResult {
  readonly runId: string;
  readonly config: BenchRunConfig;
  readonly startedAtMs: number;
  readonly endedAtMs: number;
  readonly attempts: readonly AttemptRecord[];
  /** Tasks skipped for infra reasons (missing docker/dataset), with reasons — never counted as failures. */
  readonly skipped: readonly { readonly taskId: string; readonly reason: string }[];
}

// NOTE: the agent contract types (AgentRunner/AgentTaskInput/AgentTaskResult) are deliberately NOT
// re-exported here — the root barrel exports both the agent and bench barrels, and a duplicate
// re-export would TS2308 on declaration emit. Import them from ../agent/contract.js directly.

// Type-only; imported here so the cited declarations above keep their line numbers.
import type { HarnessSocietyDeclaration } from "../agent/profiles.js";

/** `society`, merged into the `BenchRunConfig` declared above (declared here so the cited lines keep their numbers). */
export interface BenchRunConfig {
  /**
   * The society the agent's profile runs (`harnessSocietyDeclaration(profile)`), recorded in run.json and on every
   * attempt record, so two runs whose societies differ never look the same. `agent-harness bench run` sets it for a
   * society profile. Absent: the records state no society.
   */
  readonly society?: HarnessSocietyDeclaration;
}
