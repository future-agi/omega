/**
 * Quality-gated RSI evaluator (`omega-quality-gated-evaluator/v0`).
 *
 * The existing recursive-source-improvement loop adopts a candidate when `passes && fitness > prior`,
 * and its baseline evaluator set `fitness = passing/total` of a FIXED spec battery with `passes:true`
 * the instant a module loads. That is a gaming hole: a narrow implementation that nails the fixed
 * checks but throws on every edge case still beats a robust one, because the weak spec is the only
 * thing fitness measures. This evaluator closes the hole by composing four EXECUTED dimensions:
 *
 *   PARSE/SAFETY  — `loader(source)` inside try/catch; if it throws => {passes:false, fitness:0}.
 *   CORRECTNESS   — `spec(module) -> {passing,total}`; a HARD GATE: every check must pass.
 *   ROBUSTNESS    — each adversarial probe is INVOKED against the module; survival = no throw AND
 *                   (no invariant OR invariant holds). The dominant in-band quality multiplier.
 *   COMPLEXITY    — deterministic byte/brace-depth scan of the candidate's own source; a tiny
 *                   tiebreak that only separates candidates equal on (correctness, robustness).
 *
 * Canonical fitness:
 *   loaded=false        -> fitness=0,                                          passes=false
 *   correctness<1.0     -> fitness=0.5*correctness,                            passes=false
 *   correctness==1.0    -> fitness=0.5 + (0.5-eps)*robustness + eps*complexity, passes=(robustness>=floor)
 *     eps = complexityEpsilon (1e-3); robustness = survived/total; complexity = 0.5*size + 0.5*depth.
 *
 * Correctness is a gate (never a tradeable weighted term), so RSI cannot swap correctness for
 * robustness or smallness — dropping one spec check collapses a ~0.999 candidate below 0.5.
 * Once the spec is satisfied (flat 0.5), the only way to keep climbing is to get more robust.
 * Fully deterministic: no model calls, fuzz from a fixed battery, complexity from source bytes.
 * Fail-soft: it NEVER throws — any internal error degrades to {passes:false, fitness:0}.
 *
 * Bounded: every loader / spec / probe call (and a probe's Promise result) must settle within
 * `callTimeoutMs`, or it counts as a failure. A candidate that spins SYNCHRONOUSLY cannot be interrupted
 * in its own thread; `createWorkerIsolatedQualityGatedEvaluator` (`quality-gated-evaluator-worker.ts`)
 * terminates its worker at the deadline. Neither is a sandbox: a candidate runs with this process's
 * privileges (files, network, child processes, environment), so untrusted code needs an OS-level sandbox.
 */

import type { SourceEvaluationPort } from "./recursive-source-improvement.js";

export const OMEGA_QUALITY_GATED_EVALUATOR_PROTOCOL = "omega-quality-gated-evaluator/v0" as const;

/** Loads candidate source into a callable module. MUST throw on parse/runtime-load failure. */
export interface SourceLoaderPort {
  /** e.g. `(src) => { const f = eval("(" + src + ")"); return typeof f === "function" ? f() : f; }` */
  load(source: string): unknown | Promise<unknown>;
}

/** The fixed spec battery — same `{passing,total}` shape the baseline evaluators already produce. */
export interface SpecCheckPort {
  /** Runs the fixed spec checks against a loaded module. Should catch internally, but the evaluator
   *  also defends against throws/garbage. */
  run(module: unknown): { passing: number; total: number } | Promise<{ passing: number; total: number }>;
}

/** One adversarial/edge probe invoked against the loaded module under test. */
export interface FuzzProbe {
  readonly id: string;
  /** Calls the module under test with one adversarial input. Returns a value or throws. */
  invoke(module: unknown): unknown;
  /**
   * Optional invariant on the result (e.g. "is an array", "length <= input length").
   * Return `false` (or throw) to mark the probe inconsistent. Absent => "did not throw" is enough.
   */
  invariant?(output: unknown): boolean;
}

/** Auto-generates an adversarial/fuzz battery. PURE + DETERMINISTIC for a given seed. */
export interface FuzzGeneratorPort {
  /** Returns probe cases. Generation must be deterministic for a given seed (reproducible fitness). */
  generate(seed: number): readonly FuzzProbe[];
}

export interface QualityGateConfig {
  /** Correctness must equal this fraction to pass the gate. Default 1.0 (hard gate). */
  readonly correctnessGate?: number;
  /** Min robustness to be eligible for adoption. Default 0 (robustness only shapes fitness). */
  readonly robustnessFloor?: number;
  /** Deterministic fuzz seed. Default 0xC0FFEE. */
  readonly fuzzSeed?: number;
  /** Tie-break weight for complexity; tiny so it only separates equal (corr,robust) candidates. Default 1e-3. */
  readonly complexityEpsilon?: number;
  /** Reference source length for the complexity size score. Default 4000 chars. */
  readonly complexityReferenceChars?: number;
  /**
   * Deadline for each loader, spec and probe call, including a returned Promise settling. A call that
   * misses it counts as a throw. Default 30000 ms. Cannot interrupt a synchronous infinite loop.
   */
  readonly callTimeoutMs?: number;
}

export interface QualityGatedPorts {
  readonly loader: SourceLoaderPort;
  readonly spec: SpecCheckPort;
  readonly fuzz: FuzzGeneratorPort;
  readonly config?: QualityGateConfig;
}

/** Rich, inspectable breakdown — surfaced for lineage/debugging, a superset of the port result. */
export interface QualityEvaluation {
  readonly passes: boolean;
  readonly fitness: number;
  readonly correctness: number;
  readonly robustness: number;
  readonly complexity: number;
  readonly loaded: boolean;
  readonly specPassing: number;
  readonly specTotal: number;
  readonly fuzzSurvived: number;
  readonly fuzzTotal: number;
  /** Probe ids that threw or violated their invariant — surfaceable into a codegen status string. */
  readonly failedProbes: readonly string[];
  /** Set by the worker-isolated evaluator when it has no trusted result: the evaluation did not finish, or a message came
   * on a channel it takes no results from (`untrusted_channel`; `isolationReason` names the message). */
  readonly isolationFailure?: "timeout" | "worker_error" | "untrusted_channel";
  readonly isolationReason?: string;
}

const DEFAULT_CORRECTNESS_GATE = 1.0;
const DEFAULT_ROBUSTNESS_FLOOR = 0;
const DEFAULT_FUZZ_SEED = 0xc0ffee;
const DEFAULT_COMPLEXITY_EPSILON = 1e-3;
const DEFAULT_COMPLEXITY_REFERENCE_CHARS = 4000;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const BASE = 0.5;

class CallTimeoutError extends Error {}

/** Await `value` (sync or async), rejecting with `CallTimeoutError` once `ms` elapse. */
async function withDeadline<T>(value: T | Promise<T>, ms: number): Promise<T> {
  if (!(value instanceof Promise) && (value === null || typeof (value as { then?: unknown })?.then !== "function")) {
    return value;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve(value),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CallTimeoutError(`call exceeded ${ms} ms`)), ms);
      })
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function clamp01(value: number): number {
  if (Number.isNaN(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/**
 * Deterministic complexity score from the candidate's own bytes. 1 = small & flat, 0 = huge / deeply
 * nested. Only ever moves the `complexityEpsilon` tiebreak, so precision is non-critical; it is a
 * plain left-to-right brace/bracket/paren depth scan plus a length-vs-reference size score.
 */
export function complexityScore(source: string, referenceChars: number): number {
  const ref = referenceChars > 0 ? referenceChars : DEFAULT_COMPLEXITY_REFERENCE_CHARS;
  const sizeScore = clamp01(1 - source.length / (2 * ref));

  let depth = 0;
  let maxDepth = 0;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{" || ch === "[" || ch === "(") {
      depth += 1;
      if (depth > maxDepth) maxDepth = depth;
    } else if (ch === "}" || ch === "]" || ch === ")") {
      if (depth > 0) depth -= 1;
    }
  }
  const depthScore = clamp01(1 - maxDepth / 12);
  return 0.5 * sizeScore + 0.5 * depthScore;
}

export function emptyQualityFailure(): QualityEvaluation {
  return {
    passes: false,
    fitness: 0,
    correctness: 0,
    robustness: 0,
    complexity: 0,
    loaded: false,
    specPassing: 0,
    specTotal: 0,
    fuzzSurvived: 0,
    fuzzTotal: 0,
    failedProbes: []
  };
}

/**
 * Build a quality-gated `SourceEvaluationPort`. The function returns a real port (drops straight into
 * `improveOwnSource` / `recursivelySelfImprove` with no changes to the self-improvement engine) plus an
 * `evaluateDetailed` superset for lineage logging. Never throws.
 */
export function createQualityGatedEvaluator(
  ports: QualityGatedPorts
): SourceEvaluationPort & { evaluateDetailed(source: string): Promise<QualityEvaluation> } {
  const cfg = ports.config ?? {};
  const correctnessGate = cfg.correctnessGate ?? DEFAULT_CORRECTNESS_GATE;
  const robustnessFloor = cfg.robustnessFloor ?? DEFAULT_ROBUSTNESS_FLOOR;
  const fuzzSeed = cfg.fuzzSeed ?? DEFAULT_FUZZ_SEED;
  const epsilon = cfg.complexityEpsilon ?? DEFAULT_COMPLEXITY_EPSILON;
  const referenceChars = cfg.complexityReferenceChars ?? DEFAULT_COMPLEXITY_REFERENCE_CHARS;
  const robustSpan = BASE - epsilon;
  const callTimeoutMs = cfg.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;

  async function evaluateDetailed(source: string): Promise<QualityEvaluation> {
    // --- PARSE / SAFETY: hard pre-gate. ---
    let loadedModule: unknown;
    try {
      loadedModule = await withDeadline(ports.loader.load(source), callTimeoutMs);
    } catch {
      return emptyQualityFailure();
    }

    // --- CORRECTNESS: hard gate. ---
    let specPassing = 0;
    let specTotal = 0;
    try {
      const result = await withDeadline(ports.spec.run(loadedModule), callTimeoutMs);
      const passing = Number(result?.passing);
      const total = Number(result?.total);
      specPassing = Number.isFinite(passing) && passing >= 0 ? passing : 0;
      specTotal = Number.isFinite(total) && total >= 0 ? total : 0;
    } catch {
      // A spec battery that throws is treated as zero correctness, not a crash.
      specPassing = 0;
      specTotal = 0;
    }
    if (specPassing > specTotal) specPassing = specTotal;
    const correctness = specTotal > 0 ? specPassing / specTotal : 0;
    const correct = correctness >= correctnessGate;

    // --- ADVERSARIAL ROBUSTNESS: only computed once correctness gate is met (it shapes the band). ---
    let probes: readonly FuzzProbe[] = [];
    try {
      probes = ports.fuzz.generate(fuzzSeed) ?? [];
    } catch {
      probes = [];
    }
    const fuzzTotal = probes.length;
    let fuzzSurvived = 0;
    const failedProbes: string[] = [];
    for (const probe of probes) {
      let survived = false;
      try {
        const output = await withDeadline(probe.invoke(loadedModule), callTimeoutMs);
        survived = probe.invariant ? (await withDeadline(probe.invariant(output), callTimeoutMs)) === true : true;
      } catch {
        survived = false;
      }
      if (survived) fuzzSurvived += 1;
      else failedProbes.push(probe.id);
    }
    const robustness = fuzzTotal > 0 ? fuzzSurvived / fuzzTotal : 1;

    // --- COMPLEXITY: deterministic byte scan, sub-probe-resolution tiebreak. ---
    const complexity = complexityScore(source, referenceChars);

    // --- COMPOSITE FITNESS. ---
    if (!correct) {
      // Partial credit drives RSI toward correctness, but never adopts (passes:false, fitness < 0.5).
      return {
        passes: false,
        fitness: BASE * correctness,
        correctness,
        robustness,
        complexity,
        loaded: true,
        specPassing,
        specTotal,
        fuzzSurvived,
        fuzzTotal,
        failedProbes
      };
    }

    const fitness = BASE + robustSpan * robustness + epsilon * complexity;
    return {
      passes: robustness >= robustnessFloor,
      fitness,
      correctness,
      robustness,
      complexity,
      loaded: true,
      specPassing,
      specTotal,
      fuzzSurvived,
      fuzzTotal,
      failedProbes
    };
  }

  return {
    async evaluate(source: string): Promise<{ passes: boolean; fitness: number }> {
      const detailed = await evaluateDetailed(source);
      return { passes: detailed.passes, fitness: detailed.fitness };
    },
    evaluateDetailed
  };
}
