/**
 * Mandatory Blind Verifier and Cryptographically Sealed Proof-Carrying Receipts (`ProofPack`).
 *
 * Enforces two non-negotiable safety invariants:
 *   1. Separation of duties: `writerNodeId !== verifierNodeId` (self-verification is rejected).
 *   2. Fail-closed verification gate aligned 1:1 with Omega's `verification-gate.ts`
 *      (`verified` | `abstain-accept` | `keep-trying` | `failed`) plus tamper-evident SHA-256 sealing.
 */

import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { canonicalJson, ownField } from "./internal/own.js";
import {
  OMEGA_SWARM_PROTOCOL,
  type ProofPack,
  type SwarmAcceptanceDecision,
  type SwarmAcceptanceInput,
  type VerificationCheckReceipt,
} from "./types.js";

/** Input for creating and sealing a blind-verifier `ProofPack`. */
export interface CreateProofPackInput {
  readonly swarmId: string;
  readonly taskId: string;
  readonly writerNodeId: string;
  readonly verifierNodeId: string;
  readonly artifactHashes: Readonly<Record<string, string>>;
  readonly checks: readonly VerificationCheckReceipt[];
  readonly strongChecksExpected?: boolean | undefined;
  readonly signingSecret?: string | undefined;
}

/** Auto-merge threshold policy evaluated against one or more `ProofPack`s. */
export interface AutoMergePolicy {
  readonly minConfidenceScore: number;
  readonly requireDecisiveCheck: boolean;
  readonly requireValidSeal: boolean;
  readonly signingSecret?: string | undefined;
}

/** Evaluation outcome of an auto-merge policy check. */
export interface AutoMergeEvaluation {
  readonly allowed: boolean;
  readonly reason: string;
  readonly proofId: string;
  readonly confidenceScore: number;
}

/**
 * Pure fail-closed acceptance gate identical to Omega Core's `decideAcceptance`:
 *   - failed check -> `"failed"`
 *   - strong check passed -> `"verified"`
 *   - weak-only spec -> `"abstain-accept"`
 *   - strong check expected but only weak checks passed -> `"keep-trying"`
 */
export function decideSwarmAcceptance(input: SwarmAcceptanceInput): SwarmAcceptanceDecision {
  if (!input.passed) {
    return { accept: false, kind: "failed", reason: "verification did not pass" };
  }
  if (input.strongVerified) {
    return {
      accept: true,
      kind: "verified",
      reason: "a decisive (strong/executed) check passed",
    };
  }
  if (!input.strongChecksExpected) {
    return {
      accept: true,
      kind: "abstain-accept",
      reason: "spec states no decisive check — accepted on weak/existence",
    };
  }
  return {
    accept: false,
    kind: "keep-trying",
    reason: "only weak checks passed but a decisive check was expected — keep trying",
  };
}

/** Fail-closed wrapper matching Omega Core's `failClosedResult`. */
export function failClosedSwarmResult<T extends SwarmAcceptanceInput>(
  input: T,
): T & { readonly weakOnly?: boolean } {
  if (decideSwarmAcceptance(input).accept) {
    return input;
  }
  return { ...input, passed: false, weakOnly: true };
}

function computeSealPayload(
  pack: Omit<ProofPack, "sealSha256" | "signatureHmac">,
): string {
  return canonicalJson(pack);
}

function computeSealSha256(
  pack: Omit<ProofPack, "sealSha256" | "signatureHmac">,
): string {
  return createHash("sha256").update(computeSealPayload(pack), "utf8").digest("hex");
}

function computeHmacSignature(sealSha256: string, signingSecret: string): string {
  return createHmac("sha256", signingSecret).update(sealSha256, "utf8").digest("hex");
}

function safeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return timingSafeEqual(bufA, bufB);
}

/** Mandatory blind verifier that issues, verifies, and gates `ProofPack` receipts. */
export class ProofVerifier {
  private readonly proofsBySwarm = new Map<string, ProofPack[]>();

  /** Create and SHA-256 seal a blind-verifier `ProofPack`, rejecting self-verification. */
  sealProofPack(input: CreateProofPackInput): ProofPack {
    if (input.writerNodeId.trim() === "" || input.verifierNodeId.trim() === "") {
      throw new Error("Both writerNodeId and verifierNodeId must be non-empty");
    }
    if (input.writerNodeId === input.verifierNodeId) {
      throw new Error(
        `Blind verifier violation: writerNodeId (${input.writerNodeId}) cannot verify its own output`,
      );
    }

    const allPassed = input.checks.length > 0 && input.checks.every((c) => c.passed);
    const strongVerified = input.checks.some((c) => c.strong && c.passed);
    const strongChecksExpected =
      ownField(input, "strongChecksExpected") ?? input.checks.some((c) => c.strong);
    const acceptance = decideSwarmAcceptance({
      passed: allPassed,
      strongVerified,
      strongChecksExpected,
    });

    const totalChecks = input.checks.length;
    const passedChecks = input.checks.filter((c) => c.passed).length;
    const strongPassedCount = input.checks.filter((c) => c.strong && c.passed).length;
    const baseRatio = totalChecks > 0 ? passedChecks / totalChecks : 0;
    const confidenceScore = acceptance.accept
      ? Number(Math.min(1, baseRatio * (strongPassedCount > 0 ? 1 : 0.85)).toFixed(4))
      : Number((baseRatio * 0.4).toFixed(4));

    const unsignedPack: Omit<ProofPack, "sealSha256" | "signatureHmac"> = {
      protocol: OMEGA_SWARM_PROTOCOL,
      proofId: `proof_${randomUUID()}`,
      swarmId: input.swarmId,
      taskId: input.taskId,
      writerNodeId: input.writerNodeId,
      verifierNodeId: input.verifierNodeId,
      artifactHashes: { ...input.artifactHashes },
      checks: input.checks.map((c) => ({ ...c })),
      acceptance,
      confidenceScore,
      createdAtMs: Date.now(),
    };

    const sealSha256 = computeSealSha256(unsignedPack);
    const signingSecret = ownField(input, "signingSecret");
    const signatureHmac =
      signingSecret !== undefined ? computeHmacSignature(sealSha256, signingSecret) : undefined;

    const sealed: ProofPack = {
      ...unsignedPack,
      sealSha256,
      ...(signatureHmac !== undefined ? { signatureHmac } : {}),
    };

    let list = this.proofsBySwarm.get(input.swarmId);
    if (list === undefined) {
      list = [];
      this.proofsBySwarm.set(input.swarmId, list);
    }
    list.push(sealed);
    return sealed;
  }

  /** Verify tamper-evident SHA-256 seal, blind-verifier invariant, and optional HMAC signature. */
  verifyProofPack(
    proof: ProofPack,
    signingSecret?: string,
  ): { readonly valid: boolean; readonly reason: string } {
    if (proof.writerNodeId === proof.verifierNodeId) {
      return { valid: false, reason: "writerNodeId equals verifierNodeId" };
    }
    const { sealSha256, signatureHmac, ...unsigned } = proof;
    const expectedSeal = computeSealSha256(unsigned);
    if (!safeHexEqual(sealSha256, expectedSeal)) {
      return { valid: false, reason: "SHA-256 seal mismatch (proof tampered)" };
    }
    if (signingSecret !== undefined) {
      if (signatureHmac === undefined) {
        return { valid: false, reason: "missing required HMAC signature" };
      }
      const expectedSig = computeHmacSignature(sealSha256, signingSecret);
      if (!safeHexEqual(signatureHmac, expectedSig)) {
        return { valid: false, reason: "HMAC signature mismatch" };
      }
    }
    return { valid: true, reason: "verified tamper-evident blind proof" };
  }

  /** Evaluate whether a `ProofPack` meets the configured auto-merge policy. */
  evaluateAutoMergePolicy(proof: ProofPack, policy: AutoMergePolicy): AutoMergeEvaluation {
    if (policy.requireValidSeal) {
      const check = this.verifyProofPack(proof, ownField(policy, "signingSecret"));
      if (!check.valid) {
        return {
          allowed: false,
          reason: check.reason,
          proofId: proof.proofId,
          confidenceScore: proof.confidenceScore,
        };
      }
    }
    if (!proof.acceptance.accept) {
      return {
        allowed: false,
        reason: `acceptance gate denied (${proof.acceptance.kind}): ${proof.acceptance.reason}`,
        proofId: proof.proofId,
        confidenceScore: proof.confidenceScore,
      };
    }
    if (policy.requireDecisiveCheck && proof.acceptance.kind !== "verified") {
      return {
        allowed: false,
        reason: `decisive check required, got ${proof.acceptance.kind}`,
        proofId: proof.proofId,
        confidenceScore: proof.confidenceScore,
      };
    }
    if (proof.confidenceScore < policy.minConfidenceScore) {
      return {
        allowed: false,
        reason: `confidence ${proof.confidenceScore} below threshold ${policy.minConfidenceScore}`,
        proofId: proof.proofId,
        confidenceScore: proof.confidenceScore,
      };
    }
    return {
      allowed: true,
      reason: "all blind-verifier and auto-merge thresholds satisfied",
      proofId: proof.proofId,
      confidenceScore: proof.confidenceScore,
    };
  }

  /** List sealed proof packs recorded for a swarm. */
  listProofs(swarmId: string, limit = 50): readonly ProofPack[] {
    const list = this.proofsBySwarm.get(swarmId);
    if (list === undefined || list.length === 0) return [];
    return list.slice(Math.max(0, list.length - limit));
  }
}
