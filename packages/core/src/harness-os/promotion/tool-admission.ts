/**
 * harness-os/promotion/tool-admission.ts - GOVERNED tool admission: forged tools enter the toolkit
 * ONLY through the promotion kernel (Phase 2D.3).
 *
 * WHY: `capability-admission.ts` already admits forged tools on REAL evidence - executed empowerment
 * probes (Toolformer's beat-the-baseline rule + Voyager's verified-success rule, made executable) -
 * but it bypasses the kernel entirely: no `GroundTruthReceipt`, no `decidePromotion`, no ledger
 * entry. That leaves the toolkit's growth invisible to the promotion plane and un-governed by the
 * anti-theater rules (self-authored grader, trust tier, hygiene). This module closes that gap using
 * the house pattern from `runtime/release-gate.ts`: translate real evidence into ONE HONEST receipt,
 * let the ONE promotion kernel decide, record EVERY decision (promote AND refusal) in the durable
 * ledger, and persist to the `ForgedToolStore` only on a receipt-backed promote.
 *
 * Honesty rules (CONSTITUTION Article I + VI + VII):
 *   - The probes EXECUTE here, now, against reality - so (unlike the release gate's record
 *     translation, capped at `medium`) this receipt may honestly claim oracleKind `execution` at
 *     trust tier `strong`: it is fresh direct execution, not a record of one.
 *   - The verifier identity is the probe harness (`omega-empowerment-probes`), never the tool's
 *     author, so the kernel's self-authored-grader rule is satisfied for the right reason.
 *   - Each probe becomes one check carrying its measured evidence (baseline vs with-tool
 *     reachability, reliability config); a summary check carries the empowerment delta. Any
 *     REGRESSION (an outcome reachable before the tool but not with it) or a zero/negative delta
 *     marks that check `failed`, so the kernel's no-failed-receipt rule vetoes - a tool that breaks
 *     existing ability, or changes nothing, never enters the toolkit.
 *   - Fail-closed everywhere: a probe-execution failure yields no demonstrated control (the
 *     measurement counts it as unreached), a measurement crash mints a FAILED receipt, and both
 *     roads lead to a ledger-recorded refusal - never a silent success.
 */

import type { ExecutePort } from "../../executed-reality-gate.js";
import {
  rewardForCapability,
  type EmpowermentDelta,
  type EmpowermentResult,
  type OutcomeProbe
} from "../../capability-empowerment.js";
import {
  upsertForgedToolRecord,
  type ForgedToolRecord,
  type ForgedToolStore
} from "../../forged-tool-persistence.js";
import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  promotionDecisionAllowsPromotion,
  type GroundTruthCheckInput,
  type GroundTruthCheckStatus,
  type GroundTruthContract,
  type GroundTruthOracleKind,
  type GroundTruthReceipt,
  type PromotionDecision,
  type PromotionSubjectKind
} from "../../harness-os-contracts.js";
import { buildToolPromotionSubject } from "./adapters.js";
import { decidePromotion } from "./engine.js";
import type { PromotionAntiTheaterPolicy } from "./types.js";
import type { PromotionLedger } from "../runtime/promotion-ledger.js";

/** The stable verifier identity of the empowerment-probe harness. Never a tool author, by construction. */
export const TOOL_ADMISSION_VERIFIER_ID = "omega-empowerment-probes";

/** The only oracle kind the default tool contract admits: fresh direct execution. */
export const TOOL_ADMISSION_ALLOWED_ORACLE_KINDS: readonly GroundTruthOracleKind[] = ["execution"];

/** Dependencies injected once per admission gate (mirrors `VerifiedReleasePromotionDeps`). */
export interface GovernedToolAdmissionDeps {
  /** The durable promotion ledger. EVERY decision - promote AND refusal - is recorded here. */
  readonly ledger: PromotionLedger;
  /** Injected ISO clock for deterministic receipts/decisions. Defaults to wall time. */
  readonly nowIso?: () => string;
  /** Anti-theater policy knobs forwarded to `decidePromotion`. Strict by default. */
  readonly policy?: PromotionAntiTheaterPolicy;
  /** Decider identity recorded on the decision. Defaults to a stable harness id. */
  readonly decidedBy?: string;
  /**
   * Governing contract for every admission through this gate. Absent => the default tool contract
   * (subjectKind `tool`, requiredTrustTier `strong`, allowedOracleKinds [`execution`]).
   */
  readonly contract?: GroundTruthContract;
}

/** Per-call input for {@link AdmitToolVerified}. Same measurement surface as `admitToolByEmpowerment`. */
export interface AdmitToolVerifiedInput {
  /** The freshly-forged tool to consider admitting (its proven code body + identity). */
  readonly candidate: ForgedToolRecord;
  /** The tool's author/agent id - the PRODUCER the kernel checks verifier independence against. */
  readonly forgedByAgentId: string;
  /** The durable store to persist into IFF the kernel promotes. */
  readonly store: ForgedToolStore;
  /** Outcomes whose reachability defines the capability gain (each exits 0 <=> outcome achieved). */
  readonly probes: readonly OutcomeProbe[];
  /** Execute the probes in the environment WITHOUT the candidate tool (the baseline). */
  readonly executeWithout: ExecutePort;
  /** Execute the probes in the environment WITH the candidate tool present. */
  readonly executeWith: ExecutePort;
  /** Reliability trials per probe (default 1) and required success fraction (default 1.0). */
  readonly trials?: number;
  readonly reliabilityThreshold?: number;
  readonly timeoutMs?: number;
  /** Per-call contract override (wins over `deps.contract` and the default). */
  readonly contract?: GroundTruthContract;
  /**
   * The promotion subject kind stamped on the subject AND the receipt (they must match, per the kernel's
   * `subject_kind_mismatch` rule). Default `"tool"` - zero change for existing callers. Set e.g. `"skill"`
   * when the same executed-empowerment path admits a non-tool capability (SDK `defineSkill` held-out eval).
   */
  readonly subjectKind?: PromotionSubjectKind;
  /** Overrides the auto-generated decision reason. */
  readonly reason?: string;
  /**
   * Extra fields for the promotion subject's metadata, recorded with the decision (the SDK's
   * `defineTool` stores a fingerprint of the measurement configuration here). `version` is always the
   * candidate's version.
   */
  readonly subjectMetadata?: Readonly<Record<string, string | number | boolean>>;
}

/** What one governed admission attempt produced - decision and evidence, promote or refuse. */
export interface ToolAdmissionVerifiedResult {
  /** True IFF the kernel minted a receipt-backed promote and the record was persisted. */
  readonly admitted: boolean;
  /** The kernel's decision (also appended to the injected ledger, refusals included). */
  readonly decision: PromotionDecision;
  /** The honest execution receipt the decision rested on. */
  readonly receipt: GroundTruthReceipt;
  /** The measured empowerment delta. Absent ONLY when the measurement itself crashed (fail-closed). */
  readonly delta?: EmpowermentDelta;
  /** Human-readable reason (telemetry / teaching the mesh why a tool was kept or refused). */
  readonly reason: string;
}

/** The governed admission entrypoint this factory returns. */
export type AdmitToolVerified = (input: AdmitToolVerifiedInput) => Promise<ToolAdmissionVerifiedResult>;

/** The default governing contract: strong, execution-only, subject kind `subjectKind` (default `tool`). */
function defaultToolAdmissionContract(subjectKind: PromotionSubjectKind = "tool"): GroundTruthContract {
  return createGroundTruthContract({
    subjectKind,
    requiredTrustTier: "strong",
    allowedOracleKinds: TOOL_ADMISSION_ALLOWED_ORACLE_KINDS
  });
}

/** Evidence common to every check in one measurement (the reliability configuration that governed it). */
interface MeasurementConfig {
  readonly trials: number;
  readonly reliabilityThreshold: number;
}

/**
 * Translate one probe's measured before/after reachability into an honest check.
 *   - regressed (reachable at baseline, NOT with the tool) => `failed` (the kernel will veto);
 *   - reachable with the tool => `passed` (whether newly gained or preserved);
 *   - reachable in neither environment => `warning` (no demonstrated control, but no harm either -
 *     the summary delta check, not this probe, decides whether the tool earned admission).
 */
function checkForProbe(
  probe: OutcomeProbe,
  before: EmpowermentResult,
  after: EmpowermentResult,
  config: MeasurementConfig
): GroundTruthCheckInput {
  const baselineReached = before.reachedIds.includes(probe.id);
  const withToolReached = after.reachedIds.includes(probe.id);
  const status: GroundTruthCheckStatus =
    baselineReached && !withToolReached ? "failed" : withToolReached ? "passed" : "warning";
  const summary =
    status === "failed"
      ? "regressed: reachable at baseline but not with the tool"
      : status === "passed"
        ? baselineReached
          ? "preserved: reachable at baseline and with the tool"
          : "gained: unreachable at baseline, reliably reached with the tool"
        : "undemonstrated: unreachable both without and with the tool";
  return {
    id: `probe:${probe.id}`,
    status,
    assertions: [
      `outcome '${probe.id}' executed ${config.trials} trial(s) per environment (threshold ${config.reliabilityThreshold}): baseline=${baselineReached ? "reached" : "unreached"}, with-tool=${withToolReached ? "reached" : "unreached"}`
    ],
    oracleKind: "execution",
    trustTier: "strong",
    summary,
    metadata: {
      baselineReached,
      withToolReached,
      trials: config.trials,
      reliabilityThreshold: config.reliabilityThreshold
    }
  };
}

/**
 * The summary check over the whole `EmpowermentDelta`. FAILED on any regression (a tool that breaks
 * existing ability is never admitted) and on a zero/negative gain (a no-op tool is capability
 * theater); PASSED only on a genuine, regression-free expansion of the reachable set.
 */
function checkForDelta(delta: EmpowermentDelta, before: EmpowermentResult, after: EmpowermentResult): GroundTruthCheckInput {
  const regressed = delta.regressed.length > 0;
  const gained = delta.dReachable > 0;
  const status: GroundTruthCheckStatus = regressed || !gained ? "failed" : "passed";
  const summary = regressed
    ? `regression: tool lost existing outcome(s) [${delta.regressed.join(", ")}]`
    : gained
      ? `capability gain: +${delta.dReachable} reachable outcome(s) [${delta.newlyReached.join(", ")}]`
      : "no capability gain (empowerment delta <= 0) - tool theater";
  return {
    id: "empowerment-delta",
    status,
    assertions: [
      `empowerment delta: dReachable=${delta.dReachable}, dBits=${delta.dBits.toFixed(3)}, gained=[${delta.newlyReached.join(", ")}], lost=[${delta.regressed.join(", ")}]`
    ],
    oracleKind: "execution",
    trustTier: "strong",
    summary,
    metadata: {
      dReachable: delta.dReachable,
      dBits: delta.dBits,
      newlyReached: [...delta.newlyReached],
      regressed: [...delta.regressed],
      baselineReachable: before.reachable,
      withToolReachable: after.reachable,
      totalProbes: before.total
    }
  };
}

/**
 * Mint the ONE honest receipt for a completed measurement. NOTE (house pattern, see release-gate.ts):
 * the governing contract is passed to `decidePromotion`, NOT attached to the receipt - attaching it
 * would make `createGroundTruthReceipt` THROW on a shortfall, whereas the kernel turns inadequacy
 * into a fail-closed DECISION, which is what a gate must return.
 */
function buildEmpowermentReceipt(input: {
  readonly candidate: ForgedToolRecord;
  readonly probes: readonly OutcomeProbe[];
  readonly before: EmpowermentResult;
  readonly after: EmpowermentResult;
  readonly delta: EmpowermentDelta;
  readonly config: MeasurementConfig;
  readonly generatedAt: string;
  readonly subjectKind: PromotionSubjectKind;
}): GroundTruthReceipt {
  return createGroundTruthReceipt({
    generatedAt: input.generatedAt,
    subject: { kind: input.subjectKind, id: input.candidate.name, ref: `v${input.candidate.version}` },
    verifier: {
      id: TOOL_ADMISSION_VERIFIER_ID,
      kind: "execution",
      trustTier: "strong",
      independent: true,
      version: "harness-os-promotion/v0"
    },
    checks: [
      ...input.probes.map((probe) => checkForProbe(probe, input.before, input.after, input.config)),
      checkForDelta(input.delta, input.before, input.after)
    ],
    metadata: {
      measurement: "empowerment-probes",
      trials: input.config.trials,
      reliabilityThreshold: input.config.reliabilityThreshold
    }
  });
}

/** The fail-closed receipt for a measurement that CRASHED: one FAILED check, so the kernel vetoes. */
function buildMeasurementFailureReceipt(
  candidate: ForgedToolRecord,
  error: unknown,
  generatedAt: string,
  subjectKind: PromotionSubjectKind
): GroundTruthReceipt {
  const message = error instanceof Error ? error.message : String(error);
  return createGroundTruthReceipt({
    generatedAt,
    subject: { kind: subjectKind, id: candidate.name, ref: `v${candidate.version}` },
    verifier: {
      id: TOOL_ADMISSION_VERIFIER_ID,
      kind: "execution",
      trustTier: "strong",
      independent: true,
      version: "harness-os-promotion/v0"
    },
    checks: [
      {
        id: "empowerment-measurement",
        status: "failed",
        assertions: [`empowerment measurement crashed before producing a verdict: ${message}`],
        oracleKind: "execution",
        trustTier: "strong",
        summary: "measurement crashed - no evidence of capability (fail-closed)",
        metadata: { error: message }
      }
    ],
    metadata: { measurement: "empowerment-probes" }
  });
}

/**
 * Build the governed tool-admission gate. Flow per call: EXECUTE the empowerment probes (real
 * baseline-vs-with-tool measurement, nothing persisted yet) -> translate into ONE honest `strong`
 * execution receipt -> `buildToolPromotionSubject` (producer = the tool's author) -> the ONE
 * promotion kernel `decidePromotion` under the governing contract -> ledger-record the decision
 * (refusals too, durably) -> persist via `upsertForgedToolRecord` ONLY on a receipt-backed promote
 * (`promotionDecisionAllowsPromotion`). Any regression, zero gain, probe failure, or measurement
 * crash resolves to a recorded refusal with the tool NOT stored.
 */
export function createGovernedToolAdmission(deps: GovernedToolAdmissionDeps): AdmitToolVerified {
  const nowIso = deps.nowIso ?? ((): string => new Date().toISOString());
  const decidedBy = deps.decidedBy ?? "omega-harness-os-tool-admission";
  return async function admitToolVerified(input: AdmitToolVerifiedInput): Promise<ToolAdmissionVerifiedResult> {
    const subjectKind: PromotionSubjectKind = input.subjectKind ?? "tool";
    const contract = input.contract ?? deps.contract ?? defaultToolAdmissionContract(subjectKind);
    const producerId = typeof input.forgedByAgentId === "string" ? input.forgedByAgentId.trim() : "";
    // Build the tool-shaped subject, then stamp the requested kind so the subject and the receipt agree
    // (the kernel's subject_kind_mismatch rule rejects a contract whose subjectKind differs from the subject).
    const subject = { ...buildToolPromotionSubject({
      id: input.candidate.name,
      ...(producerId.length > 0 ? { forgedByAgentId: producerId } : {}),
      ...(input.candidate.capability !== undefined ? { capability: input.candidate.capability } : {}),
      metadata: { ...(input.subjectMetadata ?? {}), version: input.candidate.version }
    }), kind: subjectKind };
    const decide = (receipt: GroundTruthReceipt): PromotionDecision =>
      deps.ledger.record(
        decidePromotion({
          subject,
          ...(producerId.length > 0 ? { producer: { id: producerId, kind: "agent" as const } } : {}),
          receipts: [receipt],
          contract,
          policy: deps.policy ?? {},
          decidedBy,
          now: nowIso,
          ...(input.reason !== undefined ? { reason: input.reason } : {})
        })
      );

    // 1) MEASURE by real execution (do NOT persist yet). A crash here is itself evidence of nothing:
    //    it mints a FAILED receipt and the kernel refuses - the ledger still gets the decision.
    const config: MeasurementConfig = {
      trials: Math.max(1, input.trials ?? 1),
      reliabilityThreshold: input.reliabilityThreshold ?? 1.0
    };
    let measured: { before: EmpowermentResult; after: EmpowermentResult; delta: EmpowermentDelta };
    try {
      measured = await rewardForCapability({
        probes: input.probes,
        executeWithout: input.executeWithout,
        executeWith: input.executeWith,
        ...(input.trials !== undefined ? { trials: input.trials } : {}),
        ...(input.reliabilityThreshold !== undefined ? { reliabilityThreshold: input.reliabilityThreshold } : {}),
        ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {})
      });
    } catch (error) {
      const receipt = buildMeasurementFailureReceipt(input.candidate, error, nowIso(), subjectKind);
      const decision = decide(receipt);
      return {
        admitted: false,
        decision,
        receipt,
        reason: `refused: empowerment measurement crashed (fail-closed) - ${decision.reason}`
      };
    }

    // 2+3+4) One honest receipt -> kernel subject -> ONE decision, ledger-recorded promote or refusal.
    const { before, after, delta } = measured;
    const receipt = buildEmpowermentReceipt({
      candidate: input.candidate,
      probes: input.probes,
      before,
      after,
      delta,
      config,
      generatedAt: nowIso(),
      subjectKind
    });
    const decision = decide(receipt);

    // 5) Persist ONLY on a receipt-backed promote (the read-side gate, not just the decision kind).
    if (!promotionDecisionAllowsPromotion(decision)) {
      return { admitted: false, decision, receipt, delta, reason: `refused: ${decision.reason}` };
    }
    const next = upsertForgedToolRecord(input.store.load(), input.candidate);
    input.store.save(next);
    return {
      admitted: true,
      decision,
      receipt,
      delta,
      reason: `admitted: +${delta.dReachable} reachable outcome(s) [${delta.newlyReached.join(", ")}], +${delta.dBits.toFixed(3)} bits - receipt-backed promote recorded`
    };
  };
}
