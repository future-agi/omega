/**
 * skill-trajectory-pipeline.ts — Phase 9B: mine SKILL candidates from VERIFIED trajectories, validate
 * them on a HELD-OUT split before admission, and admit through the ONE promotion kernel (kind `skill`),
 * signing + persisting the skill ONLY on a receipt-backed promote.
 *
 * This is the UPSTREAM PRODUCER for skills (the developer-facing `harness.defineSkill` wrapper is the
 * downstream consumer). It composes existing machinery, it does not rebuild it:
 *   - the held-out eval is `runHeldOutEval` (held-out-eval.ts) — the SAME producer-independent gate the
 *     task harness uses: the skill is EXECUTED (injected `SkillExecutor`) against held-out inputs and
 *     graded against their withheld expected outputs by an injected scorer;
 *   - admission is the ONE promotion kernel (`decidePromotion`) under a strong/execution contract, with
 *     the decision (promote AND refusal) recorded in the durable promotion ledger — mirroring
 *     `forge-governed-admission.ts`;
 *   - signing is the existing HMAC skill signer (`createHmacSkillSigner`) over the existing skill-artifact
 *     (`defineSkillArtifact` / `verifyOmegaSkillArtifact`).
 *
 * Non-circular by construction: the candidate's examples are split into FIT (embedded into the skill's
 * instructions — what it "learned") and HELD-OUT (never embedded — reproduced by execution to EARN
 * admission). A skill that merely memorized its examples cannot pass a held-out example it never saw.
 *
 * Fail-closed everywhere:
 *   - a trajectory with no passing receipt (unverified) yields NO candidate — we never mine unverified work;
 *   - too few examples to split (need >= 1 fit AND >= 1 held-out) yields NO candidate;
 *   - any held-out example the skill fails to reproduce fails the receipt → the kernel refuses → nothing
 *     is signed or persisted;
 *   - a kernel refusal (weak tier, self-authored grader, failed receipt) leaves NO durable skill.
 */

import { runHeldOutEval, type HeldOutEvalSummary } from "./held-out-eval.js";
import { normalizedExactMatchScorer, type HeldOutScorer } from "./held-out-answer-verifier.js";
import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  promotionDecisionAllowsPromotion,
  type GroundTruthCheckInput,
  type GroundTruthContract,
  type GroundTruthReceipt,
  type PromotionDecision
} from "./harness-os-contracts.js";
import { decidePromotion, type PromotionAntiTheaterPolicy } from "./harness-os-promotion-kernel.js";
import type { PromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import {
  containsSecretPattern,
  createSecretPatternSkillScan,
  defineSkillArtifact,
  permissionManifestFromSkill,
  verifyOmegaSkillArtifact,
  type OmegaSkillArtifact,
  type OmegaSkillVerificationOptions
} from "./skill-artifact.js";
import type { HmacSkillSigner } from "./skill-signing.js";
import type { JsonObject, ModelToolSchema, SkillManifest } from "./types.js";

export const OMEGA_SKILL_TRAJECTORY_PROTOCOL = "omega-skill-trajectory-pipeline/v0" as const;

/** The stable verifier identity of the held-out skill-eval harness. Never a producing agent, by construction. */
export const SKILL_HELDOUT_VERIFIER_ID = "omega-skill-heldout-eval";

/** The only oracle kind the default skill contract admits: fresh execution of the skill on held-out inputs. */
export const SKILL_ADMISSION_ALLOWED_ORACLE_KINDS = ["execution"] as const;

// ---------------------------------------------------------------------------
// Input contract (minimal, versioned — no existing verified-trajectory record exists in core)
// ---------------------------------------------------------------------------

/** One captured (input → output) example observed in a trajectory step (the held-out eval material). */
export interface SkillTrajectoryExample {
  readonly id: string;
  /** The input the skill logic was applied to (the held-out "question"). */
  readonly input: string;
  /** The output the trajectory produced AND that its receipt verified as correct (the withheld gold). */
  readonly expectedOutput: string;
}

/**
 * A VERIFIED trajectory — the source of skill candidates. Only trajectories carrying at least one passing
 * (or warning) `GroundTruthReceipt` and NO failed/insufficient receipt are mined (see {@link isVerifiedTrajectory}).
 * Minimal + versioned because core has no pre-existing verified-trajectory record to bind to.
 */
export interface VerifiedTrajectoryRecord {
  readonly protocol?: typeof OMEGA_SKILL_TRAJECTORY_PROTOCOL;
  readonly id: string;
  /** The agent that PRODUCED the trajectory — the promotion producer the kernel checks the verifier against. */
  readonly producedByAgentId: string;
  /** What the trajectory accomplished (the skill's source/summary). */
  readonly summary: string;
  /** When/why the skill should trigger (9B.2 trigger). */
  readonly trigger: string;
  /** Constraints the skill must respect (9B.2 constraints). */
  readonly constraints?: readonly string[];
  /** The captured input→output examples (9B.2 examples) — split into fit/held-out at admission. */
  readonly examples: readonly SkillTrajectoryExample[];
  /** The receipts that VERIFIED this trajectory. No passing receipt ⇒ not mined (fail-closed). */
  readonly receipts: readonly GroundTruthReceipt[];
  /** Tools the skill needs (drives the least-authority permission manifest). */
  readonly tools?: readonly ModelToolSchema[];
}

/** A skill candidate (9B.2: source / trigger / constraints / examples), extracted from a verified trajectory. */
export interface SkillCandidate {
  readonly name: string;
  /** Where it came from — trajectory id + summary (provenance). */
  readonly source: string;
  readonly trigger: string;
  readonly constraints: readonly string[];
  /** ALL captured examples; the admission step splits these into fit (embedded) and held-out (validated). */
  readonly examples: readonly SkillTrajectoryExample[];
  readonly tools: readonly ModelToolSchema[];
  /** The producing agent id, carried through so the kernel's verifier-independence check has the producer. */
  readonly producedByAgentId: string;
}

// ---------------------------------------------------------------------------
// Ports + deps
// ---------------------------------------------------------------------------

/**
 * EXECUTE the candidate skill on a held-out input and return its output. Core holds no model — this is
 * INJECTED (a model-backed skill applier, or a deterministic function for code/tool skills). A throw is a
 * held-out FAIL (fail-closed), never a skip (handled inside `runHeldOutEval`).
 */
export type SkillExecutor = (candidate: SkillCandidate, input: string) => string | Promise<string>;

/** Durable store of admitted, signed skill artifacts (persisted ONLY on a kernel promote). */
export interface SkillArtifactStore {
  load(): OmegaSkillArtifact[];
  save(records: readonly OmegaSkillArtifact[]): void;
}

/** A dependency-free in-memory {@link SkillArtifactStore} (fixtures/tests; a file-backed one is app-layer). */
export class InMemorySkillArtifactStore implements SkillArtifactStore {
  private records: OmegaSkillArtifact[];
  constructor(initial: readonly OmegaSkillArtifact[] = []) {
    this.records = [...initial];
  }
  load(): OmegaSkillArtifact[] {
    return [...this.records];
  }
  save(records: readonly OmegaSkillArtifact[]): void {
    this.records = [...records];
  }
}

/** Dependencies for the trajectory-to-skill admission pipeline. */
export interface SkillTrajectoryPipelineDeps {
  /** The durable promotion ledger. EVERY decision — promote AND refusal — is recorded here. */
  readonly ledger: PromotionLedger;
  /** The durable store the SIGNED artifact is persisted into IFF the kernel promotes. */
  readonly store: SkillArtifactStore;
  /** The HMAC signer used to stamp provenance on the admitted skill (sign-on-promote). */
  readonly signer: HmacSkillSigner;
  /** How to EXECUTE the candidate on held-out inputs (injected; core holds no model). */
  readonly executor: SkillExecutor;
  /** Grader for held-out output vs the withheld gold. Defaults to `normalizedExactMatchScorer()`. */
  readonly scorer?: HeldOutScorer;
  /** Fraction of examples withheld for validation (never embedded). Default 0.3; clamped to keep >=1 each. */
  readonly heldOutFraction?: number;
  /** Anti-theater policy knobs forwarded to `decidePromotion`. Strict by default. */
  readonly policy?: PromotionAntiTheaterPolicy;
  /** Decider identity recorded on the decision. Defaults to a stable pipeline id. */
  readonly decidedBy?: string;
  /** Injected ISO clock for deterministic receipts/decisions. Defaults to wall time. */
  readonly nowIso?: () => string;
  /** Governing contract override. Absent ⇒ the default skill contract (strong, execution-only, kind `skill`). */
  readonly contract?: GroundTruthContract;
  /**
   * Verification options for the belt-and-suspenders re-verify of the signed artifact before persistence
   * (e.g. the matching `verifySignature` HMAC verifier). Absent ⇒ presence-only verify. A failure fails closed.
   */
  readonly verify?: OmegaSkillVerificationOptions;
}

/** The outcome of one trajectory-to-skill admission attempt. */
export interface SkillTrajectoryAdmissionResult {
  readonly admitted: boolean;
  readonly reason: string;
  /** The extracted candidate (absent only when extraction itself failed fail-closed). */
  readonly candidate?: SkillCandidate;
  /** The held-out eval summary (absent only when extraction failed before any eval ran). */
  readonly heldOut?: HeldOutEvalSummary;
  /** The kernel's decision (also durably ledgered). Absent only when extraction failed before the kernel. */
  readonly decision?: PromotionDecision;
  /** The honest execution receipt the decision rested on. */
  readonly receipt?: GroundTruthReceipt;
  /** The SIGNED, persisted artifact — present ONLY on a receipt-backed promote. */
  readonly artifact?: OmegaSkillArtifact;
}

// ---------------------------------------------------------------------------
// 9B.1 — extraction (verified trajectories only)
// ---------------------------------------------------------------------------

/**
 * A trajectory is VERIFIED iff it carries at least one passing (or warning) receipt AND no failed or
 * oracle-insufficient receipt. Fail-closed: no receipts ⇒ not verified (we never mine unverified work).
 */
export function isVerifiedTrajectory(trajectory: VerifiedTrajectoryRecord): boolean {
  const receipts = trajectory.receipts ?? [];
  if (receipts.length === 0) return false;
  if (receipts.some((r) => r.status === "failed" || r.status === "oracle_insufficient")) return false;
  return receipts.some((r) => r.status === "passed" || r.status === "warning");
}

/**
 * Extract a skill candidate (9B.1) from a VERIFIED trajectory. Returns `undefined` (fail-closed) when the
 * trajectory is unverified, or carries fewer than `minExamples` examples (default 2 — a fit/held-out split
 * needs at least one of each). Deterministic: same trajectory ⇒ same candidate.
 */
export function extractSkillCandidate(
  trajectory: VerifiedTrajectoryRecord,
  opts: { readonly name?: string; readonly minExamples?: number } = {}
): SkillCandidate | undefined {
  if (!isVerifiedTrajectory(trajectory)) return undefined;
  const minExamples = Math.max(2, opts.minExamples ?? 2);
  const examples = trajectory.examples ?? [];
  if (examples.length < minExamples) return undefined;
  return {
    name: opts.name ?? slugifySkillName(trajectory.summary, trajectory.id),
    source: `trajectory:${trajectory.id} — ${trajectory.summary}`,
    trigger: trajectory.trigger,
    constraints: trajectory.constraints ?? [],
    examples,
    tools: trajectory.tools ?? [],
    producedByAgentId: trajectory.producedByAgentId
  };
}

// ---------------------------------------------------------------------------
// 9B.3 — held-out eval + governed admission
// ---------------------------------------------------------------------------

/**
 * Mine a verified trajectory into an admitted skill: extract the candidate, split examples fit/held-out,
 * EXECUTE the skill on the held-out inputs (`runHeldOutEval`), mint ONE honest strong/execution receipt
 * from the result, let the ONE promotion kernel decide (kind `skill`), record the decision (promote AND
 * refusal) durably, and — ONLY on a receipt-backed promote — sign + verify + persist the skill artifact.
 * NEVER mints a durable skill on any non-promote road.
 */
export async function admitSkillFromTrajectory(
  trajectory: VerifiedTrajectoryRecord,
  deps: SkillTrajectoryPipelineDeps,
  opts: { readonly name?: string; readonly version?: string; readonly minExamples?: number } = {}
): Promise<SkillTrajectoryAdmissionResult> {
  const nowIso = deps.nowIso ?? ((): string => new Date().toISOString());
  const version = opts.version ?? "1.0.0";

  // 9B.1 — extract (fail-closed before any kernel call, mirroring forge-governed no-plan refusal).
  const candidate = extractSkillCandidate(trajectory, {
    ...(opts.name !== undefined ? { name: opts.name } : {}),
    ...(opts.minExamples !== undefined ? { minExamples: opts.minExamples } : {})
  });
  if (candidate === undefined) {
    return {
      admitted: false,
      reason: "refused: no skill candidate — the trajectory is unverified or has too few examples to split (fail-closed)"
    };
  }

  // Fail-closed secret/PII scan over ALL candidate fields (including both fit and held-out examples)
  // BEFORE running held-out eval or signing/persisting any artifact.
  const candidateStrings: string[] = [
    candidate.name,
    candidate.source,
    candidate.trigger,
    ...candidate.constraints,
    ...candidate.examples.flatMap((ex) => [ex.id, ex.input, ex.expectedOutput]),
    ...candidate.tools.flatMap((t) => [t.name, t.description ?? "", JSON.stringify(t.inputSchema ?? {})])
  ];
  for (const s of candidateStrings) {
    if (containsSecretPattern(s)) {
      return {
        admitted: false,
        reason: "refused: skill candidate contains raw secret or PII material (fail-closed)",
        candidate
      };
    }
  }

  // Split fit (embedded — what the skill "learned") vs held-out (never embedded — reproduced to earn admission).
  const { fit, heldOut } = splitExamples(candidate.examples, deps.heldOutFraction ?? 0.3);

  // 9B.3 — HELD-OUT eval: EXECUTE the candidate on withheld inputs, grade against their withheld outputs.
  const goldById = new Map(heldOut.map((ex) => [ex.id, ex.expectedOutput]));
  const scorer: HeldOutScorer = deps.scorer ?? normalizedExactMatchScorer();
  const heldOutSummary = await runHeldOutEval<{ id: string; question: string }>({
    tasks: heldOut.map((ex) => ({ id: ex.id, question: ex.input })),
    solve: async (question) => ({ answer: String(await deps.executor(candidate, question)) }),
    scorer,
    sourceOf: (task) => () => ({ kind: "answer", gold: goldById.get(task.id) ?? "" })
  });

  // One honest strong/execution receipt from the held-out result (verifier = the held-out harness, NOT the author).
  const receipt = buildHeldOutReceipt(candidate, version, heldOutSummary, fit.length, nowIso());
  const contract = deps.contract ?? defaultSkillAdmissionContract();
  const producerId = candidate.producedByAgentId.trim();

  // The ONE promotion kernel decides; the decision (promote AND refusal) is recorded durably.
  const decision = deps.ledger.record(
    decidePromotion({
      subject: {
        kind: "skill",
        id: candidate.name,
        ref: `v${version}`,
        metadata: { source: candidate.source, trigger: candidate.trigger, trajectoryId: trajectory.id }
      },
      ...(producerId.length > 0 ? { producer: { id: producerId, kind: "agent" as const } } : {}),
      receipts: [receipt],
      contract,
      policy: deps.policy ?? {},
      decidedBy: deps.decidedBy ?? "omega-skill-trajectory-pipeline",
      now: nowIso
    })
  );

  if (!promotionDecisionAllowsPromotion(decision)) {
    return { admitted: false, reason: `refused: held-out eval — ${decision.reason}`, candidate, heldOut: heldOutSummary, decision, receipt };
  }

  // Promote — sign + verify + persist the skill (ONLY here). The manifest embeds ONLY the fit examples.
  const manifest = buildSkillManifest(candidate, version, fit, heldOut, trajectory.id);
  const permissions = permissionManifestFromSkill(manifest);
  const provenance = deps.signer.sign(manifest, permissions);
  const artifact = defineSkillArtifact(manifest, permissions, provenance);
  const mandatorySecretScan = createSecretPatternSkillScan();
  const callerScan = deps.verify?.scan;
  const verifyOptions: OmegaSkillVerificationOptions = {
    ...(deps.verify ?? {}),
    scan: (art) => {
      const secretRes = mandatorySecretScan(art);
      if (!secretRes.ok) return secretRes;
      return callerScan !== undefined ? callerScan(art) : { ok: true };
    }
  };
  const verification = verifyOmegaSkillArtifact(artifact, verifyOptions);
  if (!verification.ok) {
    // The kernel promoted but the signed artifact does not verify — fail-closed: persist nothing.
    return {
      admitted: false,
      reason: `refused: signed skill artifact failed verification — ${verification.blockedReason ?? "unknown"}`,
      candidate,
      heldOut: heldOutSummary,
      decision,
      receipt
    };
  }
  deps.store.save(upsertSkillArtifact(deps.store.load(), artifact));
  return {
    admitted: true,
    reason: `admitted: held-out ${heldOutSummary.passed}/${heldOutSummary.total} reproduced — receipt-backed promote recorded, skill signed + persisted`,
    candidate,
    heldOut: heldOutSummary,
    decision,
    receipt,
    artifact
  };
}

// ---------------------------------------------------------------------------
// Internal helpers (pure)
// ---------------------------------------------------------------------------

/** The default governing contract: strong, execution-only, subject kind `skill`. */
function defaultSkillAdmissionContract(): GroundTruthContract {
  return createGroundTruthContract({
    subjectKind: "skill",
    requiredTrustTier: "strong",
    allowedOracleKinds: SKILL_ADMISSION_ALLOWED_ORACLE_KINDS
  });
}

/**
 * Deterministically split examples into FIT (embedded into the skill) and HELD-OUT (withheld for
 * validation). `fraction` of the examples (rounded, clamped to keep at least one on each side) become the
 * held-out tail. Order is preserved so the split is reproducible.
 */
function splitExamples(
  examples: readonly SkillTrajectoryExample[],
  fraction: number
): { readonly fit: readonly SkillTrajectoryExample[]; readonly heldOut: readonly SkillTrajectoryExample[] } {
  const n = examples.length;
  const f = Number.isFinite(fraction) ? Math.min(0.9, Math.max(0.1, fraction)) : 0.3;
  const heldOutCount = Math.min(n - 1, Math.max(1, Math.round(f * n)));
  const fitCount = n - heldOutCount;
  return { fit: examples.slice(0, fitCount), heldOut: examples.slice(fitCount) };
}

/** Translate the held-out eval summary into ONE honest strong/execution receipt (checks per held-out example). */
function buildHeldOutReceipt(
  candidate: SkillCandidate,
  version: string,
  summary: HeldOutEvalSummary,
  fitCount: number,
  generatedAt: string
): GroundTruthReceipt {
  const checks: GroundTruthCheckInput[] = summary.results.map((r) => ({
    id: `heldout:${r.id}`,
    status: r.proven ? "passed" : "failed",
    assertions: [`held-out example '${r.id}': ${r.proven ? "reproduced" : "NOT reproduced"} — ${r.evidence}`],
    oracleKind: "execution",
    trustTier: "strong",
    summary: r.proven ? "held-out example reproduced by the extracted skill" : "held-out example NOT reproduced (fail)",
    metadata: { proven: r.proven, answer: r.answer }
  }));
  const allPassed = summary.total > 0 && summary.passed === summary.total;
  checks.push({
    id: "heldout-summary",
    status: allPassed ? "passed" : "failed",
    assertions: [`held-out reproduction ${summary.passed}/${summary.total} (${(summary.passRate * 100).toFixed(1)}%)`],
    oracleKind: "execution",
    trustTier: "strong",
    summary: allPassed
      ? "all held-out examples reproduced by the extracted skill"
      : "held-out eval failed — the skill did not reproduce every withheld example",
    metadata: { total: summary.total, passed: summary.passed, passRate: summary.passRate, fitCount }
  });
  return createGroundTruthReceipt({
    generatedAt,
    subject: { kind: "skill", id: candidate.name, ref: `v${version}` },
    verifier: {
      id: SKILL_HELDOUT_VERIFIER_ID,
      kind: "execution",
      trustTier: "strong",
      independent: true,
      version: "harness-os-skill-pipeline/v0"
    },
    checks,
    metadata: { measurement: "held-out-example-reproduction", heldOut: summary.total, fit: fitCount }
  });
}

/** Build the least-authority skill manifest, embedding ONLY the fit examples (held-out stays withheld). */
function buildSkillManifest(
  candidate: SkillCandidate,
  version: string,
  fit: readonly SkillTrajectoryExample[],
  heldOut: readonly SkillTrajectoryExample[],
  trajectoryId: string
): SkillManifest {
  const constraintLines = candidate.constraints.length > 0 ? `\n\nConstraints:\n- ${candidate.constraints.join("\n- ")}` : "";
  const exampleLines =
    fit.length > 0 ? `\n\nWorked examples:\n${fit.map((e) => `- input: ${e.input} => output: ${e.expectedOutput}`).join("\n")}` : "";
  const metadata: JsonObject = {
    protocol: OMEGA_SKILL_TRAJECTORY_PROTOCOL,
    trajectoryId,
    trigger: candidate.trigger,
    constraints: [...candidate.constraints],
    // IDs only — held-out example CONTENT is never embedded (keeps validation non-circular).
    fitExampleIds: fit.map((e) => e.id),
    heldOutExampleIds: heldOut.map((e) => e.id)
  };
  return {
    name: candidate.name,
    version,
    description: candidate.source,
    instructions: `Trigger: ${candidate.trigger}${constraintLines}${exampleLines}`,
    ...(candidate.tools.length > 0 ? { tools: [...candidate.tools] } : {}),
    metadata
  };
}

/** Upsert a skill artifact by skill name (a same-name artifact REPLACES the prior one). */
function upsertSkillArtifact(existing: readonly OmegaSkillArtifact[], incoming: OmegaSkillArtifact): OmegaSkillArtifact[] {
  return [...existing.filter((a) => a.skill.name !== incoming.skill.name), incoming];
}

/** Sanitize a trajectory summary into a stable, registry-safe skill name (<= 64 chars). */
function slugifySkillName(summary: string, fallbackId: string): string {
  const normalized = summary.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_");
  let start = 0;
  let end = normalized.length;
  while (start < end && normalized[start] === "_") start += 1;
  while (end > start && normalized[end - 1] === "_") end -= 1;
  const base = normalized.slice(start, end);
  return (base.length > 0 ? base : `skill_${fallbackId}`).slice(0, 64);
}

// Re-export the TrajectDB Self-Improvement & Dreaming Loop directly on the skill trajectory pipeline surface.
export {
  harvestFromRemoteTrajectDb,
  harvestTrajectoriesForImprovement,
  runTrajectDreamingCycle,
  type HarvestedTrajectory,
  type RemoteTrajectHarvestResult,
  type TrajectCandidatePatch,
  type TrajectDreamingCycleInput,
  type TrajectDreamingCycleReport,
  type TrajectHarvestPolicy,
  type TrajectHarvestReason,
  type TrajectPatchEvaluationReport
} from "./trajectdb-self-improvement.js";
