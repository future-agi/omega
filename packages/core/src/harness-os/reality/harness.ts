/**
 * harness-os/reality/harness.ts - the Reality Harness core loop and path dispatcher.
 *
 * Split out of `harness-os-reality-harness.ts` (see that module's re-export shim). {@link createRealityHarness}
 * registers oracles; its `verify` selects the oracles a contract allows (by `kind`) whose `trustTier`
 * satisfies `requiredTrustTier`, sorts them strongest-first, and then takes one of two paths:
 *   - NO quorum policy  → the DEFAULT path: run strongest-first, SHORT-CIRCUIT on the first decisive oracle
 *     (a single strong oracle certifies; never oracle-shop past a refutation).
 *   - a quorum policy    → the AGREEMENT path (`quorum-verify.ts`): run the full satisfying set and decide by
 *     independent, diverse, adversarial agreement.
 * `verify` never throws (fail-closed by construction).
 */

import {
  createGroundTruthReceipt,
  type ArtifactRef,
  type GroundTruthCheckInput,
  type GroundTruthContract,
  type GroundTruthReceipt,
  type GroundTruthReceiptInput,
  type GroundTruthReceiptStatus,
  type GroundTruthSubject,
  type RealityHarnessVerifyInput
} from "../../harness-os-contracts.js";
import { createId } from "../../id.js";
import { RealityHarnessError } from "./errors.js";
import { TRUST_ORDER, TRUST_TIERS, errorMessage, jsonMetadata, mergeEvidence, optionalText } from "./internal.js";
import {
  contractSnapshot,
  harnessVerifier,
  isDecisive,
  isoOf,
  perOracleStatus,
  runOracleSafely,
  safeSubject,
  trustSatisfies,
  verifierDescriptor,
  type HarnessRuntime
} from "./oracle-run.js";
import { createRealityOracle } from "./oracle.js";
import { runQuorumVerify } from "./quorum-verify.js";
import {
  OMEGA_REALITY_HARNESS_PROTOCOL,
  type RealityHarnessHandle,
  type RealityHarnessOptions,
  type RealityOracle,
  type RealityOracleInput,
  type RealityOracleRunContext
} from "./types.js";

/**
 * Create a Reality Harness. Register oracles, then `verify({ subject, contract })` selects the oracles
 * the contract allows and dispatches to the default short-circuit path or, when the contract carries a
 * `quorum` policy, to the agreement path. `verify` never throws.
 */
export function createRealityHarness(options?: RealityHarnessOptions): RealityHarnessHandle {
  const registered: RealityOracle[] = [];
  const runtime: HarnessRuntime = {
    now: options?.now ?? (() => Date.now()),
    newId: options?.newId ?? ((prefix) => createId(prefix))
  };

  const handle: RealityHarnessHandle = {
    register(oracle: RealityOracleInput): RealityHarnessHandle {
      registered.push(createRealityOracle(oracle));
      return handle;
    },
    oracles(): readonly RealityOracle[] {
      return registered.map((oracle) => ({ ...oracle }));
    },
    async verify(input: RealityHarnessVerifyInput): Promise<GroundTruthReceipt> {
      const rejection = validateVerifyInput(input);
      if (rejection !== undefined) {
        return rejectionReceipt(runtime, input?.subject, rejection.code, rejection.message);
      }
      try {
        return await runVerify(runtime, registered, input);
      } catch (err) {
        // Fail-closed by construction: any unexpected error becomes a non-passing receipt so a caller
        // never mistakes a crash for a pass.
        const detail = err instanceof RealityHarnessError ? `${err.code}: ${err.message}` : errorMessage(err);
        return rejectionReceipt(runtime, input.subject, "internal_error", `reality harness internal error: ${detail}`);
      }
    }
  };

  for (const oracle of options?.oracles ?? []) {
    handle.register(oracle);
  }
  return handle;
}

/** Reasons `verify` rejects its input up front (returned as a fail-closed receipt, never thrown). */
type VerifyRejectionCode =
  | "input_invalid"
  | "subject_invalid"
  | "contract_invalid"
  | "allowed_oracle_kinds_invalid"
  | "required_trust_tier_invalid"
  | "internal_error";

/** Structurally validate the verify input. Returns undefined when valid, else a rejection reason. */
function validateVerifyInput(
  input: RealityHarnessVerifyInput | undefined
): { readonly code: VerifyRejectionCode; readonly message: string } | undefined {
  if (input === undefined || typeof input !== "object") {
    return { code: "input_invalid", message: "verify input must be an object with subject and contract." };
  }
  const subject = input.subject as GroundTruthSubject | undefined;
  if (
    subject === undefined ||
    typeof subject !== "object" ||
    optionalText(subject.kind as string | undefined) === undefined ||
    optionalText(subject.id as string | undefined) === undefined
  ) {
    return { code: "subject_invalid", message: "verify input.subject must have a non-empty kind and id." };
  }
  const contract = input.contract as GroundTruthContract | undefined;
  if (contract === undefined || typeof contract !== "object") {
    return { code: "contract_invalid", message: "verify input.contract must be a GroundTruthContract object." };
  }
  if (!Array.isArray(contract.allowedOracleKinds) || contract.allowedOracleKinds.length === 0) {
    return {
      code: "allowed_oracle_kinds_invalid",
      message: "contract.allowedOracleKinds must be a non-empty array."
    };
  }
  if (!TRUST_TIERS.has(contract.requiredTrustTier)) {
    return {
      code: "required_trust_tier_invalid",
      message: `contract.requiredTrustTier must be one of: ${[...TRUST_TIERS].join(", ")}.`
    };
  }
  return undefined;
}

/** Select the satisfying oracles (kind allowed + trust satisfied), sort strongest-first, then dispatch. */
async function runVerify(
  runtime: HarnessRuntime,
  registered: readonly RealityOracle[],
  input: RealityHarnessVerifyInput
): Promise<GroundTruthReceipt> {
  const { subject, contract } = input;
  const allowed = new Set<string>(contract.allowedOracleKinds);
  const candidates = registered.filter((oracle) => allowed.has(oracle.kind));
  // ORDERING (specified + tested): strongest trust tier first; ties broken by registration order.
  // Array.prototype.sort is stable in every supported runtime, so an equal-tier comparison of 0 preserves
  // registration order.
  const satisfying = candidates
    .filter((oracle) => trustSatisfies(oracle.trustTier, contract.requiredTrustTier))
    .sort((a, b) => TRUST_ORDER[b.trustTier] - TRUST_ORDER[a.trustTier]);

  if (satisfying.length === 0) {
    return oracleInsufficientReceipt(runtime, subject, contract, candidates);
  }

  // AGREEMENT path when the contract demands a quorum; otherwise the default short-circuit path.
  if (contract.quorum !== undefined) {
    return runQuorumVerify(runtime, satisfying, input);
  }
  return runShortCircuitVerify(runtime, satisfying, candidates, input);
}

/**
 * The DEFAULT path: run strongest-first, short-circuit on the first oracle that returns a DECISIVE verdict
 * (a check that passed/failed/warned) — never escalate past a strong refutation to shop for a weaker pass.
 */
async function runShortCircuitVerify(
  runtime: HarnessRuntime,
  satisfying: readonly RealityOracle[],
  candidates: readonly RealityOracle[],
  input: RealityHarnessVerifyInput
): Promise<GroundTruthReceipt> {
  const { subject, contract } = input;
  const ctx: RealityOracleRunContext =
    input.metadata !== undefined ? { subject, contract, metadata: input.metadata } : { subject, contract };

  const accumulated: GroundTruthCheckInput[] = [];
  const evidenceRefs: Record<string, string[]> = {};
  const artifactRefs: ArtifactRef[] = [];
  let decisiveOracle: RealityOracle | undefined;
  let decisiveChecks: readonly GroundTruthCheckInput[] = [];

  for (const oracle of satisfying) {
    const result = await runOracleSafely(oracle, ctx);
    accumulated.push(...result.checks);
    mergeEvidence(evidenceRefs, result.evidenceRefs);
    for (const ref of result.artifactRefs ?? []) {
      artifactRefs.push(ref);
    }
    if (isDecisive(result.checks)) {
      decisiveOracle = oracle;
      decisiveChecks = result.checks;
      break;
    }
  }

  const verifierOracle = decisiveOracle ?? satisfying[0]!;
  const verifier = verifierDescriptor(verifierOracle);

  // The verdict reflects the DECISIVE oracle only. Earlier inconclusive attempts remain in the receipt
  // as context but must not drag an aggregated status down to oracle_insufficient.
  let status: GroundTruthReceiptStatus = decisiveOracle ? perOracleStatus(decisiveChecks) : "oracle_insufficient";

  // Contract-required evidence: check the SAME source the contract enforcer reads (check-level refs).
  const producedRefs = new Set(accumulated.flatMap((check) => check.evidenceRefs ?? []));
  const missingEvidence = (contract.requiredEvidenceRefs ?? []).filter((ref) => !producedRefs.has(ref));
  if (missingEvidence.length > 0) {
    accumulated.push({
      id: "reality-harness:missing-evidence",
      status: "failed",
      assertions: [`contract requires evidence refs not produced: ${missingEvidence.join(", ")}`],
      oracleKind: verifierOracle.kind,
      trustTier: verifierOracle.trustTier,
      summary: `missing required evidence: ${missingEvidence.join(", ")}`,
      metadata: { failureReason: "missing_required_evidence", missingEvidence: [...missingEvidence] }
    });
    status = "failed";
  }

  // Re-passing the contract gives defense-in-depth enforcement, but it THROWS when required evidence is
  // absent. We already reported that as a failed check, so drop the contract field to fail cleanly.
  const safeToEnforce = missingEvidence.length === 0;

  const receiptInput: GroundTruthReceiptInput = {
    id: runtime.newId("gtr"),
    generatedAt: isoOf(runtime),
    subject,
    verifier,
    status,
    checks: accumulated,
    ...(safeToEnforce ? { contract } : {}),
    ...(Object.keys(evidenceRefs).length > 0 ? { evidenceRefs } : {}),
    ...(artifactRefs.length > 0 ? { artifactRefs } : {}),
    metadata: jsonMetadata({
      harness: OMEGA_REALITY_HARNESS_PROTOCOL,
      mode: "short_circuit",
      contract: contractSnapshot(contract),
      candidateOracles: candidates.map((oracle) => oracle.id),
      satisfyingOracles: satisfying.map((oracle) => oracle.id),
      decisiveOracle: decisiveOracle?.id,
      insufficientDisposition: decisiveOracle ? undefined : contract.insufficientDisposition
    })
  };
  return createGroundTruthReceipt(receiptInput);
}

function oracleInsufficientReceipt(
  runtime: HarnessRuntime,
  subject: GroundTruthSubject,
  contract: GroundTruthContract,
  candidates: readonly RealityOracle[]
): GroundTruthReceipt {
  const available = candidates.map((oracle) => `${oracle.id}(${oracle.kind}/${oracle.trustTier})`);
  // NOTE: the contract is deliberately NOT passed to createGroundTruthReceipt here - the synthetic
  // "custom" verifier below would fail the contract's kind enforcement. The contract snapshot and the
  // honored disposition live in metadata so the run stays traceable and promotion-blocking.
  return createGroundTruthReceipt({
    id: runtime.newId("gtr"),
    generatedAt: isoOf(runtime),
    subject,
    verifier: harnessVerifier(),
    status: "oracle_insufficient",
    checks: [
      {
        id: "reality-harness:oracle-insufficient",
        status: "oracle_insufficient",
        assertions: [
          `no registered oracle satisfies required trust tier "${contract.requiredTrustTier}" for allowed kinds [${contract.allowedOracleKinds.join(", ")}]`
        ],
        summary:
          available.length > 0
            ? `available but insufficient: ${available.join(", ")}`
            : "no oracle registered for the contract's allowed kinds"
      }
    ],
    metadata: jsonMetadata({
      harness: OMEGA_REALITY_HARNESS_PROTOCOL,
      contract: contractSnapshot(contract),
      insufficientDisposition: contract.insufficientDisposition,
      availableOracles: available
    })
  });
}

/**
 * Build a fail-closed receipt for a rejected verify (invalid input or an internal error). Uses a
 * sanitized subject so receipt construction can never itself throw, and records the reason code.
 */
function rejectionReceipt(
  runtime: HarnessRuntime,
  subject: GroundTruthSubject | undefined,
  code: VerifyRejectionCode,
  message: string
): GroundTruthReceipt {
  return createGroundTruthReceipt({
    id: runtime.newId("gtr"),
    generatedAt: isoOf(runtime),
    subject: safeSubject(subject),
    verifier: harnessVerifier(),
    status: "failed",
    checks: [
      {
        id: `reality-harness:${code}`,
        status: "failed",
        assertions: [message],
        summary: message,
        metadata: { failureReason: code }
      }
    ],
    metadata: { harness: OMEGA_REALITY_HARNESS_PROTOCOL, rejection: code }
  });
}
