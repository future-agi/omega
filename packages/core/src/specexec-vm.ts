/**
 * @module specexec-vm
 *
 * SpecExec-VM: Out-of-Order Speculative Execution Engine for Omega.
 *
 * Implements two core hardware-inspired primitives adapted for agentic tool execution:
 * 1. {@link SpeculativeDependencyGraph}: Tomasulo-style read/write-set hazard detector
 *    (RAW true dependence, WAR anti-dependence, WAW output dependence, and fail-closed
 *    irreversible-effect barriers) with hierarchical resource-path overlap semantics,
 *    topological wave scheduling, and Reorder-Buffer (ROB) in-order commit tracking.
 * 2. {@link BetaBinomialSpeculator}: Online conjugate Beta-Binomial Bayesian predictor
 *    and expected-value speculation gate deciding to speculate iff:
 *      `E[p] * (lambda * T_exec) > c_spec + (1 - E[p]) * c_fork`
 *    while unconditionally forbidding speculation on `irreversible` effects.
 */

import { createHash } from "node:crypto";
import path from "node:path";
import { canonicalJson } from "./canonical-json.js";

// ---------------------------------------------------------------------------
// 1. Types & Resource-Overlap Algebra
// ---------------------------------------------------------------------------

/** Algebraic effect classification shared with PCAE for speculation safety. */
export type SpeculativeEffectClass = "pure" | "idempotent" | "reversible" | "irreversible";

/** One scheduled or predicted tool operation in the SpecExec-VM instruction window. */
export interface SpeculativeToolOp {
  readonly id: string;
  readonly toolName: string;
  readonly args: Readonly<Record<string, unknown>>;
  /** Resources read by this operation (file paths, URI prefixes, DB table keys, etc.). */
  readonly readSet: readonly string[];
  /** Resources mutated by this operation. */
  readonly writeSet: readonly string[];
  /** Effect class. Default `"reversible"`. `"irreversible"` ops NEVER execute speculatively. */
  readonly effectClass?: SpeculativeEffectClass;
  /** Estimated execution duration in milliseconds (for critical-path & EV gating). */
  readonly estimatedExecMs?: number;
  /** Optional prediction key for Beta-Binomial calibration (defaults to `toolName`). */
  readonly predictionKey?: string;
}

export type DependencyHazardKind = "RAW" | "WAR" | "WAW" | "IRREVERSIBLE_BARRIER";

export interface DependencyHazard {
  readonly kind: DependencyHazardKind;
  /** Earlier operation ID in program order. */
  readonly fromId: string;
  /** Later operation ID in program order. */
  readonly toId: string;
  /** Overlapping normalized resource keys (empty for global irreversible barriers). */
  readonly resources: readonly string[];
}

export interface SpeculativeWave {
  readonly waveIndex: number;
  readonly opIds: readonly string[];
  readonly maxEstimatedMs: number;
}

export interface SpeculativeSchedule {
  readonly ops: readonly SpeculativeToolOp[];
  readonly hazards: readonly DependencyHazard[];
  readonly waves: readonly SpeculativeWave[];
  readonly sequentialEstimatedMs: number;
  readonly criticalPathEstimatedMs: number;
  readonly theoreticalSpeedup: number;
}

/**
 * Normalize a resource identifier so hierarchical path comparisons are canonical.
 * Resolves `.` and `..` path aliases via `path.posix.normalize` for both filesystem
 * paths and URI keys (e.g. `/workspace/sub/../a.ts` -> `/workspace/a.ts`).
 */
export function normalizeResourceKey(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed === "*") return "*";
  // Preserve scheme://authority while normalizing path segments
  const schemeIdx = trimmed.indexOf("://");
  if (schemeIdx >= 0) {
    const scheme = trimmed.slice(0, schemeIdx + 3);
    const rest = trimmed.slice(schemeIdx + 3);
    const slashIdx = rest.indexOf("/");
    if (slashIdx < 0) return `${scheme}${rest}`;
    const authority = rest.slice(0, slashIdx);
    const normPath = path.posix.normalize(rest.slice(slashIdx)).replace(/\/+$/u, "");
    return `${scheme}${authority}${normPath}`;
  }
  const normalized = path.posix.normalize(trimmed.replace(/\\/gu, "/"));
  if (normalized === "." || normalized === "") return ".";
  return normalized.length > 1 && normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
}

function hasGlobWildcard(key: string): boolean {
  return key.includes("*") || key.includes("?");
}

function globLiteralPrefix(pattern: string): string {
  const firstWild = pattern.search(/[*?]/u);
  if (firstWild < 0) return pattern;
  const before = pattern.slice(0, firstWild);
  const lastSlash = before.lastIndexOf("/");
  if (lastSlash < 0) return "";
  return lastSlash === 0 ? "/" : before.slice(0, lastSlash);
}

function resourceGlobToRegExp(pattern: string): RegExp {
  let out = "^";
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        i += 1;
        if (pattern[i + 1] === "/") {
          i += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else if (".+^${}()|[]\\".includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  out += "$";
  return new RegExp(out);
}

function pathPrefixOverlaps(a: string, b: string): boolean {
  if (a === "" || b === "" || a === "/" || b === "/") return true;
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Determine whether two resource keys can alias or hierarchically overlap.
 *
 * Rules:
 * - `"*"` overlaps every resource.
 * - Exact canonical equality overlaps (including `/workspace/sub/../a.ts` vs `/workspace/a.ts`).
 * - Parent directory prefix overlaps any descendant (`/a/b` overlaps `/a/b/c.ts`).
 * - Glob patterns (`*`, `**`, `?`, e.g. `/workspace/*.ts`, `/workspace/**`) match concrete paths
 *   and conservatively fail closed when two glob prefixes overlap.
 */
export function resourcesOverlap(aRaw: string, bRaw: string): boolean {
  const a = normalizeResourceKey(aRaw);
  const b = normalizeResourceKey(bRaw);
  if (a === "*" || b === "*") return true;
  if (a === b) return true;

  const aGlob = hasGlobWildcard(a);
  const bGlob = hasGlobWildcard(b);

  if (!aGlob && !bGlob) {
    return pathPrefixOverlaps(a, b);
  }
  if (aGlob && !bGlob) {
    if (resourceGlobToRegExp(a).test(b)) return true;
    const aPrefix = globLiteralPrefix(a);
    // A concrete parent directory (e.g. `/workspace`) overlaps a glob inside it (`/workspace/*.ts`).
    if (aPrefix === "" || b === aPrefix || aPrefix.startsWith(`${b}/`)) return true;
    return false;
  }
  if (!aGlob && bGlob) {
    if (resourceGlobToRegExp(b).test(a)) return true;
    const bPrefix = globLiteralPrefix(b);
    if (bPrefix === "" || a === bPrefix || bPrefix.startsWith(`${a}/`)) return true;
    return false;
  }
  // Both are globs: fail closed if their literal directory prefixes overlap.
  return pathPrefixOverlaps(globLiteralPrefix(a), globLiteralPrefix(b));
}

/** Find all overlapping resource pairs between two sets (deduplicated, sorted). */
export function overlappingResources(setA: readonly string[], setB: readonly string[]): readonly string[] {
  if (setA.length === 0 || setB.length === 0) return [];
  const hits = new Set<string>();
  for (const a of setA) {
    for (const b of setB) {
      if (resourcesOverlap(a, b)) {
        const na = normalizeResourceKey(a);
        const nb = normalizeResourceKey(b);
        hits.add(na.length >= nb.length ? na : nb);
      }
    }
  }
  return [...hits].sort();
}

/** Deterministic SHA-256 invocation signature for verifying speculation hit/miss exactness. */
export function computeSpeculativeOpDigest(toolName: string, args: Readonly<Record<string, unknown>>): string {
  return createHash("sha256")
    .update(`${toolName}\n${canonicalJson(args)}`, "utf8")
    .digest("hex");
}

// ---------------------------------------------------------------------------
// 2. Tomasulo-Style Read/Write-Set Dependency Graph
// ---------------------------------------------------------------------------

export interface DependencyGraphOptions {
  /**
   * When true (default), WAR anti-dependencies can execute concurrently because CoW snapshots
   * provide register-renaming isolation for later writers while earlier readers inspect the base state.
   */
  readonly cowRenamingEnabled?: boolean;
}

/**
 * Tomasulo-style dependency graph for out-of-order speculative tool execution.
 *
 * Tracks program order, computes exact RAW/WAR/WAW hazards and irreversible barriers,
 * schedules maximal parallel waves, and answers reservation-station readiness queries.
 */
export class SpeculativeDependencyGraph {
  private readonly ops: SpeculativeToolOp[] = [];
  private readonly opById = new Map<string, SpeculativeToolOp>();
  private readonly indexById = new Map<string, number>();
  private readonly cowRenamingEnabled: boolean;
  private cachedHazards: readonly DependencyHazard[] | undefined;

  constructor(initialOps: readonly SpeculativeToolOp[] = [], options: DependencyGraphOptions = {}) {
    this.cowRenamingEnabled = options.cowRenamingEnabled ?? true;
    for (const op of initialOps) {
      this.addOperation(op);
    }
  }

  /** Append one operation in program order. Rejects duplicate IDs. */
  addOperation(op: SpeculativeToolOp): void {
    if (!op.id || op.id.trim().length === 0) {
      throw new Error("SpeculativeDependencyGraph: operation id must be non-empty.");
    }
    if (this.opById.has(op.id)) {
      throw new Error(`SpeculativeDependencyGraph: duplicate operation id '${op.id}'.`);
    }
    const normalized: SpeculativeToolOp = Object.freeze({
      ...op,
      readSet: Object.freeze(op.readSet.map(normalizeResourceKey)),
      writeSet: Object.freeze(op.writeSet.map(normalizeResourceKey)),
      effectClass: op.effectClass ?? "reversible",
      estimatedExecMs: Math.max(0, op.estimatedExecMs ?? 1)
    });
    const idx = this.ops.length;
    this.ops.push(normalized);
    this.opById.set(normalized.id, normalized);
    this.indexById.set(normalized.id, idx);
    this.cachedHazards = undefined;
  }

  getOperation(id: string): SpeculativeToolOp | undefined {
    return this.opById.get(id);
  }

  getOperations(): readonly SpeculativeToolOp[] {
    return this.ops;
  }

  /** Compute all pairwise hazards in program order (cached until graph mutates). */
  computeHazards(): readonly DependencyHazard[] {
    if (this.cachedHazards !== undefined) return this.cachedHazards;
    const hazards: DependencyHazard[] = [];

    for (let i = 0; i < this.ops.length; i += 1) {
      const earlier = this.ops[i]!;
      for (let j = i + 1; j < this.ops.length; j += 1) {
        const later = this.ops[j]!;

        // Irreversible ops form a strict fence with every prior and subsequent op.
        if (later.effectClass === "irreversible" || earlier.effectClass === "irreversible") {
          hazards.push(
            Object.freeze({
              kind: "IRREVERSIBLE_BARRIER",
              fromId: earlier.id,
              toId: later.id,
              resources: Object.freeze([])
            })
          );
          continue;
        }

        // RAW: later reads what earlier writes (true data dependence)
        const rawOverlap = overlappingResources(earlier.writeSet, later.readSet);
        if (rawOverlap.length > 0) {
          hazards.push(
            Object.freeze({
              kind: "RAW",
              fromId: earlier.id,
              toId: later.id,
              resources: Object.freeze(rawOverlap)
            })
          );
        }

        // WAW: later writes what earlier writes (output dependence)
        const wawOverlap = overlappingResources(earlier.writeSet, later.writeSet);
        if (wawOverlap.length > 0) {
          hazards.push(
            Object.freeze({
              kind: "WAW",
              fromId: earlier.id,
              toId: later.id,
              resources: Object.freeze(wawOverlap)
            })
          );
        }

        // WAR: later writes what earlier reads (anti-dependence; CoW-renameable during speculative exec)
        const warOverlap = overlappingResources(earlier.readSet, later.writeSet);
        if (warOverlap.length > 0) {
          hazards.push(
            Object.freeze({
              kind: "WAR",
              fromId: earlier.id,
              toId: later.id,
              resources: Object.freeze(warOverlap)
            })
          );
        }
      }
    }

    this.cachedHazards = Object.freeze(hazards);
    return this.cachedHazards;
  }

  /**
   * Return the IDs of all operations that MUST finish before `opId` can execute.
   * When `cowRenamingEnabled` is true, WAR hazards are NOT execution blockers (CoW isolates writes)
   * though in-order ROB commit still applies mutations in program order.
   */
  blockingDependencies(opId: string): readonly string[] {
    if (!this.opById.has(opId)) {
      throw new Error(`SpeculativeDependencyGraph: unknown operation id '${opId}'.`);
    }
    const deps = new Set<string>();
    for (const h of this.computeHazards()) {
      if (h.toId !== opId) continue;
      if (h.kind === "WAR" && this.cowRenamingEnabled) continue;
      deps.add(h.fromId);
    }
    return [...deps];
  }

  /**
   * Tomasulo reservation-station readiness check: can `opId` launch speculatively right now?
   *
   * - Irreversible operations are NEVER runnable speculatively while any earlier operation is uncommitted.
   * - Any RAW, WAW, or IRREVERSIBLE_BARRIER predecessor must already be in `committedIds`.
   * - If `cowRenamingEnabled` is false, WAR predecessors must also be in `committedIds`.
   */
  canExecuteSpeculatively(opId: string, committedIds: ReadonlySet<string>): boolean {
    const op = this.opById.get(opId);
    if (op === undefined) return false;
    if (op.effectClass === "irreversible") {
      // Must wait for every earlier op in program order to commit first.
      const idx = this.indexById.get(opId)!;
      for (let i = 0; i < idx; i += 1) {
        if (!committedIds.has(this.ops[i]!.id)) return false;
      }
      return true;
    }
    for (const depId of this.blockingDependencies(opId)) {
      if (!committedIds.has(depId)) return false;
    }
    return true;
  }

  /**
   * Compute maximal concurrent execution waves via earliest-start topological leveling
   * along with critical-path latency and theoretical speedup.
   */
  buildSchedule(): SpeculativeSchedule {
    const hazards = this.computeHazards();
    const waveLevel = new Map<string, number>();
    const earliestFinish = new Map<string, number>();

    for (const op of this.ops) {
      const deps = this.blockingDependencies(op.id);
      let level = 0;
      let startMs = 0;
      for (const depId of deps) {
        const depLevel = waveLevel.get(depId) ?? 0;
        if (depLevel + 1 > level) level = depLevel + 1;
        const depFinish = earliestFinish.get(depId) ?? 0;
        if (depFinish > startMs) startMs = depFinish;
      }
      waveLevel.set(op.id, level);
      earliestFinish.set(op.id, startMs + (op.estimatedExecMs ?? 1));
    }

    const grouped = new Map<number, SpeculativeToolOp[]>();
    for (const op of this.ops) {
      const lvl = waveLevel.get(op.id) ?? 0;
      let bucket = grouped.get(lvl);
      if (bucket === undefined) {
        bucket = [];
        grouped.set(lvl, bucket);
      }
      bucket.push(op);
    }

    const waveIndices = [...grouped.keys()].sort((a, b) => a - b);
    const waves: SpeculativeWave[] = waveIndices.map((waveIndex) => {
      const members = grouped.get(waveIndex)!;
      const maxEstimatedMs = members.reduce((m, o) => Math.max(m, o.estimatedExecMs ?? 1), 0);
      return Object.freeze({
        waveIndex,
        opIds: Object.freeze(members.map((o) => o.id)),
        maxEstimatedMs
      });
    });

    const sequentialEstimatedMs = this.ops.reduce((sum, o) => sum + (o.estimatedExecMs ?? 1), 0);
    const criticalPathEstimatedMs = [...earliestFinish.values()].reduce((m, v) => Math.max(m, v), 0);
    const theoreticalSpeedup =
      criticalPathEstimatedMs > 0 ? Math.round((sequentialEstimatedMs / criticalPathEstimatedMs) * 1000) / 1000 : 1;

    return Object.freeze({
      ops: Object.freeze([...this.ops]),
      hazards,
      waves: Object.freeze(waves),
      sequentialEstimatedMs,
      criticalPathEstimatedMs,
      theoreticalSpeedup
    });
  }
}

// ---------------------------------------------------------------------------
// 3. Bayesian Beta-Binomial Expected-Value Speculation Gate
// ---------------------------------------------------------------------------

export interface BetaBinomialPrior {
  /** Prior pseudo-hits `alpha_0 > 0` (default `2`). */
  readonly alpha0?: number;
  /** Prior pseudo-misses `beta_0 > 0` (default `2`). */
  readonly beta0?: number;
  /** Optional exponential forgetting factor in `(0, 1]` for non-stationary workloads (default `1`). */
  readonly decay?: number;
}

export interface SpeculationDecisionInput {
  /** Prediction context key (e.g. `"read_file->run_tests"` or tool name). */
  readonly key: string;
  /** Effect class of the candidate speculative action. Irreversible is ALWAYS rejected. */
  readonly effectClass: SpeculativeEffectClass;
  /** Value of wall-clock latency saved per unit time (`lambda >= 0`). */
  readonly lambda: number;
  /** Expected tool execution time saved on hit (`T_exec >= 0`, e.g., ms or s matching `lambda`). */
  readonly tExec: number;
  /** Direct compute/token cost of launching the speculative branch (`c_spec >= 0`). */
  readonly cSpec: number;
  /** Expected CoW fork + discard overhead cost incurred on miss (`c_fork >= 0`). */
  readonly cFork: number;
}

export interface SpeculationDecision {
  readonly key: string;
  readonly speculate: boolean;
  readonly reason: "ev_positive" | "ev_non_positive" | "irreversible_forbidden";
  readonly expectedHitProb: number;
  readonly posteriorAlpha: number;
  readonly posteriorBeta: number;
  readonly expectedLatencyBenefit: number;
  readonly expectedCost: number;
  readonly netExpectedValue: number;
}

export interface BetaPosteriorSnapshot {
  readonly key: string;
  readonly alpha: number;
  readonly beta: number;
  readonly mean: number;
  readonly variance: number;
  readonly observations: number;
  readonly hits: number;
  readonly misses: number;
}

interface PosteriorState {
  alpha: number;
  beta: number;
  hits: number;
  misses: number;
}

/**
 * Bayesian Beta-Binomial Speculation Gate.
 *
 * Speculates iff:
 *   `E[p] * (lambda * T_exec) > c_spec + (1 - E[p]) * c_fork`
 * AND `effectClass !== "irreversible"`.
 *
 * Where `E[p] = alpha / (alpha + beta)` is the conjugate Beta posterior predictive mean
 * updated online from observed speculation hits and misses.
 */
export class BetaBinomialSpeculator {
  private readonly alpha0: number;
  private readonly beta0: number;
  private readonly decay: number;
  private readonly posteriors = new Map<string, PosteriorState>();
  private totalDecisions = 0;
  private totalSpeculated = 0;
  private totalHits = 0;
  private totalMisses = 0;

  constructor(prior: BetaBinomialPrior = {}) {
    this.alpha0 = prior.alpha0 !== undefined && prior.alpha0 > 0 ? prior.alpha0 : 2;
    this.beta0 = prior.beta0 !== undefined && prior.beta0 > 0 ? prior.beta0 : 2;
    this.decay = prior.decay !== undefined && prior.decay > 0 && prior.decay <= 1 ? prior.decay : 1;
  }

  private getOrCreate(key: string): PosteriorState {
    let state = this.posteriors.get(key);
    if (state === undefined) {
      state = { alpha: this.alpha0, beta: this.beta0, hits: 0, misses: 0 };
      this.posteriors.set(key, state);
    }
    return state;
  }

  /** Posterior predictive probability `E[p] = alpha / (alpha + beta)`. */
  expectedHitProbability(key: string): number {
    const s = this.getOrCreate(key);
    return s.alpha / (s.alpha + s.beta);
  }

  /** Evaluate the exact expected-value speculation gate for one candidate operation. */
  decide(input: SpeculationDecisionInput): SpeculationDecision {
    this.totalDecisions += 1;
    const s = this.getOrCreate(input.key);
    const p = s.alpha / (s.alpha + s.beta);
    const benefit = p * (Math.max(0, input.lambda) * Math.max(0, input.tExec));
    const cost = Math.max(0, input.cSpec) + (1 - p) * Math.max(0, input.cFork);
    const netEv = benefit - cost;

    if (input.effectClass === "irreversible") {
      return Object.freeze({
        key: input.key,
        speculate: false,
        reason: "irreversible_forbidden",
        expectedHitProb: p,
        posteriorAlpha: s.alpha,
        posteriorBeta: s.beta,
        expectedLatencyBenefit: benefit,
        expectedCost: cost,
        netExpectedValue: netEv
      });
    }

    const speculate = benefit > cost;
    if (speculate) this.totalSpeculated += 1;
    return Object.freeze({
      key: input.key,
      speculate,
      reason: speculate ? "ev_positive" : "ev_non_positive",
      expectedHitProb: p,
      posteriorAlpha: s.alpha,
      posteriorBeta: s.beta,
      expectedLatencyBenefit: benefit,
      expectedCost: cost,
      netExpectedValue: netEv
    });
  }

  /** Update the conjugate Beta posterior with a realized speculation hit or miss. */
  observe(key: string, hit: boolean): BetaPosteriorSnapshot {
    const s = this.getOrCreate(key);
    if (this.decay < 1) {
      // Exponentially discount effective sample size toward prior
      s.alpha = this.alpha0 + (s.alpha - this.alpha0) * this.decay;
      s.beta = this.beta0 + (s.beta - this.beta0) * this.decay;
    }
    if (hit) {
      s.alpha += 1;
      s.hits += 1;
      this.totalHits += 1;
    } else {
      s.beta += 1;
      s.misses += 1;
      this.totalMisses += 1;
    }
    return this.snapshot(key);
  }

  snapshot(key: string): BetaPosteriorSnapshot {
    const s = this.getOrCreate(key);
    const denom = s.alpha + s.beta;
    const mean = s.alpha / denom;
    const variance = (s.alpha * s.beta) / (denom * denom * (denom + 1));
    return Object.freeze({
      key,
      alpha: s.alpha,
      beta: s.beta,
      mean,
      variance,
      observations: s.hits + s.misses,
      hits: s.hits,
      misses: s.misses
    });
  }

  stats(): {
    readonly totalDecisions: number;
    readonly totalSpeculated: number;
    readonly totalHits: number;
    readonly totalMisses: number;
    readonly realizedHitRate: number;
  } {
    const obs = this.totalHits + this.totalMisses;
    return Object.freeze({
      totalDecisions: this.totalDecisions,
      totalSpeculated: this.totalSpeculated,
      totalHits: this.totalHits,
      totalMisses: this.totalMisses,
      realizedHitRate: obs > 0 ? this.totalHits / obs : 0
    });
  }
}

// ---------------------------------------------------------------------------
// 4. Generic CoW Branch Interface & SpecExec-VM Reorder-Buffer Coordinator
// ---------------------------------------------------------------------------

/** Abstract Copy-on-Write branch handle used by {@link SpecExecVmCoordinator}. */
export interface SpeculativeCoWBranch<TResult = unknown> {
  readonly branchId: string;
  readonly opId: string;
  readonly opDigest: string;
  readonly baseStateDigest: string;
  readonly resultPromise: Promise<TResult>;
  readonly startedAtHrNs: bigint;
  /** Atomically commit this branch's CoW mutations to the canonical state. Returns new state digest. */
  commit(): Promise<{ readonly committedStateDigest: string; readonly commitLatencyMs: number }>;
  /** Discard all CoW mutations without mutating canonical state. Must leave zero dirty leaks. */
  discard(): Promise<{ readonly discardLatencyMs: number }>;
}

/** Provider seam implemented by CoW runners (e.g. `SpeculativeCoWForkRunner`). */
export interface SpeculativeBranchFactory<TResult = unknown> {
  currentStateDigest(): string;
  launchBranch(op: SpeculativeToolOp): Promise<SpeculativeCoWBranch<TResult>>;
  executeDirect(op: SpeculativeToolOp): Promise<{ readonly result: TResult; readonly stateDigest: string }>;
}

export interface SpecExecStepVerification<TResult = unknown> {
  readonly opId: string;
  readonly mode: "speculative_hit" | "speculative_miss_fallback" | "direct";
  readonly result: TResult;
  readonly committedStateDigest: string;
  readonly discardLatencyMs?: number;
}

/**
 * Reorder-Buffer (ROB) SpecExec-VM coordinator that overlaps speculative CoW execution
 * across independent operations and commits results strictly in program order.
 */
export class SpecExecVmCoordinator<TResult = unknown> {
  private readonly inflight = new Map<string, SpeculativeCoWBranch<TResult>>();
  private readonly branchLaunchSeq = new Map<string, number>();
  private readonly committedIds = new Set<string>();
  private readonly mutationLog: { readonly seq: number; readonly writeSet: readonly string[] }[] = [];
  private commitSeq = 0;
  private lastKnownDigest: string | undefined;
  private hits = 0;
  private misses = 0;
  private discardLatenciesMs: number[] = [];

  constructor(
    private readonly speculator: BetaBinomialSpeculator,
    private readonly factory: SpeculativeBranchFactory<TResult>,
    private readonly evParams: {
      readonly lambda: number;
      readonly cSpec: number;
      readonly cFork: number;
    } = { lambda: 1, cSpec: 2, cFork: 1 }
  ) {
    this.lastKnownDigest = factory.currentStateDigest();
  }

  /**
   * Launch speculative CoW branches for every ready operation in `graph` whose
   * Beta-Binomial expected value is positive.
   */
  async prefetchReady(graph: SpeculativeDependencyGraph): Promise<readonly string[]> {
    const launched: string[] = [];
    for (const op of graph.getOperations()) {
      if (this.committedIds.has(op.id) || this.inflight.has(op.id)) continue;
      if (!graph.canExecuteSpeculatively(op.id, this.committedIds)) continue;
      const decision = this.speculator.decide({
        key: op.predictionKey ?? op.toolName,
        effectClass: op.effectClass ?? "reversible",
        lambda: this.evParams.lambda,
        tExec: op.estimatedExecMs ?? 20,
        cSpec: this.evParams.cSpec,
        cFork: this.evParams.cFork
      });
      if (!decision.speculate) continue;
      const branch = await this.factory.launchBranch(op);
      this.inflight.set(op.id, branch);
      this.branchLaunchSeq.set(op.id, this.commitSeq);
      launched.push(op.id);
    }
    return launched;
  }

  private recordCommittedMutation(
    op: SpeculativeToolOp,
    digestBefore: string,
    digestAfter: string
  ): void {
    if (digestAfter !== digestBefore || op.writeSet.length > 0) {
      this.commitSeq += 1;
      this.mutationLog.push({
        seq: this.commitSeq,
        writeSet: op.writeSet.length > 0 ? op.writeSet : ["*"]
      });
    }
    this.lastKnownDigest = digestAfter;
  }

  /**
   * Retire the next actual operation in program order against the speculative ROB.
   *
   * - HIT: matching `opDigest` AND either canonical state digest is unchanged OR `actualOp`
   *   is `"pure"` with a non-empty `readSet` untouched by any mutation since launch.
   * - MISS: digest mismatch OR stale base state / invalidated readSet -> discards CoW branch
   *   cleanly (`< 1 ms`, `0` dirty leaks) and executes the actual op directly on canonical state.
   * - ERROR: if the speculative branch rejects, `branch.discard()` ALWAYS runs in `catch`/`finally`
   *   so concurrency slots and hosted forks never leak.
   */
  async commitOrFallback(actualOp: SpeculativeToolOp): Promise<SpecExecStepVerification<TResult>> {
    const key = actualOp.predictionKey ?? actualOp.toolName;
    const actualDigest = computeSpeculativeOpDigest(actualOp.toolName, actualOp.args);
    const branch = this.inflight.get(actualOp.id);
    const launchedAtSeq = this.branchLaunchSeq.get(actualOp.id);
    const currentDigest = this.factory.currentStateDigest();

    if (branch !== undefined) {
      this.inflight.delete(actualOp.id);
      this.branchLaunchSeq.delete(actualOp.id);
      const exactMatch = branch.opDigest === actualDigest;
      const stateStillClean = branch.baseStateDigest === currentDigest;

      let pureReadStillValid = false;
      if (
        !stateStillClean &&
        actualOp.effectClass === "pure" &&
        actualOp.readSet.length > 0 &&
        launchedAtSeq !== undefined &&
        this.lastKnownDigest === currentDigest
      ) {
        // Safe to reuse a pure op only when every tracked mutation since branch launch
        // wrote exclusively to resources disjoint from actualOp.readSet.
        const intervening = this.mutationLog.filter((m) => m.seq > launchedAtSeq);
        pureReadStillValid =
          intervening.length > 0 &&
          intervening.every((m) => overlappingResources(m.writeSet, actualOp.readSet).length === 0);
      }

      const canReuse = exactMatch && (stateStillClean || pureReadStillValid);

      if (canReuse) {
        try {
          const result = await branch.resultPromise;
          const { committedStateDigest } = await branch.commit();
          this.recordCommittedMutation(actualOp, currentDigest, committedStateDigest);
          this.committedIds.add(actualOp.id);
          this.hits += 1;
          this.speculator.observe(key, true);
          return Object.freeze({
            opId: actualOp.id,
            mode: "speculative_hit",
            result,
            committedStateDigest
          });
        } catch (error) {
          await branch.discard().catch(() => undefined);
          throw error;
        }
      }

      // Speculation miss or stale state -> discard CoW branch atomically with 0 leaks.
      const { discardLatencyMs } = await branch.discard();
      this.discardLatenciesMs.push(discardLatencyMs);
      this.misses += 1;
      this.speculator.observe(key, false);

      const direct = await this.factory.executeDirect(actualOp);
      this.recordCommittedMutation(actualOp, currentDigest, direct.stateDigest);
      this.committedIds.add(actualOp.id);
      return Object.freeze({
        opId: actualOp.id,
        mode: "speculative_miss_fallback",
        result: direct.result,
        committedStateDigest: direct.stateDigest,
        discardLatencyMs
      });
    }

    const direct = await this.factory.executeDirect(actualOp);
    this.recordCommittedMutation(actualOp, currentDigest, direct.stateDigest);
    this.committedIds.add(actualOp.id);
    return Object.freeze({
      opId: actualOp.id,
      mode: "direct",
      result: direct.result,
      committedStateDigest: direct.stateDigest
    });
  }

  /** Discard all remaining unretired speculative branches (e.g., on early abort/cancel). */
  async discardAllInflight(): Promise<readonly number[]> {
    const latencies: number[] = [];
    for (const [opId, branch] of [...this.inflight.entries()]) {
      this.inflight.delete(opId);
      this.branchLaunchSeq.delete(opId);
      const { discardLatencyMs } = await branch.discard();
      latencies.push(discardLatencyMs);
      this.discardLatenciesMs.push(discardLatencyMs);
    }
    return latencies;
  }

  metrics(): {
    readonly hits: number;
    readonly misses: number;
    readonly inflightCount: number;
    readonly maxDiscardLatencyMs: number;
    readonly meanDiscardLatencyMs: number;
  } {
    const maxDiscardLatencyMs =
      this.discardLatenciesMs.length > 0 ? Math.max(...this.discardLatenciesMs) : 0;
    const meanDiscardLatencyMs =
      this.discardLatenciesMs.length > 0
        ? this.discardLatenciesMs.reduce((a, b) => a + b, 0) / this.discardLatenciesMs.length
        : 0;
    return Object.freeze({
      hits: this.hits,
      misses: this.misses,
      inflightCount: this.inflight.size,
      maxDiscardLatencyMs,
      meanDiscardLatencyMs
    });
  }
}
