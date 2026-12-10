/**
 * harness-os/reality/gate-adapters.ts - thin adapters wrapping Omega's existing verification gates as
 * oracles WITHOUT modifying those gate source files.
 *
 * Split out of `harness-os-reality-harness.ts` (see that module's re-export shim). Wraps `proof-gate`,
 * `executed-reality-gate`, and `spec-grounded-verify` + `verification-gate` as reality oracles.
 */

import type {
  GroundTruthCheckInput,
  GroundTruthCheckStatus,
  GroundTruthCommandEvidence,
  GroundTruthOracleKind
} from "../../harness-os-contracts.js";
import { runExecutedRealityGate, type ExecutedRealityGateInput } from "../../executed-reality-gate.js";
import { runProof, type ProofOutcome } from "../../proof-gate.js";
import { isHonestUngroundedMechanismAbstention, verifyAgainstSpec } from "../../spec-grounded-verify.js";
import { decideAcceptance } from "../../verification-gate.js";
import { RealityHarnessError } from "./errors.js";
import { TRUST_TIERS, cleanObject, jsonMetadata, nonNegativeInt, optionalText, tail } from "./internal.js";
import { createRealityOracle } from "./oracle.js";
import type {
  ExecutedRealityOracleConfig,
  ProofOracleConfig,
  RealityOracle,
  RealityOracleRunContext,
  RealityOracleRunResult,
  SpecGroundedOracleConfig
} from "./types.js";

/**
 * Wrap a `proof-gate` `Proof<T>` as an oracle. `proven` -> passed; a nonzero-exit refutation -> failed;
 * any other non-proof (missing/error/timeout/vacuous) -> oracle_insufficient (the proof could not run a
 * decisive check). Uses `runProof`, which is already fail-closed. Throws {@link RealityHarnessError} at
 * construction for a missing/invalid trust tier, a non-function proof, or a non-function `resultOf`.
 */
export function createProofOracle<T>(config: ProofOracleConfig<T>): RealityOracle {
  if (!TRUST_TIERS.has(config.trustTier)) {
    throw new RealityHarnessError("proof_trust_tier_required", "proof oracle trustTier must be strong|medium|weak.", {
      allowed: [...TRUST_TIERS]
    });
  }
  if (typeof config.proof !== "function") {
    throw new RealityHarnessError("proof_not_function", "proof must be a function.");
  }
  if (typeof config.resultOf !== "function") {
    throw new RealityHarnessError("proof_result_selector_not_function", "resultOf must be a function.");
  }
  const id = optionalText(config.id) ?? "proof-oracle";
  const kind = config.kind ?? "custom";
  const trustTier = config.trustTier;
  const assertion = optionalText(config.assertion) ?? "deliverable passes its executed proof";
  return createRealityOracle({
    id,
    kind,
    trustTier,
    independent: config.independent ?? true,
    run: async (ctx: RealityOracleRunContext): Promise<RealityOracleRunResult> => {
      const outcome: ProofOutcome = await runProof(config.proof, config.resultOf(ctx));
      const status: GroundTruthCheckStatus = outcome.proven
        ? "passed"
        : outcome.failure === "nonzero_exit"
          ? "failed"
          : "oracle_insufficient";
      const provenance = outcome.provenance;
      const command =
        provenance?.command !== undefined
          ? (cleanObject({
              command: ["/bin/sh", "-c", provenance.command],
              exitCode: provenance.exitCode,
              durationMs: provenance.durationMs !== undefined ? nonNegativeInt(provenance.durationMs) : undefined,
              metadata: jsonMetadata({
                authoredBy: provenance.authoredBy,
                timedOut: provenance.timedOut,
                mutationAttempted: provenance.mutationAttempted
              })
            }) as GroundTruthCommandEvidence)
          : undefined;
      return {
        checks: [
          cleanObject({
            id: `${id}:proof`,
            status,
            assertions: [assertion],
            oracleKind: kind,
            trustTier,
            command,
            summary: tail(outcome.evidence, 400),
            metadata: outcome.failure !== undefined ? { failureReason: outcome.failure } : undefined
          }) as GroundTruthCheckInput
        ]
      };
    }
  });
}

/**
 * Wrap the `executed-reality-gate` as an oracle: an independent model authors an executable check, the
 * framework runs it, and the raw verdict maps to a check. pass -> passed, fail -> failed, insufficient ->
 * oracle_insufficient (fail-closed). Throws {@link RealityHarnessError} at construction when `base` is
 * missing its `model`, `execute`, or `instruction`, when `deliverableContextOf` is not a function, or
 * for an invalid trust tier.
 */
export function createExecutedRealityOracle(config: ExecutedRealityOracleConfig): RealityOracle {
  const base = config.base;
  if (
    base === undefined ||
    typeof base !== "object" ||
    typeof base.model !== "object" ||
    typeof base.execute !== "function" ||
    optionalText(base.instruction) === undefined
  ) {
    throw new RealityHarnessError(
      "executed_reality_base_invalid",
      "base must provide a model, an execute function, and a non-empty instruction."
    );
  }
  if (config.deliverableContextOf !== undefined && typeof config.deliverableContextOf !== "function") {
    throw new RealityHarnessError(
      "executed_reality_context_selector_not_function",
      "deliverableContextOf must be a function when provided."
    );
  }
  const id = optionalText(config.id) ?? "executed-reality-oracle";
  const trustTier = config.trustTier ?? "strong";
  if (!TRUST_TIERS.has(trustTier)) {
    throw new RealityHarnessError("trust_tier_unknown", `Unknown trust tier: ${String(trustTier)}`, {
      allowed: [...TRUST_TIERS]
    });
  }
  return createRealityOracle({
    id,
    kind: "execution",
    trustTier,
    independent: config.independent ?? true,
    run: async (ctx: RealityOracleRunContext): Promise<RealityOracleRunResult> => {
      const deliverableContext = config.deliverableContextOf?.(ctx);
      const gateInput: ExecutedRealityGateInput =
        deliverableContext !== undefined ? { ...base, deliverableContext } : base;
      const gate = await runExecutedRealityGate(gateInput);
      const status: GroundTruthCheckStatus =
        gate.verdict === "pass" ? "passed" : gate.verdict === "fail" ? "failed" : "oracle_insufficient";
      return {
        checks: [
          cleanObject({
            id: `${id}:executed-reality`,
            status,
            assertions: ["deliverable satisfies the task contract by execution against reality"],
            oracleKind: "execution",
            trustTier,
            summary: tail(gate.evidence, 400),
            metadata: gate.authoredCheck !== undefined ? { authoredCheck: tail(gate.authoredCheck, 2_000) } : undefined
          }) as GroundTruthCheckInput
        ]
      };
    }
  });
}

/**
 * Wrap `spec-grounded-verify` + `verification-gate` as an oracle. `verifyAgainstSpec` runs the spec's own
 * checks against reality; `decideAcceptance` turns its three bits into a case. verified -> passed;
 * abstain-accept (accepted, but only weak/existence checks held) -> warning; keep-trying (a decisive
 * check was expected but unmet) -> oracle_insufficient; failed -> failed. Reuses the existing accept
 * policy rather than re-deriving the three-bit rule. Throws {@link RealityHarnessError} at construction
 * for a non-function `contractOf` or `exec`, or an invalid trust tier.
 */
export function createSpecGroundedOracle(config: SpecGroundedOracleConfig): RealityOracle {
  if (typeof config.contractOf !== "function") {
    throw new RealityHarnessError("spec_contract_selector_not_function", "contractOf must be a function.");
  }
  if (typeof config.exec !== "function") {
    throw new RealityHarnessError("spec_exec_not_function", "exec must be a function.");
  }
  const id = optionalText(config.id) ?? "spec-grounded-oracle";
  const trustTier = config.trustTier ?? "strong";
  if (!TRUST_TIERS.has(trustTier)) {
    throw new RealityHarnessError("trust_tier_unknown", `Unknown trust tier: ${String(trustTier)}`, {
      allowed: [...TRUST_TIERS]
    });
  }
  return createRealityOracle({
    id,
    kind: "execution",
    trustTier,
    independent: config.independent ?? true,
    run: async (ctx: RealityOracleRunContext): Promise<RealityOracleRunResult> => {
      const specContract = config.contractOf(ctx);
      const result = await verifyAgainstSpec({ contract: specContract, exec: config.exec });
      const honestUngroundedAbstention = isHonestUngroundedMechanismAbstention({
        contract: specContract,
        result,
        treatMissingDeliverablesAsStrong: true
      });
      const decision = honestUngroundedAbstention
        ? {
            accept: true,
            kind: "abstain-accept" as const,
            reason: "public mechanisms publish no distinct executable witness; preserved as unverified"
          }
        : decideAcceptance(result);
      const status: GroundTruthCheckStatus =
        decision.kind === "verified"
          ? "passed"
          : decision.kind === "abstain-accept"
            ? "warning"
            : decision.kind === "keep-trying"
              ? "oracle_insufficient"
              : "failed";
      const detail = result.reason !== undefined ? ` (${tail(result.reason, 200)})` : "";
      return {
        checks: [
          cleanObject({
            id: `${id}:spec-grounded`,
            status,
            assertions: ["deliverable passes the spec-derived executed checks"],
            oracleKind: "execution",
            trustTier,
            summary: `${decision.kind}: ${decision.reason}${detail}`,
            metadata: jsonMetadata({
              acceptanceKind: decision.kind,
              strongVerified: result.strongVerified,
              strongChecksExpected: result.strongChecksExpected,
              decisiveKinds: result.decisiveKinds && result.decisiveKinds.length > 0 ? [...result.decisiveKinds] : undefined,
              requirementToCheckEvidence: result.requirementToCheckEvidence.length > 0
                ? result.requirementToCheckEvidence.map((evidence) => ({ ...evidence }))
                : undefined
            })
          }) as GroundTruthCheckInput
        ]
      };
    }
  });
}
