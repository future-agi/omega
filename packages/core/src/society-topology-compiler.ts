/**
 * @module society-topology-compiler
 *
 * Society-OS v2 — Amdahl Topology Compiler, Calibrated VoI Cross-Family Escalation,
 * and VCG Marginal-VoI Compute Clearing Allocator for Omega.
 *
 * Implements three foundational multi-agent coordination guarantees:
 * 1. {@link AmdahlTopologyCompiler}: Analyzes task read/write coupling graphs and
 *    computes effective parallelism `W_eff = W_total / D_span`:
 *    - When `W_eff < 1.5`: collapses unconditionally to a single deep trajectory +
 *      VoI cross-family skeptic (`0` sequential chatter!).
 *    - When `W_eff >= 1.5`: partitions tasks by write-coupling connected components
 *      into strictly disjoint-ownership shards (`0` merge conflicts!).
 * 2. {@link VoICrossFamilyEscalator}: Calibrated Value-of-Information escalation gate
 *    invoking an independent cross-family skeptic iff `VoI = P(err|c) * P(detect) * L_fail - C_skeptic > 0`.
 * 3. {@link VcgComputeClearingAllocator}: Dominant-Strategy Incentive-Compatible (DSIC)
 *    Vickrey-Clarke-Groves marginal-VoI compute clearing market across competing agent queues.
 */

import { normalizeResourceKey, overlappingResources, resourcesOverlap } from "./specexec-vm.js";

// ---------------------------------------------------------------------------
// 1. Amdahl Topology Compiler (W_eff Analysis & Disjoint-Ownership Partitioning)
// ---------------------------------------------------------------------------

export const DEFAULT_PARALLEL_THRESHOLD_W_EFF = 1.5;

export interface SocietySubtaskSpec {
  readonly id: string;
  readonly description?: string;
  readonly readSet: readonly string[];
  readonly writeSet: readonly string[];
  /** Estimated work units (e.g., milliseconds or tokens; must be `> 0`, default `1`). */
  readonly estimatedWork?: number;
  /** Explicit precedence dependencies (earlier subtask IDs). */
  readonly dependsOn?: readonly string[];
}

export interface CouplingEdge {
  readonly fromId: string;
  readonly toId: string;
  readonly kind: "explicit_dep" | "write_write" | "read_write";
  readonly resources: readonly string[];
}

export interface DisjointOwnershipShard {
  readonly shardId: string;
  readonly taskIds: readonly string[];
  readonly ownedWriteScopes: readonly string[];
  readonly readScopes: readonly string[];
  readonly totalWork: number;
}

export interface CompiledSocietyTopology {
  readonly mode: "single_deep_trajectory" | "disjoint_parallel_shards";
  /** Effective parallelism `W_eff = totalWork / criticalSpan` (bounded by DAG + coupling). */
  readonly wEff: number;
  readonly parallelThreshold: number;
  readonly totalWork: number;
  readonly criticalSpan: number;
  /** Amdahl serial fraction `s = criticalSpan / totalWork` in `(0, 1]`. */
  readonly serialFraction: number;
  readonly shards: readonly DisjointOwnershipShard[];
  readonly couplingEdges: readonly CouplingEdge[];
  /** Guaranteed `0` cross-shard write overlaps (zero merge conflicts). */
  readonly crossShardWriteConflicts: number;
  /** Guaranteed `0` sequential inter-agent chatter edges when collapsed. */
  readonly sequentialChatterEdges: number;
  readonly attachCrossFamilySkeptic: boolean;
}

export interface TopologyCompilerOptions {
  /** Threshold below which tasks collapse to a single deep trajectory (default `1.5`). */
  readonly parallelThreshold?: number;
  /** Maximum number of parallel shards to allocate (default `8`). */
  readonly maxShards?: number;
}

class UnionFind {
  private readonly parent = new Map<string, string>();

  add(x: string): void {
    if (!this.parent.has(x)) this.parent.set(x, x);
  }

  find(x: string): string {
    let root = x;
    while (this.parent.get(root) !== root) {
      root = this.parent.get(root)!;
    }
    let cur = x;
    while (cur !== root) {
      const next = this.parent.get(cur)!;
      this.parent.set(cur, root);
      cur = next;
    }
    return root;
  }

  union(a: string, b: string): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) {
      if (ra < rb) this.parent.set(rb, ra);
      else this.parent.set(ra, rb);
    }
  }
}

/** Verify strictly zero write-write or write-read ownership collisions across distinct shards. */
export function countCrossShardWriteConflicts(shards: readonly DisjointOwnershipShard[]): number {
  let conflicts = 0;
  for (let i = 0; i < shards.length; i += 1) {
    for (let j = i + 1; j < shards.length; j += 1) {
      const a = shards[i]!;
      const b = shards[j]!;
      const ww = overlappingResources(a.ownedWriteScopes, b.ownedWriteScopes);
      const wr = overlappingResources(a.ownedWriteScopes, b.readScopes);
      const rw = overlappingResources(a.readScopes, b.ownedWriteScopes);
      if (ww.length > 0 || wr.length > 0 || rw.length > 0) {
        conflicts += ww.length + wr.length + rw.length;
      }
    }
  }
  return conflicts;
}

/**
 * Society-OS v2 Amdahl Topology Compiler.
 *
 * Computes the exact read/write coupling graph and effective parallelism `W_eff`:
 * - `W_eff < 1.5`: collapses into a single deep trajectory + VoI cross-family skeptic (`0` chatter).
 * - `W_eff >= 1.5`: partitions independent write-coupling components into strictly disjoint-ownership
 *   shards (`0` merge conflicts guaranteed by construction and post-verified).
 */
export class AmdahlTopologyCompiler {
  private readonly parallelThreshold: number;
  private readonly maxShards: number;

  constructor(options: TopologyCompilerOptions = {}) {
    this.parallelThreshold = options.parallelThreshold ?? DEFAULT_PARALLEL_THRESHOLD_W_EFF;
    this.maxShards = Math.max(1, options.maxShards ?? 8);
  }

  compile(subtasks: readonly SocietySubtaskSpec[]): CompiledSocietyTopology {
    if (subtasks.length === 0) {
      return Object.freeze({
        mode: "single_deep_trajectory",
        wEff: 1,
        parallelThreshold: this.parallelThreshold,
        totalWork: 0,
        criticalSpan: 0,
        serialFraction: 1,
        shards: Object.freeze([]),
        couplingEdges: Object.freeze([]),
        crossShardWriteConflicts: 0,
        sequentialChatterEdges: 0,
        attachCrossFamilySkeptic: true
      });
    }

    const seenIds = new Set<string>();
    const normalized = subtasks.map((t) => {
      if (typeof t.id !== "string" || t.id.trim().length === 0) {
        throw new Error("AmdahlTopologyCompiler: task id must be a non-empty string.");
      }
      if (seenIds.has(t.id)) {
        throw new Error(`AmdahlTopologyCompiler: duplicate task id '${t.id}'.`);
      }
      seenIds.add(t.id);
      if (
        t.estimatedWork !== undefined &&
        (typeof t.estimatedWork !== "number" || !Number.isFinite(t.estimatedWork) || t.estimatedWork <= 0)
      ) {
        throw new RangeError(
          `AmdahlTopologyCompiler: task '${t.id}' has invalid estimatedWork '${String(t.estimatedWork)}' (must be finite and > 0).`
        );
      }
      return {
        ...t,
        readSet: [...new Set(t.readSet.map(normalizeResourceKey))],
        writeSet: [...new Set(t.writeSet.map(normalizeResourceKey))],
        estimatedWork: t.estimatedWork ?? 1,
        dependsOn: t.dependsOn ?? []
      };
    });

    const taskById = new Map(normalized.map((t) => [t.id, t]));
    const inputIndexById = new Map(normalized.map((t, idx) => [t.id, idx]));

    // Build explicit dependency graph and strictly detect & reject ANY cycle (including self-loops, 2-cycles, 3-cycles).
    const couplingEdges: CouplingEdge[] = [];
    const dagPreds = new Map<string, Set<string>>();
    const explicitSuccs = new Map<string, Set<string>>();
    const inDegree = new Map<string, number>();
    const uf = new UnionFind();

    for (const t of normalized) {
      uf.add(t.id);
      dagPreds.set(t.id, new Set<string>());
      explicitSuccs.set(t.id, new Set<string>());
      inDegree.set(t.id, 0);
    }

    for (const t of normalized) {
      for (const depId of t.dependsOn) {
        if (depId === t.id) {
          throw new Error(`AmdahlTopologyCompiler: cyclic dependency detected (self-loop on task '${t.id}').`);
        }
        if (!taskById.has(depId)) continue;
        if (dagPreds.get(t.id)!.has(depId)) continue;
        couplingEdges.push(
          Object.freeze({
            fromId: depId,
            toId: t.id,
            kind: "explicit_dep",
            resources: Object.freeze([])
          })
        );
        dagPreds.get(t.id)!.add(depId);
        explicitSuccs.get(depId)!.add(t.id);
        inDegree.set(t.id, (inDegree.get(t.id) ?? 0) + 1);
        // Explicitly sequenced tasks stay in the same ownership component to prevent cross-shard chatter
        uf.union(depId, t.id);
      }
    }

    // Kahn's topological sort over explicit dependencies: detects any cycle deterministically.
    const ready: string[] = [];
    for (const t of normalized) {
      if ((inDegree.get(t.id) ?? 0) === 0) ready.push(t.id);
    }
    const topoOrder: typeof normalized = [];
    while (ready.length > 0) {
      ready.sort((a, b) => (inputIndexById.get(a) ?? 0) - (inputIndexById.get(b) ?? 0));
      const curId = ready.shift()!;
      topoOrder.push(taskById.get(curId)!);
      for (const nextId of explicitSuccs.get(curId) ?? []) {
        const nextDeg = (inDegree.get(nextId) ?? 0) - 1;
        inDegree.set(nextId, nextDeg);
        if (nextDeg === 0) ready.push(nextId);
      }
    }
    if (topoOrder.length !== normalized.length) {
      const cycleIds = normalized
        .filter((t) => (inDegree.get(t.id) ?? 0) > 0)
        .map((t) => t.id)
        .join(", ");
      throw new Error(`AmdahlTopologyCompiler: cyclic dependency detected involving tasks: ${cycleIds}.`);
    }

    const indexById = new Map(topoOrder.map((t, idx) => [t.id, idx]));

    // Build O(N * R) resource-indexed coupling chains (avoiding O(N^2) pairwise edge explosion).
    const writersByKey = new Map<string, number[]>();
    const readersByKey = new Map<string, number[]>();
    for (let idx = 0; idx < topoOrder.length; idx += 1) {
      const t = topoOrder[idx]!;
      for (const key of t.writeSet) {
        let arr = writersByKey.get(key);
        if (arr === undefined) {
          arr = [];
          writersByKey.set(key, arr);
        }
        arr.push(idx);
      }
      for (const key of t.readSet) {
        let arr = readersByKey.get(key);
        if (arr === undefined) {
          arr = [];
          readersByKey.set(key, arr);
        }
        arr.push(idx);
      }
    }

    const edgeDedup = new Set<string>();
    const addResourceCoupling = (
      fromIdx: number,
      toIdx: number,
      kind: "write_write" | "read_write",
      resource: string
    ): void => {
      if (fromIdx === toIdx) return;
      const lo = Math.min(fromIdx, toIdx);
      const hi = Math.max(fromIdx, toIdx);
      const fromTask = topoOrder[lo]!;
      const toTask = topoOrder[hi]!;
      const sig = `${kind}:${fromTask.id}->${toTask.id}:${resource}`;
      if (edgeDedup.has(sig)) return;
      edgeDedup.add(sig);
      couplingEdges.push(
        Object.freeze({
          fromId: fromTask.id,
          toId: toTask.id,
          kind,
          resources: Object.freeze([resource])
        })
      );
      dagPreds.get(toTask.id)!.add(fromTask.id);
      uf.union(fromTask.id, toTask.id);
    };

    // 1. Exact resource-key incidence chains: O(N) per resource key.
    for (const [key, writers] of writersByKey.entries()) {
      for (let k = 1; k < writers.length; k += 1) {
        addResourceCoupling(writers[k - 1]!, writers[k]!, "write_write", key);
      }
      const readers = readersByKey.get(key);
      if (readers !== undefined && readers.length > 0) {
        const writerSet = new Set(writers);
        for (const rIdx of readers) {
          if (writerSet.has(rIdx)) continue;
          // Link reader to nearest preceding writer and nearest succeeding writer in topo order.
          let prevWriter: number | undefined;
          let nextWriter: number | undefined;
          for (const wIdx of writers) {
            if (wIdx < rIdx) prevWriter = wIdx;
            else if (wIdx > rIdx) {
              nextWriter = wIdx;
              break;
            }
          }
          if (prevWriter !== undefined) {
            addResourceCoupling(prevWriter, rIdx, "read_write", key);
          }
          if (nextWriter !== undefined) {
            addResourceCoupling(rIdx, nextWriter, "read_write", key);
          }
        }
      }
    }

    // 2. Hierarchical prefix overlaps across distinct normalized resource keys (e.g. /svc/a vs /svc/a/file.ts).
    const allWriterKeys = [...writersByKey.keys()];
    const allKeys = [...new Set([...writersByKey.keys(), ...readersByKey.keys()])];
    for (const wKey of allWriterKeys) {
      const writersA = writersByKey.get(wKey)!;
      for (const otherKey of allKeys) {
        if (otherKey === wKey) continue;
        if (!resourcesOverlap(wKey, otherKey)) continue;
        const writersB = writersByKey.get(otherKey);
        if (writersB !== undefined && wKey < otherKey) {
          // Chain interleaved writers of overlapping scopes in topological order.
          const merged = [...new Set([...writersA, ...writersB])].sort((a, b) => a - b);
          for (let k = 1; k < merged.length; k += 1) {
            addResourceCoupling(merged[k - 1]!, merged[k]!, "write_write", otherKey);
          }
        }
        const readersB = readersByKey.get(otherKey);
        if (readersB !== undefined) {
          const anchorWriter = writersA[0]!;
          for (const rIdx of readersB) {
            addResourceCoupling(anchorWriter, rIdx, "read_write", otherKey);
          }
        }
      }
    }

    // Compute exact critical-path span via longest-path DP over topological order.
    const finishTime = new Map<string, number>();
    const memoVisit = (id: string, visiting: Set<string>): number => {
      const cached = finishTime.get(id);
      if (cached !== undefined) return cached;
      if (visiting.has(id)) {
        throw new Error(`AmdahlTopologyCompiler: cyclic dependency detected at task '${id}'.`);
      }
      visiting.add(id);
      const task = taskById.get(id)!;
      let maxPred = 0;
      for (const predId of dagPreds.get(id) ?? []) {
        const predFinish = memoVisit(predId, visiting);
        if (predFinish > maxPred) maxPred = predFinish;
      }
      visiting.delete(id);
      const fin = maxPred + task.estimatedWork;
      finishTime.set(id, fin);
      return fin;
    };

    let totalWork = 0;
    let criticalSpan = 0;
    for (const t of normalized) {
      totalWork += t.estimatedWork;
      const fin = memoVisit(t.id, new Set<string>());
      if (fin > criticalSpan) criticalSpan = fin;
    }

    // Group coupled tasks into indivisible ownership components
    const componentMap = new Map<string, typeof normalized>();
    for (const t of normalized) {
      const root = uf.find(t.id);
      let bucket = componentMap.get(root);
      if (bucket === undefined) {
        bucket = [];
        componentMap.set(root, bucket);
      }
      bucket.push(t);
    }

    // Effective parallelism W_eff is bounded by both DAG speedup (W_total / D_span) and independent ownership components
    const components = [...componentMap.values()];
    const maxComponentWork = components.reduce(
      (maxW, comp) => Math.max(maxW, comp.reduce((s, t) => s + t.estimatedWork, 0)),
      0
    );
    const effectiveSpan = Math.max(criticalSpan, maxComponentWork);
    const wEff = effectiveSpan > 0 ? Math.round((totalWork / effectiveSpan) * 10000) / 10000 : 1;
    const serialFraction = totalWork > 0 ? Math.round((effectiveSpan / totalWork) * 10000) / 10000 : 1;

    // Rule 1: Collapse W_eff < 1.5 (or single component) to single deep trajectory + VoI cross-family skeptic.
    if (wEff < this.parallelThreshold || components.length <= 1) {
      const allWrites = [...new Set(normalized.flatMap((t) => t.writeSet))].sort();
      const allReads = [...new Set(normalized.flatMap((t) => t.readSet))].sort();
      const singleShard: DisjointOwnershipShard = Object.freeze({
        shardId: "shard-0-deep",
        taskIds: Object.freeze(normalized.map((t) => t.id)),
        ownedWriteScopes: Object.freeze(allWrites),
        readScopes: Object.freeze(allReads),
        totalWork
      });
      return Object.freeze({
        mode: "single_deep_trajectory",
        wEff,
        parallelThreshold: this.parallelThreshold,
        totalWork,
        criticalSpan: effectiveSpan,
        serialFraction,
        shards: Object.freeze([singleShard]),
        couplingEdges: Object.freeze(couplingEdges),
        crossShardWriteConflicts: 0,
        sequentialChatterEdges: 0,
        attachCrossFamilySkeptic: true
      });
    }

    // Rule 2: W_eff >= 1.5 -> LPT bin-pack indivisible ownership components into <= maxShards strictly disjoint shards.
    const targetShardCount = Math.min(this.maxShards, components.length);
    const sortedComponents = components
      .map((comp) => ({
        tasks: comp.sort((a, b) => (indexById.get(a.id) ?? 0) - (indexById.get(b.id) ?? 0)),
        work: comp.reduce((s, t) => s + t.estimatedWork, 0)
      }))
      .sort((a, b) => b.work - a.work);

    const bins: Array<{ tasks: typeof normalized; work: number }> = Array.from(
      { length: targetShardCount },
      () => ({ tasks: [], work: 0 })
    );

    for (const comp of sortedComponents) {
      // Assign component to the least-loaded shard (preserves strict disjointness because
      // coupled tasks were already fused into one component by Union-Find!).
      bins.sort((a, b) => a.work - b.work);
      bins[0]!.tasks.push(...comp.tasks);
      bins[0]!.work += comp.work;
    }

    const shards: DisjointOwnershipShard[] = bins
      .filter((b) => b.tasks.length > 0)
      .map((b, idx) =>
        Object.freeze({
          shardId: `shard-${idx}`,
          taskIds: Object.freeze(b.tasks.map((t) => t.id)),
          ownedWriteScopes: Object.freeze([...new Set(b.tasks.flatMap((t) => t.writeSet))].sort()),
          readScopes: Object.freeze([...new Set(b.tasks.flatMap((t) => t.readSet))].sort()),
          totalWork: Math.round(b.work * 10000) / 10000
        })
      );

    const crossShardWriteConflicts = countCrossShardWriteConflicts(shards);
    if (crossShardWriteConflicts !== 0) {
      throw new Error(
        `AmdahlTopologyCompiler invariant violated: expected 0 cross-shard write conflicts, found ${crossShardWriteConflicts}.`
      );
    }

    return Object.freeze({
      mode: "disjoint_parallel_shards",
      wEff,
      parallelThreshold: this.parallelThreshold,
      totalWork,
      criticalSpan: effectiveSpan,
      serialFraction,
      shards: Object.freeze(shards),
      couplingEdges: Object.freeze(couplingEdges),
      crossShardWriteConflicts: 0,
      sequentialChatterEdges: 0,
      attachCrossFamilySkeptic: true
    });
  }
}

// ---------------------------------------------------------------------------
// 2. Calibrated Value-of-Information (VoI) Cross-Family Escalation Gate
// ---------------------------------------------------------------------------

export interface VoIEscalationRequest {
  readonly primaryFamily: string;
  readonly candidateSkepticFamily: string;
  /** Primary solver's raw self-reported confidence in `[0, 1]`. */
  readonly rawConfidence: number;
  /** Expected cost / loss if an undetected error ships (`L_failure >= 0`). */
  readonly failureLossUsd: number;
  /** Direct inference cost of running the cross-family skeptic (`C_skeptic >= 0`). */
  readonly skepticCostUsd: number;
  /** Estimated conditional detection rate of a genuinely cross-family skeptic (default `0.78`). */
  readonly crossFamilyDetectionProb?: number;
}

export interface VoIEscalationDecision {
  readonly escalate: boolean;
  readonly reason:
    | "voi_positive_cross_family"
    | "voi_non_positive"
    | "same_family_rejected"
    | "voi_non_finite_failsafe";
  readonly calibratedErrorProb: number;
  readonly detectionProb: number;
  readonly expectedLossAvoidedUsd: number;
  readonly skepticCostUsd: number;
  readonly netVoIUsd: number;
  readonly primaryFamily: string;
  readonly skepticFamily: string;
}

export interface VoICalibrationOptions {
  /** Platt-scaling temperature `T > 0` mapping raw confidence to calibrated error prob (default `1.0`). */
  readonly temperature?: number;
  /** Log-odds calibration bias `b` (positive shifts toward higher uncertainty, default `0.0`). */
  readonly bias?: number;
  /** Default cross-family error detection probability (default `0.78`). */
  readonly defaultCrossFamilyDetectionProb?: number;
}

function clampProb(p: number): number {
  return Math.min(1 - 1e-6, Math.max(1e-6, p));
}

function sigmoid(z: number): number {
  if (z >= 0) {
    const e = Math.exp(-z);
    return 1 / (1 + e);
  }
  const e = Math.exp(z);
  return e / (1 + e);
}

/**
 * Calibrated Value-of-Information (VoI) Cross-Family Escalation Gate.
 *
 * Uses Platt/temperature-calibrated error probability `P(error | c)` and enforces
 * strict cross-family diversity (`skepticFamily !== primaryFamily`) so correlated
 * same-family blind spots are never treated as independent verification.
 */
export class VoICrossFamilyEscalator {
  private temperature: number;
  private bias: number;
  private readonly defaultDetectionProb: number;
  private totalEvaluated = 0;
  private totalEscalated = 0;

  constructor(options: VoICalibrationOptions = {}) {
    this.temperature = Math.max(0.05, options.temperature ?? 1.0);
    this.bias = options.bias ?? 0.0;
    this.defaultDetectionProb = clampProb(options.defaultCrossFamilyDetectionProb ?? 0.78);
  }

  /**
   * Calibrate Platt temperature & bias on labeled `(rawConfidence, actualError)` pairs
   * via deterministic gradient descent minimizing binary cross-entropy (NLL).
   */
  fitCalibration(
    samples: readonly { readonly rawConfidence: number; readonly actualError: boolean }[],
    iterations = 80
  ): { readonly temperature: number; readonly bias: number; readonly brierScore: number } {
    if (samples.length === 0) {
      return { temperature: this.temperature, bias: this.bias, brierScore: 0 };
    }
    // Parameterize slope a = 1 / temperature so logit = a * logit(1 - c) + b
    let a = 1 / this.temperature;
    let b = this.bias;
    const lr = 0.25;

    for (let iter = 0; iter < iterations; iter += 1) {
      let gradA = 0;
      let gradB = 0;
      for (const s of samples) {
        const rawErr = clampProb(1 - s.rawConfidence);
        const x = Math.log(rawErr / (1 - rawErr));
        const pred = sigmoid(a * x + b);
        const target = s.actualError ? 1 : 0;
        const diff = pred - target;
        gradA += diff * x;
        gradB += diff;
      }
      a = Math.max(0.1, Math.min(10, a - (lr * gradA) / samples.length));
      b = Math.max(-5, Math.min(5, b - (lr * gradB) / samples.length));
    }

    this.temperature = 1 / a;
    this.bias = b;

    let brier = 0;
    for (const s of samples) {
      const p = this.calibratedErrorProbability(s.rawConfidence);
      const y = s.actualError ? 1 : 0;
      brier += (p - y) * (p - y);
    }
    return {
      temperature: Math.round(this.temperature * 10000) / 10000,
      bias: Math.round(this.bias * 10000) / 10000,
      brierScore: Math.round((brier / samples.length) * 10000) / 10000
    };
  }

  /** Calibrated probability `P(error | rawConfidence)` in `(0, 1]`. Non-finite confidence fails safe to `1`. */
  calibratedErrorProbability(rawConfidence: number): number {
    if (typeof rawConfidence !== "number" || !Number.isFinite(rawConfidence)) {
      return 1;
    }
    const rawErr = clampProb(1 - rawConfidence);
    const logit = Math.log(rawErr / (1 - rawErr));
    return sigmoid(logit / this.temperature + this.bias);
  }

  /** Decide whether to escalate to a cross-family skeptic. Non-finite inputs on cross-family requests fail safe by escalating. */
  decide(req: VoIEscalationRequest): VoIEscalationDecision {
    this.totalEvaluated += 1;
    const normPrimary = req.primaryFamily.trim().toLowerCase();
    const normSkeptic = req.candidateSkepticFamily.trim().toLowerCase();

    const inputsFinite =
      typeof req.rawConfidence === "number" &&
      Number.isFinite(req.rawConfidence) &&
      typeof req.failureLossUsd === "number" &&
      Number.isFinite(req.failureLossUsd) &&
      typeof req.skepticCostUsd === "number" &&
      Number.isFinite(req.skepticCostUsd) &&
      (req.crossFamilyDetectionProb === undefined ||
        (typeof req.crossFamilyDetectionProb === "number" && Number.isFinite(req.crossFamilyDetectionProb)));

    const errProb = this.calibratedErrorProbability(req.rawConfidence);
    const detectionProb =
      req.crossFamilyDetectionProb !== undefined && Number.isFinite(req.crossFamilyDetectionProb)
        ? clampProb(req.crossFamilyDetectionProb)
        : this.defaultDetectionProb;
    const failureLoss = Number.isFinite(req.failureLossUsd) ? Math.max(0, req.failureLossUsd) : 0;
    const skepticCost = Number.isFinite(req.skepticCostUsd) ? Math.max(0, req.skepticCostUsd) : 0;
    const expectedLossAvoided = inputsFinite ? errProb * detectionProb * failureLoss : 0;
    const netVoI = inputsFinite ? expectedLossAvoided - skepticCost : 0;

    if (normPrimary === normSkeptic || normSkeptic.length === 0) {
      return Object.freeze({
        escalate: false,
        reason: "same_family_rejected",
        calibratedErrorProb: errProb,
        detectionProb,
        expectedLossAvoidedUsd: expectedLossAvoided,
        skepticCostUsd: skepticCost,
        netVoIUsd: netVoI,
        primaryFamily: req.primaryFamily,
        skepticFamily: req.candidateSkepticFamily
      });
    }

    if (!inputsFinite || !Number.isFinite(netVoI)) {
      this.totalEscalated += 1;
      return Object.freeze({
        escalate: true,
        reason: "voi_non_finite_failsafe",
        calibratedErrorProb: 1,
        detectionProb,
        expectedLossAvoidedUsd: expectedLossAvoided,
        skepticCostUsd: skepticCost,
        netVoIUsd: 0,
        primaryFamily: req.primaryFamily,
        skepticFamily: req.candidateSkepticFamily
      });
    }

    const escalate = netVoI > 0;
    if (escalate) this.totalEscalated += 1;
    return Object.freeze({
      escalate,
      reason: escalate ? "voi_positive_cross_family" : "voi_non_positive",
      calibratedErrorProb: errProb,
      detectionProb,
      expectedLossAvoidedUsd: expectedLossAvoided,
      skepticCostUsd: skepticCost,
      netVoIUsd: netVoI,
      primaryFamily: req.primaryFamily,
      skepticFamily: req.candidateSkepticFamily
    });
  }

  stats(): { readonly totalEvaluated: number; readonly totalEscalated: number; readonly escalationRate: number } {
    return Object.freeze({
      totalEvaluated: this.totalEvaluated,
      totalEscalated: this.totalEscalated,
      escalationRate: this.totalEvaluated > 0 ? this.totalEscalated / this.totalEvaluated : 0
    });
  }
}

// ---------------------------------------------------------------------------
// 3. VCG Marginal-VoI Compute Clearing Allocator
// ---------------------------------------------------------------------------

export interface VcgComputeBid {
  readonly agentId: string;
  readonly taskId: string;
  /** Positive integer compute units requested (e.g., GPU slots or k-token blocks). */
  readonly requestedUnits: number;
  /** Reported marginal Value-of-Information per compute unit (`>= 0`). */
  readonly marginalVoIPerUnit: number;
}

export interface VcgAllocationEntry {
  readonly agentId: string;
  readonly taskId: string;
  readonly allocatedUnits: number;
  readonly reportedValue: number;
  /** Exact Clarke-pivot VCG externality payment (`<= reportedValue`). */
  readonly vcgPayment: number;
  /** Net quasi-linear utility `reportedValue - vcgPayment >= 0`. */
  readonly agentUtility: number;
}

export interface VcgClearingResult {
  readonly totalCapacityUnits: number;
  readonly allocatedUnits: number;
  readonly totalSocialWelfare: number;
  readonly totalVcgPayments: number;
  readonly allocations: readonly VcgAllocationEntry[];
}

/**
 * Solve the optimal fractional marginal-VoI allocation maximizing `sum_i v_i * x_i`
 * subject to `0 <= x_i <= requestedUnits_i` and `sum_i x_i <= capacity`.
 * Deterministic tie-breaking by `agentId` then `taskId`.
 */
function solveMaxWelfare(
  bids: readonly VcgComputeBid[],
  capacity: number
): { readonly totalWelfare: number; readonly allocatedByIdx: readonly number[] } {
  const indexed = bids
    .map((b, idx) => ({ bid: b, idx }))
    .filter(
      (x) =>
        Number.isFinite(x.bid.requestedUnits) &&
        x.bid.requestedUnits > 0 &&
        Number.isFinite(x.bid.marginalVoIPerUnit) &&
        x.bid.marginalVoIPerUnit > 0
    )
    .sort((a, b) => {
      if (b.bid.marginalVoIPerUnit !== a.bid.marginalVoIPerUnit) {
        return b.bid.marginalVoIPerUnit - a.bid.marginalVoIPerUnit;
      }
      const ag = a.bid.agentId.localeCompare(b.bid.agentId);
      return ag !== 0 ? ag : a.bid.taskId.localeCompare(b.bid.taskId);
    });

  const allocatedByIdx = new Array<number>(bids.length).fill(0);
  let remaining = Number.isFinite(capacity) ? Math.max(0, capacity) : 0;
  let totalWelfare = 0;

  for (const item of indexed) {
    if (remaining <= 0) break;
    const grant = Math.min(remaining, item.bid.requestedUnits);
    allocatedByIdx[item.idx] = grant;
    remaining -= grant;
    totalWelfare += grant * item.bid.marginalVoIPerUnit;
  }

  return { totalWelfare, allocatedByIdx };
}

/**
 * Vickrey-Clarke-Groves (VCG) Marginal-VoI Compute Clearing Allocator.
 *
 * Allocates shared multi-agent compute capacity to maximize social marginal VoI and charges
 * each winning agent its exact Clarke-pivot externality:
 *   `p_i = W_{-i}^* - sum_{j != i} v_j(x^*)`
 *
 * Mathematically guarantees:
 * - Dominant-Strategy Incentive Compatibility (truthful VoI reporting is optimal).
 * - Individual Rationality (`vcgPayment <= reportedValue`).
 * - Exact capacity feasibility (`allocatedUnits <= totalCapacityUnits`).
 */
export class VcgComputeClearingAllocator {
  clear(bids: readonly VcgComputeBid[], totalCapacityUnits: number): VcgClearingResult {
    if (typeof totalCapacityUnits !== "number" || !Number.isFinite(totalCapacityUnits) || totalCapacityUnits < 0) {
      throw new RangeError(
        `VcgComputeClearingAllocator.clear: totalCapacityUnits must be a finite non-negative number, got ${String(totalCapacityUnits)}.`
      );
    }
    for (const bid of bids) {
      if (typeof bid.requestedUnits !== "number" || !Number.isFinite(bid.requestedUnits) || bid.requestedUnits < 0) {
        throw new RangeError(
          `VcgComputeClearingAllocator.clear: bid for agent '${bid.agentId}' has invalid requestedUnits '${String(bid.requestedUnits)}' (must be finite and >= 0).`
        );
      }
      if (typeof bid.marginalVoIPerUnit !== "number" || !Number.isFinite(bid.marginalVoIPerUnit)) {
        throw new RangeError(
          `VcgComputeClearingAllocator.clear: bid for agent '${bid.agentId}' has invalid marginalVoIPerUnit '${String(bid.marginalVoIPerUnit)}' (must be finite).`
        );
      }
    }

    const cap = Math.max(0, totalCapacityUnits);
    const { totalWelfare, allocatedByIdx } = solveMaxWelfare(bids, cap);

    const allocations: VcgAllocationEntry[] = [];
    let allocatedUnits = 0;
    let totalVcgPayments = 0;

    for (let i = 0; i < bids.length; i += 1) {
      const bid = bids[i]!;
      const grant = allocatedByIdx[i]!;
      const reportedValue = grant === 0 ? 0 : grant * Math.max(0, bid.marginalVoIPerUnit);
      allocatedUnits += grant;

      let vcgPayment = 0;
      if (grant > 0) {
        const othersBids = bids.filter((_, idx) => idx !== i);
        const welfareWithoutI = solveMaxWelfare(othersBids, cap).totalWelfare;
        const othersWelfareWithI = totalWelfare - reportedValue;
        vcgPayment = Math.max(0, welfareWithoutI - othersWelfareWithI);
      }

      const round6 = (n: number): number => Math.round(n * 1_000_000) / 1_000_000;
      const roundedVal = round6(reportedValue);
      const roundedPay = round6(vcgPayment);
      totalVcgPayments += roundedPay;

      allocations.push(
        Object.freeze({
          agentId: bid.agentId,
          taskId: bid.taskId,
          allocatedUnits: grant,
          reportedValue: roundedVal,
          vcgPayment: roundedPay,
          agentUtility: round6(roundedVal - roundedPay)
        })
      );
    }

    return Object.freeze({
      totalCapacityUnits: cap,
      allocatedUnits,
      totalSocialWelfare: Math.round(totalWelfare * 1_000_000) / 1_000_000,
      totalVcgPayments: Math.round(totalVcgPayments * 1_000_000) / 1_000_000,
      allocations: Object.freeze(allocations)
    });
  }
}

/** Re-export resource overlap helper for callers building custom task graphs. */
export { resourcesOverlap as societyResourcesOverlap };
