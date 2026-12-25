/**
 * agent-version-promotion.ts
 *
 * Protocol: omega-agent-version-promotion/v0
 *
 * Program: omega-living-agents (docs/programs/omega-living-agents/) — PHASE 3: the GOVERNED PROMOTION GATE — the
 * *selection by reality* step. Phase 2 (`agent-improvement-cycle.ts`) produced a {@link CandidateVersion} (the
 * *variation*); this module decides whether that candidate is allowed to become the deployed agent's new active
 * version, and records the decision so it is reversible.
 *
 * It COMPOSES the already-shipped self-learning machinery; it re-implements NONE of it (no live twins):
 *   1. **Held-out replay** — `held-out-eval` scores the candidate spec on a RESERVED slice of the agent's own past
 *      tasks (producer-independent: each task is graded by the injected scorer against a host-side reference, never
 *      the candidate's opinion). The SAME slice scores the active spec, so the comparison is apples-to-apples.
 *   2. **Anti-forgetting** — `self-learning-replay-gate` re-checks the candidate against PAST-PASSING fixtures; any
 *      earlier competency that regresses ⇒ reject. This is the load-bearing guard against silent forgetting.
 *   3. **Robust improvement** — `bayesian-population-improvement` (`probBetter` over Beta posteriors): promote ONLY
 *      when P(candidate > active) ≥ 0.95 on the held-out slice. A lucky small-sample win does NOT clear the bar.
 *   4. **Record + advance** — on all-pass, materialise the new spec via `applyAgentSpecModification` (itself the
 *      adaptation gate; we assert it promotes) and write a `lineage-dag` node whose `meta` snapshots the full new
 *      `AgentSpec`. The lineage DAG IS the version store: the newest promoted node is the active version, and
 *      `rollback` restores any prior node's snapshot.
 *
 * Invariants (mirror 03-architecture.md §"Invariants & where enforced"):
 * - **Fail-closed:** the three gates are computed FIRST; any gate throwing ⇒ `{ decision: "reject" }` with ZERO
 *   writes (no lineage node, activeVersion untouched). Compute-then-mutate: nothing is mutated until all-pass.
 * - **Execution-grounded:** the gate reads only execution-graded held-out results — never a producer self-score.
 * - **Reversible:** every promotion is a lineage node; `rollback` walks the DAG and restores the prior snapshot.
 * - **Byte-identical default:** reject ⇒ the agent is returned unchanged (===-identical fields).
 * - **Typed boundary:** explicit input/output/deps interfaces; no `Record<string, unknown>` across the edge.
 */

import {
  applyAgentSpecModification,
  type AgentSpecModificationProposal
} from "./agent-self-modification.js";
import type { CandidateVersion } from "./agent-improvement-cycle.js";
import { deployedAgentToSpec } from "./agent-improvement-cycle.js";
import type { DeployedAgent } from "./deployed-agent.js";
import {
  runHeldOutEval,
  type HeldOutEvalSummary,
  type SolveFn
} from "./held-out-eval.js";
import { normalizedExactMatchScorer } from "./held-out-answer-verifier.js";
import {
  runOmegaSelfLearningReplayGate,
  type OmegaReplayEvaluator,
  type OmegaReplayFixture,
  type OmegaSelfLearningReplayGate
} from "./self-learning-replay-gate.js";
import {
  betaPosteriorFromCounts,
  probBetter,
  type BayesianSampler,
  type BayesianSourceVersion
} from "./bayesian-population-improvement.js";
import {
  createLineageDag,
  type LineageDag,
  type LineageNode
} from "./lineage-dag.js";
import type { OmegaHoldoutResult } from "./adaptation-promotion-gate.js";
import type { AgentSpec, JsonObject } from "./types.js";

// ---------------------------------------------------------------------------
// Protocol constant
// ---------------------------------------------------------------------------

export const OMEGA_AGENT_VERSION_PROMOTION_PROTOCOL =
  "omega-agent-version-promotion/v0" as const;

/** P(candidate > active) the candidate must clear to be a ROBUST win (no lucky small-sample promotion). */
export const DEFAULT_ROBUST_PROMOTION_THRESHOLD = 0.95;

// ---------------------------------------------------------------------------
// Held-out slice (the reserved tasks the gate replays on)
// ---------------------------------------------------------------------------

/**
 * A reserved past task the gate replays both specs on. Carries the held-out reference (gold/reward) for the
 * harness; the SOLVER never receives it (`held-out-eval` withholds it structurally). `pastPassing` marks tasks
 * the ACTIVE version already passed — the anti-forgetting set: if the candidate breaks any of these it is rejected.
 */
export interface HeldOutSliceTask {
  readonly id: string;
  readonly question: string;
  readonly level?: number;
  /** The held-out reference the injected scorer grades against (gold answer / reward / accept token). */
  readonly reference: string;
  /** The capability cluster this task guards (for the anti-forgetting receipt). Defaults to `"general"`. */
  readonly capability?: string;
  /** True when the active version already passes this task — i.e. a competency the candidate must not forget. */
  readonly pastPassing?: boolean;
}

export interface HeldOutSlice {
  readonly tasks: readonly HeldOutSliceTask[];
}

// ---------------------------------------------------------------------------
// Injected ports (defaults compose the real shipped modules; tests fake only the solver/sampler)
// ---------------------------------------------------------------------------

/**
 * Score one spec on the held-out slice. The default wiring runs the injected {@link SolveFn} for the spec through
 * `runHeldOutEval` (producer-independent grading); a test injects a deterministic per-task verdict map. We do NOT
 * re-implement how a spec is executed — the runner is injected.
 */
export type SpecReplayer = (
  spec: AgentSpec,
  slice: HeldOutSlice
) => Promise<HeldOutEvalSummary> | HeldOutEvalSummary;

/**
 * Build a {@link SpecReplayer} that COMPOSES `runHeldOutEval` (the framework's producer-independent held-out loop)
 * over a caller-supplied solver factory. The factory turns a spec into a {@link SolveFn}; `runHeldOutEval` then
 * solves each slice task with the gold STRUCTURALLY withheld and grades it against the task's `reference` via the
 * (default exact-match) scorer. This is the real default wiring; tests may inject a deterministic `replay` instead.
 */
export function makeHeldOutReplayer(
  solverFor: (spec: AgentSpec) => SolveFn,
  scorer = normalizedExactMatchScorer()
): SpecReplayer {
  return (spec: AgentSpec, slice: HeldOutSlice) =>
    runHeldOutEval({
      tasks: slice.tasks.map((t) => ({
        id: t.id,
        question: t.question,
        ...(t.level !== undefined ? { level: t.level } : {})
      })),
      solve: solverFor(spec),
      scorer,
      sourceOf: (task) => {
        const ref = slice.tasks.find((t) => t.id === task.id)?.reference ?? "";
        return () => ({ kind: "answer", gold: ref });
      }
    });
}

export interface PromotionDeps {
  /** Replays a spec on the held-out slice → a {@link HeldOutEvalSummary}. REQUIRED (it performs the execution). */
  readonly replay: SpecReplayer;
  /** Injected RNG for the Bayesian robust check — a seeded sampler keeps `probBetter` deterministic in tests. */
  readonly sampler: BayesianSampler;
  /**
   * The lineage DAG that doubles as the version store. The genesis node (id = agent's `activeVersion`) MUST already
   * be present; promotions append children, and `rollback` reads snapshots back. Threaded so promotion state is
   * durable + auditable OUTSIDE this call (Phase 1 built no version store on purpose).
   */
  readonly lineage: LineageDag;
  /** P(candidate>active) bar (default {@link DEFAULT_ROBUST_PROMOTION_THRESHOLD}). */
  readonly robustThreshold?: number;
  /** Posterior draws for `probBetter` (default = the module's own default; lower in tests for speed). */
  readonly posteriorDraws?: number;
  /** Caller-supplied ISO timestamp (purity); forwarded to the materialise gate. */
  readonly at?: string;
}

export interface EvaluatePromotionInput {
  readonly agent: DeployedAgent;
  readonly candidate: CandidateVersion;
  readonly heldOut: HeldOutSlice;
  readonly deps: PromotionDeps;
}

// ---------------------------------------------------------------------------
// Evidence (the typed audit record of the decision — explicit, no Record<string,unknown>)
// ---------------------------------------------------------------------------

export interface HeldOutComparisonEvidence {
  readonly active: { readonly passed: number; readonly total: number };
  readonly candidate: { readonly passed: number; readonly total: number };
}

export interface RobustEvidence {
  /** P(candidate > active) from `probBetter` over the held-out Beta posteriors. */
  readonly probCandidateBetter: number;
  readonly threshold: number;
  readonly cleared: boolean;
}

export interface PromotionEvidence {
  readonly protocol: typeof OMEGA_AGENT_VERSION_PROMOTION_PROTOCOL;
  readonly agentId: string;
  readonly baseVersion: string;
  /** Which stage produced the verdict — pinpoints WHY a candidate was rejected (or that it passed). */
  readonly stage: "held-out" | "anti-forgetting" | "robust" | "materialise" | "promoted";
  readonly heldOut: HeldOutComparisonEvidence;
  readonly antiForgetting: {
    readonly decision: OmegaSelfLearningReplayGate["decision"];
    readonly regressedCapabilities: readonly string[];
  };
  readonly robust: RobustEvidence;
  readonly reasons: readonly string[];
  /** Set when the decision is `reject` due to a thrown gate (fail-closed). */
  readonly error?: string;
}

export interface PromotionResult {
  readonly decision: "promote" | "reject";
  readonly evidence: PromotionEvidence;
  /** The lineage node written on promote (the new active version). Absent on reject. */
  readonly lineageNode?: LineageNode;
}

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

/**
 * Evaluate whether {@link EvaluatePromotionInput.candidate} may become the agent's new active version.
 *
 * Compute-then-mutate, fail-closed: the THREE gates are computed first (held-out replay → anti-forgetting →
 * robust). Any gate that throws ⇒ `{ decision: "reject" }`, ZERO writes. Only on all-pass is the new spec
 * materialised (`applyAgentSpecModification`, asserted to promote) and a lineage node written; the caller advances
 * `activeVersion` to `lineageNode.id`. On reject the agent is untouched and `lineageNode` is absent.
 */
export async function evaluatePromotion(
  input: EvaluatePromotionInput
): Promise<PromotionResult> {
  const { agent, candidate, heldOut, deps } = input;
  const threshold = deps.robustThreshold ?? DEFAULT_ROBUST_PROMOTION_THRESHOLD;

  const activeSpec = deployedAgentToSpec(agent);

  // --- compute all three gates FIRST; any throw ⇒ fail-closed reject, no writes ---------------------------------
  let computed: GateComputation;
  try {
    computed = await computeGates(activeSpec, candidate, heldOut, deps, threshold);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return reject(agent, candidate, "materialise", {
      heldOut: emptyComparison(),
      antiForgetting: { decision: "reject", regressedCapabilities: [] },
      robust: { probCandidateBetter: 0, threshold, cleared: false },
      reasons: [`gate error — fail-closed reject: ${message}`],
      error: message
    });
  }

  // --- gate 1: held-out improvement bar must even be reachable (robust check is the real bar) -------------------
  // (held-out summary is carried into evidence regardless; the binding verdicts are anti-forgetting + robust.)

  // --- gate 2: anti-forgetting — any past-passing competency regressed ⇒ reject (LOAD-BEARING) ------------------
  if (computed.antiForgetting.decision !== "promote") {
    return reject(agent, candidate, "anti-forgetting", {
      heldOut: computed.comparison,
      antiForgetting: {
        decision: computed.antiForgetting.decision,
        regressedCapabilities: computed.antiForgetting.regressedCapabilities
      },
      robust: computed.robust,
      reasons: [
        "anti-forgetting gate rejected: past-passing competency regressed",
        ...computed.antiForgetting.reasons
      ]
    });
  }

  // --- gate 3: robust improvement — P(candidate>active) < threshold ⇒ reject (no lucky-sample) ------------------
  if (!computed.robust.cleared) {
    return reject(agent, candidate, "robust", {
      heldOut: computed.comparison,
      antiForgetting: {
        decision: computed.antiForgetting.decision,
        regressedCapabilities: computed.antiForgetting.regressedCapabilities
      },
      robust: computed.robust,
      reasons: [
        `not a robust improvement: P(candidate>active)=${computed.robust.probCandidateBetter.toFixed(4)} < ${threshold}`
      ]
    });
  }

  // --- all gates passed: materialise the new spec, then RECORD it as a lineage node -----------------------------
  let materialisedSpec: AgentSpec;
  try {
    materialisedSpec = materialiseCandidateSpec(activeSpec, candidate.spec, computed, deps.at);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return reject(agent, candidate, "materialise", {
      heldOut: computed.comparison,
      antiForgetting: {
        decision: computed.antiForgetting.decision,
        regressedCapabilities: computed.antiForgetting.regressedCapabilities
      },
      robust: computed.robust,
      reasons: [`materialisation failed — fail-closed reject: ${message}`],
      error: message
    });
  }

  const lineageNode = appendPromotionNode(deps.lineage, agent, computed, materialisedSpec);

  const evidence: PromotionEvidence = {
    protocol: OMEGA_AGENT_VERSION_PROMOTION_PROTOCOL,
    agentId: agent.agentId,
    baseVersion: agent.activeVersion,
    stage: "promoted",
    heldOut: computed.comparison,
    antiForgetting: {
      decision: computed.antiForgetting.decision,
      regressedCapabilities: computed.antiForgetting.regressedCapabilities
    },
    robust: computed.robust,
    reasons: [
      `promoted to ${lineageNode.id}: held-out ${computed.comparison.candidate.passed}/${computed.comparison.candidate.total}` +
        ` vs active ${computed.comparison.active.passed}/${computed.comparison.active.total}`,
      `robust: P(candidate>active)=${computed.robust.probCandidateBetter.toFixed(4)} ≥ ${threshold}`,
      "anti-forgetting: no past-passing competency regressed"
    ]
  };

  return { decision: "promote", evidence, lineageNode };
}

// ---------------------------------------------------------------------------
// rollback — restore a prior active version from the lineage DAG
// ---------------------------------------------------------------------------

export interface RollbackResult {
  /** The agent with `activeVersion` restored to `versionId` (all other fields untouched). */
  readonly agent: DeployedAgent;
  /** The lineage node restored to (carries the prior spec snapshot in `meta.spec`). */
  readonly restoredNode: LineageNode;
  /** The exact spec snapshot the restored version serves — lossless, read back from the node. */
  readonly restoredSpec: AgentSpec;
}

/**
 * Restore a deployed agent to a PRIOR version recorded in the lineage DAG. The DAG is the version store, so
 * `versionId` must be a node id in `lineage` (else this throws loudly — fail-closed, never a silent no-op). Returns
 * the agent with `activeVersion = versionId` plus the exact spec snapshot stored on that node — the rollback is
 * lossless because every promotion snapshots the full materialised `AgentSpec` into `meta.spec`.
 */
export function rollback(
  agent: DeployedAgent,
  versionId: string,
  lineage: LineageDag
): RollbackResult {
  const node = lineage.get(versionId);
  if (node === undefined) {
    throw new Error(
      `agent-version-promotion.rollback: version "${versionId}" is not a node in the lineage DAG for agent ` +
        `"${agent.agentId}" — cannot restore an unknown version (fail-closed).`
    );
  }
  const restoredSpec = readSpecSnapshot(node);
  if (restoredSpec === undefined) {
    throw new Error(
      `agent-version-promotion.rollback: lineage node "${versionId}" carries no spec snapshot (meta.spec) — ` +
        `cannot losslessly restore agent "${agent.agentId}".`
    );
  }
  return {
    // The snapshot's tool list comes back too: a promoted fallback tool is part of the version, and a
    // version that dropped it would be re-proposed on every later cycle.
    agent: { ...agent, activeVersion: versionId, spec: restoredSpec.instructions, tools: [...(restoredSpec.tools ?? agent.tools)] },
    restoredNode: node,
    restoredSpec
  };
}

// ---------------------------------------------------------------------------
// Gate computation (pure-ish: only the injected replayer is async)
// ---------------------------------------------------------------------------

interface GateComputation {
  readonly comparison: HeldOutComparisonEvidence;
  readonly antiForgetting: {
    readonly decision: OmegaSelfLearningReplayGate["decision"];
    readonly regressedCapabilities: readonly string[];
    readonly reasons: readonly string[];
  };
  readonly robust: RobustEvidence;
  /** Per-task held-out verdict for the candidate, keyed by task id — fed to materialisation's gate. */
  readonly candidateByTask: Record<string, OmegaHoldoutResult>;
  readonly activeByTask: Record<string, OmegaHoldoutResult>;
}

async function computeGates(
  activeSpec: AgentSpec,
  candidate: CandidateVersion,
  heldOut: HeldOutSlice,
  deps: PromotionDeps,
  threshold: number
): Promise<GateComputation> {
  // Materialise the candidate spec ONLY to score it on the slice. This is a throwaway scoring spec; the
  // canonical materialisation (with its own gate + rollback ref) happens later on the all-pass path.
  const candidateScoringSpec = materialiseForScoring(activeSpec, candidate.spec);

  const activeSummary = await deps.replay(activeSpec, heldOut);
  const candidateSummary = await deps.replay(candidateScoringSpec, heldOut);

  const activeByTask = summaryToResults(activeSummary);
  const candidateByTask = summaryToResults(candidateSummary);

  const comparison: HeldOutComparisonEvidence = {
    active: { passed: activeSummary.passed, total: activeSummary.total },
    candidate: { passed: candidateSummary.passed, total: candidateSummary.total }
  };

  // --- anti-forgetting: replay the candidate on PAST-PASSING fixtures only -------------------------------------
  const fixtures = pastPassingFixtures(heldOut, agentIdOf(activeSpec));
  const evaluator = candidateReplayEvaluator(candidateByTask);
  const replayGate = runOmegaSelfLearningReplayGate({
    replaySet: fixtures,
    evaluate: evaluator,
    candidateLabel: `agent-version-candidate:${candidate.spec.fingerprint.slice(0, 16)}`
  });

  // --- robust: P(candidate>active) over the held-out Beta posteriors ------------------------------------------
  const probCandidateBetter = probBetter(
    posteriorVersion("candidate", candidateSummary),
    posteriorVersion("active", activeSummary),
    deps.sampler,
    deps.posteriorDraws
  );

  return {
    comparison,
    antiForgetting: {
      decision: replayGate.decision,
      regressedCapabilities: replayGate.regressedCapabilities,
      reasons: replayGate.reasons
    },
    robust: {
      probCandidateBetter,
      threshold,
      cleared: probCandidateBetter >= threshold
    },
    candidateByTask,
    activeByTask
  };
}

// ---------------------------------------------------------------------------
// Composition adapters (turn each composed module's shapes into the others' inputs)
// ---------------------------------------------------------------------------

/** A held-out summary → per-task `OmegaHoldoutResult` map (task id → {passed, score}). */
function summaryToResults(summary: HeldOutEvalSummary): Record<string, OmegaHoldoutResult> {
  const out: Record<string, OmegaHoldoutResult> = {};
  for (const r of summary.results) {
    out[r.id] = { passed: r.proven };
  }
  return out;
}

/** Past-passing slice tasks → replay-gate fixtures (the anti-forgetting set the candidate must not break). */
function pastPassingFixtures(slice: HeldOutSlice, agentId: string): OmegaReplayFixture[] {
  return slice.tasks
    .filter((t) => t.pastPassing === true)
    .map((t) => ({
      fixtureId: t.id,
      capability: t.capability ?? "general",
      label: textStart(t.question, 200),
      kind: "holdout-row" as const,
      sourceLoopId: agentId
    }));
}

/** A replay evaluator that reports the CANDIDATE's held-out verdict for a fixture (a fixture id == a task id). */
function candidateReplayEvaluator(
  candidateByTask: Record<string, OmegaHoldoutResult>
): OmegaReplayEvaluator {
  return (fixture: OmegaReplayFixture) => {
    const result = candidateByTask[fixture.fixtureId];
    // Fail-closed: a past-passing fixture with no candidate verdict counts as a regression (the candidate did not
    // demonstrably retain the competency), never a silent pass.
    return { passed: result?.passed ?? false };
  };
}

/** A held-out summary → a Bayesian source version (Beta posterior from passes/fails) for `probBetter`. */
function posteriorVersion(id: string, summary: HeldOutEvalSummary): BayesianSourceVersion {
  const passes = summary.passed;
  const fails = summary.total - summary.passed;
  return {
    id,
    source: id,
    sourceHash: id,
    posterior: betaPosteriorFromCounts(passes, fails),
    generation: 0
  };
}

// ---------------------------------------------------------------------------
// Materialisation (composes applyAgentSpecModification — the adaptation gate)
// ---------------------------------------------------------------------------

/**
 * Materialise the candidate's proposal into a NEW `AgentSpec` for held-out SCORING only. The candidate proposal is
 * gated for real later; here we just need the changed spec to run on the slice. We hand the materialiser a
 * trivially-promoting held-out result (one synthetic improved task) so it APPLIES the changes rather than
 * rejecting — the real promote/reject decision is this module's three gates, not this throwaway call. Throws (via
 * `applyAgentSpecModification`) if the proposal's baseline fingerprint does not match the active spec — fail-closed.
 */
function materialiseForScoring(
  activeSpec: AgentSpec,
  proposal: AgentSpecModificationProposal
): AgentSpec {
  const applied = applyAgentSpecModification(activeSpec, proposal, {
    baseline: { "scoring-probe": { passed: false } },
    candidate: { "scoring-probe": { passed: true } },
    at: proposal.proposedAt
  });
  if (applied.decision !== "promote") {
    throw new Error(
      "agent-version-promotion: scoring materialisation did not apply the candidate changes " +
        `(decision=${applied.decision}); cannot score the candidate spec on the held-out slice.`
    );
  }
  return applied.spec;
}

/**
 * The CANONICAL materialisation on the all-pass path. Runs the candidate proposal through `applyAgentSpecModification`
 * with the REAL held-out verdicts (active = baseline, candidate = candidate) so the adaptation gate's own
 * anti-regression check agrees with ours; asserts it promotes (it must, having cleared our stricter gates) and
 * returns the new spec. Throws loudly if the adaptation gate unexpectedly rejects — never stores an unmodified spec.
 */
function materialiseCandidateSpec(
  activeSpec: AgentSpec,
  proposal: AgentSpecModificationProposal,
  computed: GateComputation,
  at?: string
): AgentSpec {
  const applied = applyAgentSpecModification(activeSpec, proposal, {
    baseline: computed.activeByTask,
    candidate: computed.candidateByTask,
    ...(at !== undefined ? { at } : {})
  });
  if (applied.decision !== "promote") {
    throw new Error(
      "agent-version-promotion: candidate cleared the version-promotion gates but the adaptation gate rejected " +
        `materialisation (${applied.gate.reasons[0] ?? "no net improvement"}) — refusing to store an unmodified ` +
        "spec as a new version (fail-closed)."
    );
  }
  return applied.spec;
}

// ---------------------------------------------------------------------------
// Lineage (the version store)
// ---------------------------------------------------------------------------

/** Append a promotion node (parent = the agent's current active version) snapshotting the new spec into `meta`. */
function appendPromotionNode(
  lineage: LineageDag,
  agent: DeployedAgent,
  computed: GateComputation,
  newSpec: AgentSpec
): LineageNode {
  const parent = agent.activeVersion;
  if (lineage.get(parent) === undefined) {
    throw new Error(
      `agent-version-promotion: parent version "${parent}" is not in the lineage DAG — the genesis/active node ` +
        `must be seeded before a promotion can be recorded for agent "${agent.agentId}".`
    );
  }
  const fitness = computed.comparison.candidate.total === 0
    ? 0
    : computed.comparison.candidate.passed / computed.comparison.candidate.total;
  return lineage.add({
    id: nextVersionId(agent, lineage),
    parents: [parent],
    fitness,
    summary: `promoted ${agent.agentId} from ${parent} (held-out ${computed.comparison.candidate.passed}/${computed.comparison.candidate.total})`,
    meta: { agentId: agent.agentId, parentVersion: parent, spec: specToJson(newSpec) }
  });
}

/** A deterministic, collision-free next version id under this agent's lineage. */
function nextVersionId(agent: DeployedAgent, lineage: LineageDag): string {
  let n = 1;
  let id = `${agent.agentId}@v${n}`;
  while (lineage.get(id) !== undefined) {
    n += 1;
    id = `${agent.agentId}@v${n}`;
  }
  return id;
}

// ---------------------------------------------------------------------------
// Spec ⇄ JSON snapshot (lossless; AgentSpec is JSON-serialisable by construction)
// ---------------------------------------------------------------------------

function specToJson(spec: AgentSpec): JsonObject {
  // Round-trip through JSON: AgentSpec is composed only of strings/numbers/arrays/nested plain objects, so this is
  // lossless and produces a JsonObject the lineage node's `meta` accepts.
  return JSON.parse(JSON.stringify(spec)) as JsonObject;
}

function readSpecSnapshot(node: LineageNode): AgentSpec | undefined {
  const meta = node.meta;
  if (meta === undefined) return undefined;
  const spec = meta["spec"];
  if (spec === null || typeof spec !== "object" || Array.isArray(spec)) return undefined;
  return spec as unknown as AgentSpec;
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function agentIdOf(spec: AgentSpec): string {
  return spec.id;
}

function emptyComparison(): HeldOutComparisonEvidence {
  return { active: { passed: 0, total: 0 }, candidate: { passed: 0, total: 0 } };
}

function reject(
  agent: DeployedAgent,
  candidate: CandidateVersion,
  stage: PromotionEvidence["stage"],
  partial: Omit<PromotionEvidence, "protocol" | "agentId" | "baseVersion" | "stage">
): PromotionResult {
  return {
    decision: "reject",
    evidence: {
      protocol: OMEGA_AGENT_VERSION_PROMOTION_PROTOCOL,
      agentId: agent.agentId,
      baseVersion: candidate.baseVersion,
      stage,
      ...partial
    }
  };
}
import { textStart } from "./society-text-cut.js";
