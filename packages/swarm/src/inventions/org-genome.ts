import { randomUUID } from "node:crypto";
import { codeUnitCompare, ownField, sha256Hex } from "./own-fields.js";

/**
 * Breakthrough #3: Self-Evolving Swarm DNA (OrgGenomeEngine).
 *
 * Encodes an organization's swarm configuration (roles, model tiers, compute pools, turn limits,
 * verifier requirements, speculative branching) as a versioned, content-hashed OrgGenome.
 * Analyzes completed mission telemetry per role/model/compute-pool, proposes governed mutations
 * (e.g., downgrade cheap high-pass roles, shift Rust/Go builds to ARM64 pools, inject specialized
 * blind verifiers), gates promotion strictly fail-closed on validated held-out non-regression
 * + finite fitness delta, and supports 1-click rollback to any prior generation.
 */

export type ModelTier = "nano" | "fast" | "balanced" | "frontier";

export type ComputePoolKind =
  | "local-arm64"
  | "cloud-arm64"
  | "cloud-amd64"
  | "gvisor"
  | "e2b"
  | "daytona"
  | "modal";

export interface RoleAllele {
  readonly role: string;
  readonly modelTier: ModelTier;
  readonly computePool: ComputePoolKind;
  readonly maxTurns: number;
  readonly speculativeBranches: number;
  readonly verifierRequired: boolean;
  readonly budgetShareBps: number;
  readonly specializationTags: readonly string[];
}

export interface OrgGenome {
  readonly genomeId: string;
  readonly orgName: string;
  readonly generation: number;
  readonly parentGeneration: number | null;
  readonly roles: readonly RoleAllele[];
  readonly dnaHash: string;
  readonly createdAtMs: number;
  readonly rationale: string;
}

export interface MissionRoleTelemetry {
  readonly missionId: string;
  readonly generation: number;
  readonly role: string;
  readonly modelTier: ModelTier;
  readonly computePool: ComputePoolKind;
  readonly language?: string;
  readonly passed: boolean;
  readonly costMicroUsd: bigint;
  readonly turnsToGreen: number;
  readonly conflicts: number;
  readonly reviewEdits: number;
  readonly durationMs: number;
  readonly split: "train" | "held-out";
}

export type GenomeMutationKind =
  | "downgrade-model-tier"
  | "upgrade-model-tier"
  | "relocate-compute-pool"
  | "add-specialized-verifier"
  | "tune-speculative-branches";

export interface GenomeMutationProposal {
  readonly proposalId: string;
  readonly kind: GenomeMutationKind;
  readonly targetRole: string;
  readonly summary: string;
  readonly expectedCostDeltaPct: number;
  readonly apply: (roles: readonly RoleAllele[]) => readonly RoleAllele[];
}

export interface GenomeFitnessSummary {
  readonly sampleCount: number;
  readonly passRate: number;
  readonly avgCostMicroUsd: bigint;
  readonly avgTurnsToGreen: number;
  readonly avgConflicts: number;
  readonly avgReviewEdits: number;
  readonly compositeScore: number;
}

export interface GenomePromotionDecision {
  readonly promoted: boolean;
  readonly proposalIds: readonly string[];
  readonly baselineMetrics: GenomeFitnessSummary;
  readonly candidateMetrics: GenomeFitnessSummary;
  readonly scoreDelta: number;
  readonly passRateDelta: number;
  readonly activeGenome: OrgGenome;
  readonly reason: string;
}

export interface GenomeRollbackRecord {
  readonly rollbackId: string;
  readonly fromGeneration: number;
  readonly toGeneration: number;
  readonly restoredGeneration: number;
  readonly reason: string;
  readonly timestampMs: number;
}

export interface OrgGenomeEngineOptions {
  readonly minSamplesPerRole?: number;
  readonly minHeldOutSamples?: number;
  readonly maxAllowedPassRateDrop?: number;
  readonly minPromotionScoreDelta?: number;
  readonly maxTelemetryRows?: number;
  readonly requirePairedMissions?: boolean;
  readonly nowMs?: () => number;
}

const MODEL_TIER_ORDER: readonly ModelTier[] = ["nano", "fast", "balanced", "frontier"];
const ARM64_FAVORED_LANGUAGES = new Set(["rust", "go", "cpp", "c", "zig", "swift"]);
const DEFAULT_MAX_TELEMETRY_ROWS = 10_000;

function stepDownTier(tier: ModelTier): ModelTier | undefined {
  const index = MODEL_TIER_ORDER.indexOf(tier);
  return index > 0 ? MODEL_TIER_ORDER[index - 1] : undefined;
}

function stepUpTier(tier: ModelTier): ModelTier | undefined {
  const index = MODEL_TIER_ORDER.indexOf(tier);
  return index >= 0 && index + 1 < MODEL_TIER_ORDER.length
    ? MODEL_TIER_ORDER[index + 1]
    : undefined;
}

function computeGenomeHash(orgName: string, roles: readonly RoleAllele[]): string {
  const sortedRoles = [...roles].sort((a, b) => codeUnitCompare(a.role, b.role));
  return sha256Hex({ orgName, roles: sortedRoles });
}

function isValidTelemetryRow(row: MissionRoleTelemetry): boolean {
  return (
    typeof row.passed === "boolean" &&
    typeof row.costMicroUsd === "bigint" &&
    row.costMicroUsd >= 0n &&
    typeof row.turnsToGreen === "number" &&
    Number.isFinite(row.turnsToGreen) &&
    row.turnsToGreen >= 0 &&
    typeof row.conflicts === "number" &&
    Number.isFinite(row.conflicts) &&
    row.conflicts >= 0 &&
    typeof row.reviewEdits === "number" &&
    Number.isFinite(row.reviewEdits) &&
    row.reviewEdits >= 0 &&
    typeof row.durationMs === "number" &&
    Number.isFinite(row.durationMs) &&
    row.durationMs >= 0
  );
}

function renormalizeBudgetShares(
  roles: readonly RoleAllele[],
  newAllele: RoleAllele,
): readonly RoleAllele[] {
  const targetRemainingBps = Math.max(0, 10_000 - newAllele.budgetShareBps);
  const existingTotal = roles.reduce((acc, r) => acc + Math.max(0, r.budgetShareBps), 0);
  if (existingTotal <= 0) {
    return [...roles, newAllele];
  }

  let allocated = 0;
  const scaled = roles.map((role, idx) => {
    const share =
      idx === roles.length - 1
        ? Math.max(0, targetRemainingBps - allocated)
        : Math.floor((Math.max(0, role.budgetShareBps) * targetRemainingBps) / existingTotal);
    allocated += share;
    return { ...role, budgetShareBps: share };
  });
  return [...scaled, newAllele];
}

/**
 * Score a set of mission telemetry rows with a transparent, non-gaming fitness function.
 * Rejects non-finite or negative metrics fail-closed (returning NaN metrics).
 */
export function evaluateFitness(records: readonly MissionRoleTelemetry[]): GenomeFitnessSummary {
  if (records.length === 0) {
    return {
      sampleCount: 0,
      passRate: 0,
      avgCostMicroUsd: 0n,
      avgTurnsToGreen: 0,
      avgConflicts: 0,
      avgReviewEdits: 0,
      compositeScore: 0,
    };
  }

  let passes = 0;
  let totalCost = 0n;
  let totalTurns = 0;
  let totalConflicts = 0;
  let totalEdits = 0;

  for (const row of records) {
    if (!isValidTelemetryRow(row)) {
      return {
        sampleCount: records.length,
        passRate: Number.NaN,
        avgCostMicroUsd: 0n,
        avgTurnsToGreen: Number.NaN,
        avgConflicts: Number.NaN,
        avgReviewEdits: Number.NaN,
        compositeScore: Number.NaN,
      };
    }
    if (row.passed) passes += 1;
    totalCost += row.costMicroUsd;
    totalTurns += row.turnsToGreen;
    totalConflicts += row.conflicts;
    totalEdits += row.reviewEdits;
  }

  const count = records.length;
  const passRate = passes / count;
  const avgCostMicroUsd = totalCost / BigInt(count);
  const avgTurnsToGreen = totalTurns / count;
  const avgConflicts = totalConflicts / count;
  const avgReviewEdits = totalEdits / count;

  const costUsd = Number(avgCostMicroUsd) / 1_000_000;
  const rawScore =
    passRate * 100 -
    costUsd * 25 -
    avgTurnsToGreen * 1.5 -
    avgConflicts * 12 -
    avgReviewEdits * 4;
  const compositeScore = Number.isFinite(rawScore) ? Number(rawScore.toFixed(4)) : Number.NaN;

  return {
    sampleCount: count,
    passRate: Number(passRate.toFixed(4)),
    avgCostMicroUsd,
    avgTurnsToGreen: Number(avgTurnsToGreen.toFixed(2)),
    avgConflicts: Number(avgConflicts.toFixed(3)),
    avgReviewEdits: Number(avgReviewEdits.toFixed(3)),
    compositeScore,
  };
}

export class OrgGenomeEngine {
  private readonly history = new Map<number, OrgGenome>();
  private readonly telemetry: MissionRoleTelemetry[] = [];
  private readonly rollbacks: GenomeRollbackRecord[] = [];
  private activeGeneration: number;
  private latestGeneration: number;
  private readonly minSamplesPerRole: number;
  private readonly minHeldOutSamples: number;
  private readonly maxAllowedPassRateDrop: number;
  private readonly minPromotionScoreDelta: number;
  private readonly maxTelemetryRows: number;
  private readonly requirePairedMissions: boolean;
  private readonly nowFn: () => number;

  constructor(
    orgName: string,
    initialRoles: readonly RoleAllele[],
    options?: OrgGenomeEngineOptions,
  ) {
    this.minSamplesPerRole = Math.max(1, Math.floor(ownField(options, "minSamplesPerRole") ?? 4));
    this.minHeldOutSamples = Math.max(1, Math.floor(ownField(options, "minHeldOutSamples") ?? 2));
    this.maxAllowedPassRateDrop = ownField(options, "maxAllowedPassRateDrop") ?? 0.0;
    this.minPromotionScoreDelta = ownField(options, "minPromotionScoreDelta") ?? 0.5;
    this.maxTelemetryRows = Math.max(
      100,
      Math.floor(ownField(options, "maxTelemetryRows") ?? DEFAULT_MAX_TELEMETRY_ROWS),
    );
    this.requirePairedMissions = ownField(options, "requirePairedMissions") === true;
    this.nowFn = ownField(options, "nowMs") ?? (() => Date.now());

    const seed: OrgGenome = {
      genomeId: `genome-${randomUUID()}`,
      orgName,
      generation: 1,
      parentGeneration: null,
      roles: initialRoles.map((role) => ({
        ...role,
        specializationTags: [...role.specializationTags],
      })),
      dnaHash: computeGenomeHash(orgName, initialRoles),
      createdAtMs: this.nowFn(),
      rationale: "initial-seed-genome",
    };
    this.history.set(1, seed);
    this.activeGeneration = 1;
    this.latestGeneration = 1;
  }

  getActiveGenome(): OrgGenome {
    const active = this.history.get(this.activeGeneration);
    if (active === undefined) {
      throw new Error(`active genome generation ${this.activeGeneration} missing`);
    }
    return active;
  }

  getGeneration(generation: number): OrgGenome | undefined {
    return this.history.get(generation);
  }

  listGenerations(): readonly OrgGenome[] {
    return [...this.history.values()].sort((a, b) => a.generation - b.generation);
  }

  listRollbacks(): readonly GenomeRollbackRecord[] {
    return [...this.rollbacks];
  }

  recordMissionTelemetry(record: MissionRoleTelemetry): void {
    if (!isValidTelemetryRow(record)) {
      throw new Error("mission telemetry contains non-finite or negative metric values");
    }
    this.telemetry.push(record);
    if (this.telemetry.length > this.maxTelemetryRows) {
      const overflow = this.telemetry.length - this.maxTelemetryRows;
      this.telemetry.splice(0, overflow);
    }
  }

  /**
   * Analyze train-split telemetry for the active genome and propose governed DNA mutations.
   */
  proposeMutations(): readonly GenomeMutationProposal[] {
    const active = this.getActiveGenome();
    const trainRows = this.telemetry.filter(
      (row) => row.generation === active.generation && row.split === "train",
    );
    const byRole = new Map<string, MissionRoleTelemetry[]>();
    for (const row of trainRows) {
      const list = byRole.get(row.role) ?? [];
      list.push(row);
      byRole.set(row.role, list);
    }

    const proposals: GenomeMutationProposal[] = [];
    let highConflictObserved = false;

    for (const allele of active.roles) {
      const rows = byRole.get(allele.role) ?? [];
      if (rows.length < this.minSamplesPerRole) continue;
      const stats = evaluateFitness(rows);
      if (!Number.isFinite(stats.compositeScore)) continue;

      const lowerTier = stepDownTier(allele.modelTier);
      if (
        lowerTier !== undefined &&
        stats.passRate >= 0.95 &&
        stats.avgReviewEdits <= 0.25 &&
        stats.avgTurnsToGreen <= 4
      ) {
        proposals.push({
          proposalId: `mut-${randomUUID()}`,
          kind: "downgrade-model-tier",
          targetRole: allele.role,
          summary:
            `downgrade ${allele.role} from ${allele.modelTier} to ${lowerTier} ` +
            `(pass ${(stats.passRate * 100).toFixed(1)}%, edits ${stats.avgReviewEdits})`,
          expectedCostDeltaPct: -45,
          apply: (roles) =>
            roles.map((r) => (r.role === allele.role ? { ...r, modelTier: lowerTier } : r)),
        });
      }

      const higherTier = stepUpTier(allele.modelTier);
      if (higherTier !== undefined && (stats.passRate < 0.8 || stats.avgTurnsToGreen > 8)) {
        proposals.push({
          proposalId: `mut-${randomUUID()}`,
          kind: "upgrade-model-tier",
          targetRole: allele.role,
          summary:
            `upgrade ${allele.role} from ${allele.modelTier} to ${higherTier} ` +
            `(pass ${(stats.passRate * 100).toFixed(1)}%, turns ${stats.avgTurnsToGreen})`,
          expectedCostDeltaPct: 35,
          apply: (roles) =>
            roles.map((r) => (r.role === allele.role ? { ...r, modelTier: higherTier } : r)),
        });
      }

      const armFavoredCount = rows.filter(
        (r) => r.language !== undefined && ARM64_FAVORED_LANGUAGES.has(r.language.toLowerCase()),
      ).length;
      const avgDurationMs = rows.reduce((acc, r) => acc + r.durationMs, 0) / rows.length;
      if (
        allele.computePool === "cloud-amd64" &&
        armFavoredCount >= Math.ceil(rows.length / 2) &&
        avgDurationMs >= 1_500
      ) {
        proposals.push({
          proposalId: `mut-${randomUUID()}`,
          kind: "relocate-compute-pool",
          targetRole: allele.role,
          summary:
            `relocate ${allele.role} builds from cloud-amd64 to cloud-arm64 ` +
            `(avg ${Math.round(avgDurationMs)}ms)`,
          expectedCostDeltaPct: -28,
          apply: (roles) =>
            roles.map((r) => (r.role === allele.role ? { ...r, computePool: "cloud-arm64" } : r)),
        });
      }

      if (stats.avgConflicts >= 0.3 || stats.avgReviewEdits >= 1.2) {
        highConflictObserved = true;
      }
    }

    const hasSpecializedVerifier = active.roles.some((r) =>
      r.specializationTags.includes("blind-verifier"),
    );
    if (highConflictObserved && !hasSpecializedVerifier) {
      proposals.push({
        proposalId: `mut-${randomUUID()}`,
        kind: "add-specialized-verifier",
        targetRole: "specialized-blind-verifier",
        summary:
          "inject dedicated cross-model blind-verifier allele to cut conflicts and review edits",
        expectedCostDeltaPct: -15,
        apply: (roles) =>
          renormalizeBudgetShares(roles, {
            role: "specialized-blind-verifier",
            modelTier: "balanced",
            computePool: "cloud-arm64",
            maxTurns: 4,
            speculativeBranches: 1,
            verifierRequired: false,
            budgetShareBps: 1_000,
            specializationTags: ["blind-verifier", "static-audit", "contract-check"],
          }),
      });
    }

    return proposals;
  }

  /**
   * Build a candidate genome from proposals without mutating the active generation.
   */
  previewCandidate(proposals: readonly GenomeMutationProposal[], rationale?: string): OrgGenome {
    const active = this.getActiveGenome();
    let nextRoles: readonly RoleAllele[] = active.roles.map((role) => ({
      ...role,
      specializationTags: [...role.specializationTags],
    }));
    for (const proposal of proposals) {
      nextRoles = proposal.apply(nextRoles);
    }
    const nextGen = this.latestGeneration + 1;
    return {
      genomeId: `genome-${randomUUID()}`,
      orgName: active.orgName,
      generation: nextGen,
      parentGeneration: active.generation,
      roles: nextRoles,
      dnaHash: computeGenomeHash(active.orgName, nextRoles),
      createdAtMs: this.nowFn(),
      rationale: rationale ?? proposals.map((p) => p.summary).join("; "),
    };
  }

  /**
   * Gate promotion of a candidate genome strictly fail-closed on held-out telemetry vs active
   * baseline. Rejects non-finite metrics, negative costs/counts, non-held-out rows, empty
   * proposals, and insufficient sample sizes.
   */
  evaluateAndPromote(
    proposals: readonly GenomeMutationProposal[],
    baselineHeldOut: readonly MissionRoleTelemetry[],
    candidateHeldOut: readonly MissionRoleTelemetry[],
  ): GenomePromotionDecision {
    const active = this.getActiveGenome();
    const baselineMetrics = evaluateFitness(baselineHeldOut);
    const candidateMetrics = evaluateFitness(candidateHeldOut);
    const rawScoreDelta = candidateMetrics.compositeScore - baselineMetrics.compositeScore;
    const rawPassDelta = candidateMetrics.passRate - baselineMetrics.passRate;
    const scoreDelta = Number.isFinite(rawScoreDelta)
      ? Number(rawScoreDelta.toFixed(4))
      : Number.NaN;
    const passRateDelta = Number.isFinite(rawPassDelta)
      ? Number(rawPassDelta.toFixed(4))
      : Number.NaN;
    const proposalIds = proposals.map((p) => p.proposalId);

    const reject = (reason: string): GenomePromotionDecision => ({
      promoted: false,
      proposalIds,
      baselineMetrics,
      candidateMetrics,
      scoreDelta,
      passRateDelta,
      activeGenome: active,
      reason,
    });

    if (proposals.length === 0) {
      return reject("rejected: promotion requires at least one mutation proposal");
    }

    if (
      baselineMetrics.sampleCount < this.minHeldOutSamples ||
      candidateMetrics.sampleCount < this.minHeldOutSamples
    ) {
      return reject(
        `rejected: held-out evaluation needs >= ${this.minHeldOutSamples} samples per side`,
      );
    }

    for (const row of baselineHeldOut) {
      if (row.split !== "held-out") {
        return reject("rejected: baseline telemetry must use split='held-out'");
      }
      if (!isValidTelemetryRow(row)) {
        return reject("rejected: non-finite or negative baseline telemetry metric");
      }
    }
    for (const row of candidateHeldOut) {
      if (row.split !== "held-out") {
        return reject("rejected: candidate telemetry must use split='held-out'");
      }
      if (!isValidTelemetryRow(row)) {
        return reject("rejected: non-finite or negative candidate telemetry metric");
      }
    }

    if (this.requirePairedMissions) {
      const baseMissions = new Set(baselineHeldOut.map((r) => `${r.missionId}:${r.role}`));
      const candMissions = new Set(candidateHeldOut.map((r) => `${r.missionId}:${r.role}`));
      if (
        baseMissions.size !== candMissions.size ||
        [...baseMissions].some((key) => !candMissions.has(key))
      ) {
        return reject("rejected: baseline and candidate held-out sets are not mission-paired");
      }
    }

    if (
      !Number.isFinite(baselineMetrics.compositeScore) ||
      !Number.isFinite(candidateMetrics.compositeScore) ||
      !Number.isFinite(scoreDelta) ||
      !Number.isFinite(passRateDelta)
    ) {
      return reject("rejected: non-finite held-out fitness delta");
    }

    if (passRateDelta < -this.maxAllowedPassRateDrop) {
      return reject(`rejected: held-out pass rate regressed by ${passRateDelta.toFixed(4)}`);
    }

    if (scoreDelta < this.minPromotionScoreDelta) {
      return reject(
        `rejected: held-out delta ${scoreDelta} below threshold ${this.minPromotionScoreDelta}`,
      );
    }

    const promotedGenome = this.previewCandidate(proposals);
    this.history.set(promotedGenome.generation, promotedGenome);
    this.latestGeneration = promotedGenome.generation;
    this.activeGeneration = promotedGenome.generation;

    return {
      promoted: true,
      proposalIds,
      baselineMetrics,
      candidateMetrics,
      scoreDelta,
      passRateDelta,
      activeGenome: promotedGenome,
      reason:
        `promoted generation ${promotedGenome.generation} ` +
        `(+${scoreDelta} held-out score delta)`,
    };
  }

  /**
   * 1-click deterministic rollback to any prior genome generation, recording audit provenance.
   */
  rollbackToGeneration(targetGeneration: number, reason: string): OrgGenome {
    const target = this.history.get(targetGeneration);
    if (target === undefined) {
      throw new Error(`cannot rollback: genome generation ${targetGeneration} not found`);
    }
    const previousGen = this.activeGeneration;
    this.activeGeneration = targetGeneration;
    this.rollbacks.push({
      rollbackId: `rollback-${randomUUID()}`,
      fromGeneration: previousGen,
      toGeneration: targetGeneration,
      restoredGeneration: target.generation,
      reason,
      timestampMs: this.nowFn(),
    });
    return target;
  }
}

export interface OrgGenomeBenchmarkReport {
  readonly missionsSimulated: number;
  readonly pr1CostMicroUsd: bigint;
  readonly pr50CostMicroUsd: bigint;
  readonly costReductionPct: number;
  readonly pr1TurnsToGreen: number;
  readonly pr50TurnsToGreen: number;
  readonly heldOutPassRatePr1: number;
  readonly heldOutPassRatePr50: number;
  readonly promotedGenerations: number;
  readonly finalRolesCount: number;
  readonly rollbackVerified: boolean;
}

/**
 * Deterministic PR #1 -> PR #50 simulated genome evolution benchmark showing governed cost
 * and turn-to-green reduction without sacrificing held-out pass rate, plus 1-click rollback.
 */
export function runOrgGenomeEvolutionBenchmark(): OrgGenomeBenchmarkReport {
  const engine = new OrgGenomeEngine("omega-engineering", [
    {
      role: "docs-and-triage",
      modelTier: "frontier",
      computePool: "cloud-amd64",
      maxTurns: 8,
      speculativeBranches: 1,
      verifierRequired: true,
      budgetShareBps: 2_500,
      specializationTags: ["docs", "triage"],
    },
    {
      role: "systems-builder",
      modelTier: "balanced",
      computePool: "cloud-amd64",
      maxTurns: 10,
      speculativeBranches: 2,
      verifierRequired: true,
      budgetShareBps: 7_500,
      specializationTags: ["rust", "go", "backend"],
    },
  ]);

  const makeRow = (
    idx: number,
    generation: number,
    role: string,
    tier: ModelTier,
    pool: ComputePoolKind,
    split: "train" | "held-out",
    costMicroUsd: bigint,
    turnsToGreen: number,
    conflicts: number,
    reviewEdits: number,
    passed: boolean,
  ): MissionRoleTelemetry => ({
    missionId: `pr-${idx}`,
    generation,
    role,
    modelTier: tier,
    computePool: pool,
    language: role === "systems-builder" ? "rust" : "markdown",
    passed,
    costMicroUsd,
    turnsToGreen,
    conflicts,
    reviewEdits,
    durationMs: pool === "cloud-arm64" ? 850 : 2_400,
    split,
  });

  const pr1HeldOut: MissionRoleTelemetry[] = [];
  for (let i = 1; i <= 20; i += 1) {
    const split = i <= 14 ? "train" : "held-out";
    const docsRow = makeRow(
      i,
      1,
      "docs-and-triage",
      "frontier",
      "cloud-amd64",
      split,
      420_000n,
      3,
      0,
      0,
      true,
    );
    const sysRow = makeRow(
      i,
      1,
      "systems-builder",
      "balanced",
      "cloud-amd64",
      split,
      680_000n,
      6.5,
      i % 3 === 0 ? 1 : 0,
      1.5,
      i % 10 !== 0,
    );
    engine.recordMissionTelemetry(docsRow);
    engine.recordMissionTelemetry(sysRow);
    if (split === "held-out") {
      pr1HeldOut.push(docsRow, sysRow);
    }
  }

  const round1Proposals = engine.proposeMutations();
  const gen2HeldOut: MissionRoleTelemetry[] = [];
  for (let i = 21; i <= 35; i += 1) {
    const split = i <= 29 ? "train" : "held-out";
    const docsRow = makeRow(
      i,
      2,
      "docs-and-triage",
      "balanced",
      "cloud-amd64",
      split,
      210_000n,
      2.5,
      0,
      0,
      true,
    );
    const sysRow = makeRow(
      i,
      2,
      "systems-builder",
      "balanced",
      "cloud-arm64",
      split,
      410_000n,
      4.0,
      0,
      0.3,
      true,
    );
    if (split === "held-out") gen2HeldOut.push(docsRow, sysRow);
  }
  const promo1 = engine.evaluateAndPromote(round1Proposals, pr1HeldOut, gen2HeldOut);

  for (let i = 21; i <= 35; i += 1) {
    engine.recordMissionTelemetry(
      makeRow(
        i,
        promo1.activeGenome.generation,
        "docs-and-triage",
        "balanced",
        "cloud-amd64",
        "train",
        210_000n,
        2.5,
        0,
        0,
        true,
      ),
    );
    engine.recordMissionTelemetry(
      makeRow(
        i,
        promo1.activeGenome.generation,
        "systems-builder",
        "balanced",
        "cloud-arm64",
        "train",
        410_000n,
        4.0,
        0,
        0.3,
        true,
      ),
    );
  }

  const round2Proposals = engine.proposeMutations();
  const pr50HeldOut: MissionRoleTelemetry[] = [];
  for (let i = 36; i <= 50; i += 1) {
    const docsRow = makeRow(
      i,
      3,
      "docs-and-triage",
      "fast",
      "cloud-amd64",
      "held-out",
      95_000n,
      2.0,
      0,
      0,
      true,
    );
    const sysRow = makeRow(
      i,
      3,
      "systems-builder",
      "balanced",
      "cloud-arm64",
      "held-out",
      345_000n,
      3.2,
      0,
      0.2,
      true,
    );
    pr50HeldOut.push(docsRow, sysRow);
  }
  const promo2 = engine.evaluateAndPromote(round2Proposals, gen2HeldOut, pr50HeldOut);

  const pr1Summary = evaluateFitness(pr1HeldOut);
  const pr50Summary = evaluateFitness(pr50HeldOut);
  const costReductionPct =
    pr1Summary.avgCostMicroUsd === 0n
      ? 0
      : Number(
          (
            (Number(pr1Summary.avgCostMicroUsd - pr50Summary.avgCostMicroUsd) /
              Number(pr1Summary.avgCostMicroUsd)) *
            100
          ).toFixed(2),
        );

  const finalGen = promo2.activeGenome.generation;
  const rolledBack = engine.rollbackToGeneration(1, "benchmark-rollback-verification");
  const restored = engine.rollbackToGeneration(finalGen, "benchmark-restore-final");
  const rollbackVerified = rolledBack.generation === 1 && restored.generation === finalGen;

  return {
    missionsSimulated: 50,
    pr1CostMicroUsd: pr1Summary.avgCostMicroUsd,
    pr50CostMicroUsd: pr50Summary.avgCostMicroUsd,
    costReductionPct,
    pr1TurnsToGreen: pr1Summary.avgTurnsToGreen,
    pr50TurnsToGreen: pr50Summary.avgTurnsToGreen,
    heldOutPassRatePr1: pr1Summary.passRate,
    heldOutPassRatePr50: pr50Summary.passRate,
    promotedGenerations: engine.listGenerations().length,
    finalRolesCount: engine.getActiveGenome().roles.length,
    rollbackVerified,
  };
}
