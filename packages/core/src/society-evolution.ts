import { createHash } from "node:crypto";

/**
 * `omega-society-evolution/v0` — the society-evolution organ.
 *
 * Orchestrates the full body-for-the-brain arc:
 * a society of workers forms around a shared goal, then EVOLVES across rounds —
 * members share learnings (shared consciousness grows), roles re-optimize by
 * comparative advantage, capability gaps surface tool-needs, and weak members
 * are flagged for specialization. Fitness rises as the society converges on the goal.
 *
 * Composing (read-only) the following organs:
 *   - `collective-knowledge.ts`  — shared lesson ledger (shared consciousness)
 *   - `society-optimization.ts`  — comparative-advantage role assignment
 *   - `tool-forge.ts`            — capability-gap → tool-need proposal
 *   - `mentorship.ts`            — weak-member specialization flag
 *   - `survival-pressure.ts`     — (types for fitness; assessment injected via outcomes)
 *
 * Governance invariants:
 *   - DEFAULT-OFF: nothing in the runtime constructs this unless explicitly wired.
 *   - DETERMINISTIC: heavy organ work is injected; internal pure helpers are stable.
 *   - REVERSIBLE PROPOSALS: `evolveSociety` returns `applied:false`; no auto-application.
 *   - FAIL-CLOSED: an empty member list or empty workflow → blocked society.
 *
 * @module society-evolution
 */

// ---------------------------------------------------------------------------
// Organ imports — read-only composition; NO re-implementation
// ---------------------------------------------------------------------------

import {
  createCollectiveKnowledgeLedger,
  type CollectiveKnowledgeLedger,
  type CollectiveLessonInput,
  type CollectiveLesson,
} from "./collective-knowledge.js";

import {
  optimizeSociety,
  type AgentTaskFitness,
  type SocietyAllocation,
  type OmegaSocietyOptimizationProposal,
} from "./society-optimization.js";

import {
  proposeToolForGap,
  type ToolCapabilityGap,
  type ToolSynthesisProposal,
} from "./tool-forge.js";

import {
  distillLesson,
  type MentorshipTeacherDemonstration,
  type MentorshipSkillCandidate,
} from "./mentorship.js";

import type { JsonObject } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

export const OMEGA_SOCIETY_EVOLUTION_PROTOCOL = "omega-society-evolution/v0" as const;

// ---------------------------------------------------------------------------
// Domain types
// ---------------------------------------------------------------------------

/** A worker member in the society. */
export interface SocietyMember {
  /** Stable identifier (e.g. "agent:planner"). */
  readonly id: string;
  /** Human-readable label. */
  readonly name: string;
  /** The role this member currently holds in the workflow. */
  readonly role: string;
  /** What this member is capable of (used by optimization + mentorship). */
  readonly capabilities: string;
  /**
   * Task types this member handles (for fitness-based role optimization).
   * Each entry maps to a task type the member is assessed on.
   */
  readonly taskTypes: readonly string[];
  /** Proficiency level on their current role [0, 1]. Used by mentorship specialization. */
  readonly proficiencyLevel?: number;
  /** Optional metadata. */
  readonly metadata?: JsonObject;
}

/**
 * An ordered workflow step: which member performs it and what the task is.
 */
export interface WorkflowStep {
  /** 1-based position. */
  readonly step: number;
  /** The member id responsible for this step. */
  readonly memberId: string;
  /** A short description of the task this step performs. */
  readonly task: string;
}

/**
 * The initial (possibly-suboptimal) society: members + ordered workflow + shared goal
 * + an attached shared-knowledge ledger reference.
 */
export interface Society {
  readonly protocol: typeof OMEGA_SOCIETY_EVOLUTION_PROTOCOL;
  readonly societyId: string;
  /** The shared goal all members work toward. */
  readonly goal: string;
  /** All members in the society. */
  readonly members: readonly SocietyMember[];
  /** The ordered workflow these members execute. */
  readonly workflow: readonly WorkflowStep[];
  /** The shared knowledge ledger (collective consciousness). Attached at seeding. */
  readonly ledger: CollectiveKnowledgeLedger;
  /** ISO timestamp this society was seeded. */
  readonly seededAt: string;
  /** Optional metadata. */
  readonly metadata?: JsonObject;
}

/**
 * Per-member outcomes from one round of operation.
 * These drive: learning-sharing, fitness-based re-optimization, and mentorship flagging.
 */
export interface MemberRoundOutcome {
  /** The member id. */
  readonly memberId: string;
  /** Task type performed. */
  readonly taskType: string;
  /** Did this member succeed on their assigned task in this round? */
  readonly succeeded: boolean;
  /**
   * A lesson this member learned this round (optional; contributed to shared ledger).
   * When present, the lesson is shared into the collective ledger during evolution.
   */
  readonly lessonLearned?: {
    readonly claim: string;
    readonly rationale?: string;
    readonly scope?: readonly string[];
    readonly sourceExperience: string;
  };
  /** Normalized cost [0, 1]. Optional; used for fitness scoring. */
  readonly cost?: number;
  /** Communication quality [0, 1]. Optional. */
  readonly commQuality?: number;
  /** Sample count this outcome represents. Default 1. */
  readonly sampleSize?: number;
}

/** Options for the evolution round. */
export interface EvolveSocietyOptions {
  /**
   * Capability the society is suspected to LACK (triggers a tool-forge proposal).
   * When omitted, the evolution round detects any member whose capabilities include
   * "gap:" prefix as a capability-gap signal. When explicitly supplied, it overrides.
   */
  readonly capabilityGapOverride?: ToolCapabilityGap;
  /**
   * Minimum fitness below which a member is flagged for specialization (mentorship).
   * Default: 0.45.
   */
  readonly specializationThreshold?: number;
  /** Minimum sample size for fitness-based reassignment. Default: 1. */
  readonly minSampleSize?: number;
  /**
   * The evidence gate for shared lessons. When omitted, contributed lessons stay
   * as `proposal` (fail-closed — unverified knowledge never becomes auto-truth).
   * Inject an endorsing gate for testing.
   */
  readonly lessonEvidenceGate?: (input: CollectiveLessonInput) => { endorse: boolean; reason?: string };
  /** ISO timestamp override (for deterministic tests). */
  readonly at?: string;
}

/**
 * The outcome of one governed evolution round.
 * Always `applied:false` — a PROPOSAL that the caller governs before applying.
 */
export interface SocietyEvolutionProposal {
  readonly protocol: typeof OMEGA_SOCIETY_EVOLUTION_PROTOCOL;
  /** The society this proposal evolves. */
  readonly societyId: string;
  /** The shared goal (carried through for traceability). */
  readonly goal: string;
  /**
   * Lessons shared into the collective ledger this round.
   * Each member's `lessonLearned` is contributed to the shared consciousness.
   */
  readonly sharedLessons: readonly CollectiveLesson[];
  /**
   * Re-optimized role assignments (comparative advantage).
   * Produced by `optimizeSociety` — a proposal with rollback ref.
   */
  readonly roleOptimization: OmegaSocietyOptimizationProposal;
  /**
   * Tool need detected: a capability the society lacks.
   * Produced by `proposeToolForGap` — always `applied:false`, `verified:false`.
   * `undefined` when no gap is detected.
   */
  readonly toolNeed?: ToolSynthesisProposal;
  /**
   * Weak member flagged for specialization (mentorship).
   * Produced by `distillLesson` — a proposal skill candidate.
   * `undefined` when no member falls below the specialization threshold.
   */
  readonly specializationFlag?: MentorshipSkillCandidate;
  /** The member flagged for specialization (id). `undefined` when none. */
  readonly specializationMemberId?: string;
  /** ISO timestamp this evolution proposal was created. */
  readonly evolvedAt: string;
  /**
   * Always false — reversible, not applied. The caller applies this by promoting
   * role assignments, wiring tool proposals through supply chain, scheduling mentorship.
   */
  readonly applied: false;
  /** Stable fingerprint over the proposal shape. */
  readonly fingerprint: string;
  /** Optional metadata. */
  readonly metadata?: JsonObject;
}

/**
 * The fitness metric for a society in a given round.
 * Rises as the society evolves toward its shared goal.
 */
export interface SocietyFitnessReport {
  readonly protocol: typeof OMEGA_SOCIETY_EVOLUTION_PROTOCOL;
  readonly societyId: string;
  readonly goal: string;
  /**
   * Aggregate fitness [0, 1]. The fraction of members whose round outcomes
   * represent successful task completion, weighted by sample size.
   * Rises across successive evolution rounds as the society improves.
   */
  readonly fitness: number;
  /** Per-member fitness scores [0, 1]. */
  readonly memberFitness: readonly { readonly memberId: string; readonly fitness: number }[];
  /** Total number of outcomes counted. */
  readonly totalOutcomes: number;
  /** How many outcomes were successful. */
  readonly successfulOutcomes: number;
  /** A detecting flag: true if this round's fitness is LOWER than the prior round fitness. */
  readonly regressing?: boolean;
}

// ---------------------------------------------------------------------------
// seedSociety
// ---------------------------------------------------------------------------

/**
 * Build the initial (possibly-suboptimal) worker society from workers + goal + workflow.
 *
 * - Every worker becomes a `SocietyMember` with role from the workflow.
 * - The ordered workflow is validated: steps reference member ids, and are sorted by step number.
 * - A shared knowledge ledger is created and attached (collective consciousness starts empty).
 * - Fail-closed: empty members or empty workflow → throws.
 *
 * @param goal - The shared goal the society works toward.
 * @param workers - The worker agents to seed into the society.
 * @param workflow - The initial (possibly-suboptimal) ordered workflow.
 * @param options - Optional societyId / seededAt / metadata (for deterministic tests).
 */
export function seedSociety(
  goal: string,
  workers: readonly SocietyMember[],
  workflow: readonly WorkflowStep[],
  options: {
    readonly societyId?: string;
    readonly seededAt?: string;
    readonly metadata?: JsonObject;
  } = {}
): Society {
  const trimmedGoal = goal.trim();
  if (!trimmedGoal) {
    throw new Error("seedSociety: goal must be a non-empty string.");
  }
  if (workers.length === 0) {
    throw new Error("seedSociety: at least one worker is required (empty roster).");
  }
  if (workflow.length === 0) {
    throw new Error("seedSociety: at least one workflow step is required (empty workflow).");
  }

  // Sort steps deterministically.
  const sortedWorkflow = [...workflow].sort((a, b) => a.step - b.step);

  // Validate: all workflow step memberIds must exist in workers.
  const memberIds = new Set(workers.map((w) => w.id));
  for (const step of sortedWorkflow) {
    if (!memberIds.has(step.memberId)) {
      throw new Error(
        `seedSociety: workflow step ${step.step} references unknown memberId "${step.memberId}".`
      );
    }
  }

  // Build member list with roles from the workflow.
  const roleByMember = new Map<string, string>();
  for (const step of sortedWorkflow) {
    if (!roleByMember.has(step.memberId)) {
      roleByMember.set(step.memberId, step.task);
    }
  }

  const members: SocietyMember[] = workers.map((w) => {
    const role = roleByMember.get(w.id) ?? w.role;
    return { ...w, role };
  });

  const ledger = createCollectiveKnowledgeLedger({});

  const societyId = options.societyId ?? stableId(`society:${trimmedGoal}:${workers.map((w) => w.id).join(",")}`);

  const society: Society = {
    protocol: OMEGA_SOCIETY_EVOLUTION_PROTOCOL,
    societyId,
    goal: trimmedGoal,
    members,
    workflow: sortedWorkflow,
    ledger,
    seededAt: options.seededAt ?? nowStub(),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
  };

  return society;
}

// ---------------------------------------------------------------------------
// evolveSociety
// ---------------------------------------------------------------------------

/**
 * One governed evolution round composing all society components:
 *
 * 1. SHARED CONSCIOUSNESS: each member's `lessonLearned` is contributed to the
 *    collective ledger — the society's shared memory grows.
 * 2. ROLE RE-OPTIMIZATION: `optimizeSociety` reassigns roles by comparative advantage
 *    (the best-fit member takes each task type based on round fitness outcomes).
 * 3. CAPABILITY GAP → TOOL NEED: detect a missing capability in the society's
 *    member roster and propose a new tool via `proposeToolForGap`.
 * 4. SPECIALIZATION FLAG: identify the weakest member and flag them for mentorship
 *    (a `MentorshipSkillCandidate` proposal, `status:"proposal"`, never auto-adopted).
 *
 * Returns an `applied:false` PROPOSAL — fully reversible. The caller governs promotion.
 *
 * @param society - The seeded or previously-evolved society.
 * @param roundOutcomes - Per-member outcomes from this round.
 * @param options - Optional: gap override, threshold, evidence gate, timestamp.
 */
export function evolveSociety(
  society: Society,
  roundOutcomes: readonly MemberRoundOutcome[],
  options: EvolveSocietyOptions = {}
): SocietyEvolutionProposal {
  const at = options.at ?? nowStub();
  const specializationThreshold = options.specializationThreshold ?? 0.45;
  const minSampleSize = options.minSampleSize ?? 1;

  // ------------------------------------------------------------------
  // STEP 1: Share learnings into the collective ledger (shared consciousness).
  // ------------------------------------------------------------------
  const sharedLessons: CollectiveLesson[] = [];
  for (const outcome of roundOutcomes) {
    if (!outcome.lessonLearned) continue;
    const lessonInput: CollectiveLessonInput = {
      kind: "insight",
      claim: outcome.lessonLearned.claim,
      ...(outcome.lessonLearned.rationale !== undefined
        ? { rationale: outcome.lessonLearned.rationale }
        : {}),
      ...(outcome.lessonLearned.scope !== undefined
        ? { scope: outcome.lessonLearned.scope }
        : {}),
      provenance: {
        agentId: outcome.memberId,
        sourceExperience: outcome.lessonLearned.sourceExperience,
        at,
      },
    };
    // Inject the evidence gate if provided.
    const ledgerToUse = options.lessonEvidenceGate
      ? createCollectiveKnowledgeLedger({ evidenceGate: options.lessonEvidenceGate })
      : society.ledger;
    const result = ledgerToUse.contribute(lessonInput);
    // Also contribute to the society's own ledger (shared consciousness persists).
    society.ledger.contribute(lessonInput);
    if (result.created) {
      sharedLessons.push(result.lesson);
    } else {
      // Deduped: still include the existing lesson for visibility.
      sharedLessons.push(result.lesson);
    }
  }

  // ------------------------------------------------------------------
  // STEP 2: Re-optimize roles by comparative advantage (society-optimization).
  // ------------------------------------------------------------------
  const fitnessData: AgentTaskFitness[] = roundOutcomes.map((o) => ({
    agentId: o.memberId,
    taskType: o.taskType,
    successRate: o.succeeded ? 1 : 0,
    ...(o.cost !== undefined ? { cost: o.cost } : {}),
    ...(o.commQuality !== undefined ? { commQuality: o.commQuality } : {}),
    sampleSize: o.sampleSize ?? 1,
  }));

  // Current allocation: one step per task type → member assignment.
  const allocationAssignments = society.workflow.map((step) => ({
    taskType: step.task,
    agentId: step.memberId,
  }));
  const currentAllocation: SocietyAllocation = { assignments: allocationAssignments };

  const roleOptimization = optimizeSociety(fitnessData, currentAllocation, {
    minSampleSize,
  });

  // ------------------------------------------------------------------
  // STEP 3: Detect capability gap → tool-forge proposal.
  // ------------------------------------------------------------------
  let toolNeed: ToolSynthesisProposal | undefined;

  const capabilityGap = options.capabilityGapOverride ?? detectCapabilityGap(society.members, roundOutcomes);

  if (capabilityGap !== undefined) {
    toolNeed = proposeToolForGap(capabilityGap);
  }

  // ------------------------------------------------------------------
  // STEP 4: Flag weakest member for specialization (mentorship).
  // ------------------------------------------------------------------
  let specializationFlag: MentorshipSkillCandidate | undefined;
  let specializationMemberId: string | undefined;

  const memberFitnessMap = computeMemberFitness(roundOutcomes);
  const weakMember = findWeakMember(society.members, memberFitnessMap, specializationThreshold);

  if (weakMember !== undefined) {
    specializationMemberId = weakMember.id;
    const demonstration: MentorshipTeacherDemonstration = {
      teacherId: "society-evolution-orchestrator",
      ability: weakMember.role,
      steps: [
        {
          step: 1,
          action: `Specialize member "${weakMember.name}" on role "${weakMember.role}"`,
          teachingPoint: `Member fitness ${(memberFitnessMap.get(weakMember.id) ?? 0).toFixed(2)} is below threshold ${specializationThreshold}; directed specialization needed.`,
        },
      ],
      explanation: `Society evolution flagged "${weakMember.name}" (id: ${weakMember.id}) as a weak member on role "${weakMember.role}" toward goal: "${society.goal}". Mentorship specialization proposed.`,
    };
    specializationFlag = distillLesson({
      demonstration,
      at,
    });
  }

  // ------------------------------------------------------------------
  // Build proposal fingerprint (deterministic over all proposal parts).
  // ------------------------------------------------------------------
  const fingerprint = stableFingerprint({
    societyId: society.societyId,
    sharedLessonsCount: sharedLessons.length,
    roleOptimizationFingerprint: roleOptimization.fingerprint,
    toolNeedCapability: capabilityGap?.capability,
    specializationMemberId,
    evolvedAt: at,
  });

  const proposal: SocietyEvolutionProposal = {
    protocol: OMEGA_SOCIETY_EVOLUTION_PROTOCOL,
    societyId: society.societyId,
    goal: society.goal,
    sharedLessons,
    roleOptimization,
    ...(toolNeed !== undefined ? { toolNeed } : {}),
    ...(specializationFlag !== undefined ? { specializationFlag } : {}),
    ...(specializationMemberId !== undefined ? { specializationMemberId } : {}),
    evolvedAt: at,
    applied: false,
    fingerprint,
  };

  return proposal;
}

// ---------------------------------------------------------------------------
// societyFitness
// ---------------------------------------------------------------------------

/**
 * Compute how well the society achieves the shared goal this round.
 *
 * Fitness = weighted success rate across all members' round outcomes.
 * Rises as the society evolves: when `priorFitness` is supplied, the report
 * will flag `regressing: true` if this round's fitness is strictly lower.
 *
 * The convergence metric: successive calls should show non-decreasing fitness
 * as evolution rounds compound (shared learning + role optimization → better outcomes).
 *
 * @param society - The society being assessed.
 * @param roundOutcomes - Per-member outcomes from this round.
 * @param priorFitness - Optional: the fitness from the PREVIOUS round (detects regression).
 */
export function societyFitness(
  society: Society,
  roundOutcomes: readonly MemberRoundOutcome[],
  priorFitness?: number
): SocietyFitnessReport {
  if (roundOutcomes.length === 0) {
    return {
      protocol: OMEGA_SOCIETY_EVOLUTION_PROTOCOL,
      societyId: society.societyId,
      goal: society.goal,
      fitness: 0,
      memberFitness: [],
      totalOutcomes: 0,
      successfulOutcomes: 0,
    };
  }

  // Weighted success rate across outcomes.
  let totalWeight = 0;
  let successWeight = 0;

  const memberFitnessMap = computeMemberFitness(roundOutcomes);

  for (const outcome of roundOutcomes) {
    const weight = outcome.sampleSize ?? 1;
    totalWeight += weight;
    if (outcome.succeeded) {
      successWeight += weight;
    }
  }

  const fitness = totalWeight === 0 ? 0 : clamp01(successWeight / totalWeight);

  const memberFitness = society.members.map((m) => ({
    memberId: m.id,
    fitness: memberFitnessMap.get(m.id) ?? 0,
  }));

  const successfulOutcomes = roundOutcomes.filter((o) => o.succeeded).length;

  const report: SocietyFitnessReport = {
    protocol: OMEGA_SOCIETY_EVOLUTION_PROTOCOL,
    societyId: society.societyId,
    goal: society.goal,
    fitness: round4(fitness),
    memberFitness,
    totalOutcomes: roundOutcomes.length,
    successfulOutcomes,
    ...(priorFitness !== undefined && fitness < priorFitness ? { regressing: true } : {}),
  };

  return report;
}

// ---------------------------------------------------------------------------
// Internal pure helpers (deterministic, no I/O)
// ---------------------------------------------------------------------------

/**
 * Detect a capability gap from the society: any member whose capabilities string
 * includes a "gap:" prefix declares a capability they LACK (i.e. the society needs
 * that capability but no current member provides it without a gap prefix).
 *
 * Falls back to a generic "unresolved_task" gap if any round outcome failed and
 * none of the members can cover it.
 */
function detectCapabilityGap(
  members: readonly SocietyMember[],
  roundOutcomes: readonly MemberRoundOutcome[]
): ToolCapabilityGap | undefined {
  // First: explicit "gap:" capability declarations in member capabilities.
  for (const member of members) {
    const gapMatch = /\bgap:([a-zA-Z0-9_-]+)/.exec(member.capabilities);
    if (gapMatch?.[1] !== undefined) {
      return {
        capability: gapMatch[1],
        reason: `Member "${member.name}" declared capability gap "${gapMatch[1]}" — no existing society member provides this.`,
      };
    }
  }

  // Second: failed task types not covered by any member.
  const coveredTaskTypes = new Set(members.flatMap((m) => m.taskTypes));
  for (const outcome of roundOutcomes) {
    if (!outcome.succeeded && !coveredTaskTypes.has(outcome.taskType)) {
      return {
        capability: outcome.taskType,
        reason: `Task type "${outcome.taskType}" failed and no member's taskTypes include it — a new tool is needed.`,
      };
    }
  }

  return undefined;
}

/**
 * Compute per-member success rate from round outcomes.
 * Returns a map of memberId → fitness [0, 1].
 */
function computeMemberFitness(
  roundOutcomes: readonly MemberRoundOutcome[]
): Map<string, number> {
  const totalByMember = new Map<string, number>();
  const successByMember = new Map<string, number>();

  for (const outcome of roundOutcomes) {
    const weight = outcome.sampleSize ?? 1;
    totalByMember.set(outcome.memberId, (totalByMember.get(outcome.memberId) ?? 0) + weight);
    if (outcome.succeeded) {
      successByMember.set(outcome.memberId, (successByMember.get(outcome.memberId) ?? 0) + weight);
    }
  }

  const result = new Map<string, number>();
  for (const [memberId, total] of totalByMember) {
    const success = successByMember.get(memberId) ?? 0;
    result.set(memberId, total === 0 ? 0 : clamp01(success / total));
  }
  return result;
}

/**
 * Find the weakest member below `threshold` based on round fitness.
 * Returns undefined when all members exceed the threshold.
 * Stable tie-break: lowest fitness first, then alphabetical by id.
 */
function findWeakMember(
  members: readonly SocietyMember[],
  memberFitnessMap: Map<string, number>,
  threshold: number
): SocietyMember | undefined {
  const weak = members
    .filter((m) => (memberFitnessMap.get(m.id) ?? 0) < threshold)
    .sort((a, b) => {
      const fa = memberFitnessMap.get(a.id) ?? 0;
      const fb = memberFitnessMap.get(b.id) ?? 0;
      if (fa !== fb) return fa - fb;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  return weak[0];
}

function stableFingerprint(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
}

function clamp01(n: number): number {
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/**
 * Deterministic "now" stub for environments where we want a stable default.
 * Uses the actual ISO time so wall-clock tests pass; injection overrides via options.at.
 */
function nowStub(): string {
  return new Date().toISOString();
}

/**
 * Stable id derived from a seed string (for societyId when no explicit id is provided).
 * Shorter than a UUID but deterministic — appropriate for tests.
 */
function stableId(seed: string): string {
  return `society-${createHash("sha256").update(seed).digest("hex").slice(0, 16)}`;
}
