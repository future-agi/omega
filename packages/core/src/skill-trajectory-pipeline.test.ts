/**
 * Phase 9B — trajectory-to-skill pipeline + held-out eval. FALSIFIABLE, deterministic, offline (no model,
 * no Docker): the "skill" is string-reversal; the injected executor either reproduces it (promote) or
 * returns the input unchanged (held-out fail). Pins the contract:
 *   - extraction mines VERIFIED trajectories only (fail-closed on unverified / too-few-examples);
 *   - held-out examples are withheld from the manifest and reproduced by EXECUTION to earn admission;
 *   - admission goes through the ONE promotion kernel (kind `skill`): a held-out failure OR a kernel veto
 *     (self-authored grader) refuses, and NO durable skill is signed/persisted;
 *   - the promote path signs the artifact (HMAC provenance, verifiable) and persists it.
 */

import { describe, expect, it } from "vitest";
import {
  admitSkillFromTrajectory,
  extractSkillCandidate,
  isVerifiedTrajectory,
  InMemorySkillArtifactStore,
  SKILL_HELDOUT_VERIFIER_ID,
  type SkillExecutor,
  type SkillTrajectoryPipelineDeps,
  type VerifiedTrajectoryRecord
} from "./skill-trajectory-pipeline.js";
import { createPromotionLedger } from "./harness-os/runtime/promotion-ledger.js";
import { createHmacSkillSigner, createHmacSkillVerifier } from "./skill-signing.js";
import { verifyOmegaSkillArtifact } from "./skill-artifact.js";
import { createGroundTruthReceipt, type GroundTruthReceipt } from "./harness-os-contracts.js";

const NOW = "2026-07-02T00:00:00.000Z";
const SIGNING_KEY = "test-skill-signing-key";
const PRODUCER = "agent-solver-1";

/** A trajectory receipt with a single check of the given status (passed ⇒ verified trajectory). */
function trajectoryReceipt(status: "passed" | "failed"): GroundTruthReceipt {
  return createGroundTruthReceipt({
    generatedAt: NOW,
    subject: { kind: "agent", id: "traj-1" },
    verifier: { id: "traj-solver-verifier", kind: "execution", trustTier: "strong", independent: true },
    checks: [{ id: "trajectory", status, assertions: ["trajectory verified by task oracle"], oracleKind: "execution", trustTier: "strong" }]
  });
}

function verifiedTrajectory(over: Partial<VerifiedTrajectoryRecord> = {}): VerifiedTrajectoryRecord {
  return {
    id: "traj-1",
    producedByAgentId: PRODUCER,
    summary: "Reverse a short string",
    trigger: "when asked to reverse a string",
    constraints: ["preserve characters", "no whitespace changes"],
    examples: [
      { id: "e1", input: "abcd", expectedOutput: "dcba" },
      { id: "e2", input: "wxyz", expectedOutput: "zyxw" },
      { id: "e3", input: "1234", expectedOutput: "4321" },
      { id: "e4", input: "qrst", expectedOutput: "tsrq" }
    ],
    receipts: [trajectoryReceipt("passed")],
    ...over
  };
}

/** The correct skill: reverse the string (survives the scorer's lowercase-normalization). */
const reverseExecutor: SkillExecutor = (_candidate, input) => [...input].reverse().join("");
/** A wrong skill: echo the input — reproduces no reversal example (held-out fails). */
const identityExecutor: SkillExecutor = (_candidate, input) => input;

function makeDeps(over: Partial<SkillTrajectoryPipelineDeps> = {}): SkillTrajectoryPipelineDeps {
  return {
    ledger: createPromotionLedger(() => NOW),
    store: new InMemorySkillArtifactStore(),
    signer: createHmacSkillSigner({ key: SIGNING_KEY }),
    executor: reverseExecutor,
    verify: { requireSignature: true, verifySignature: createHmacSkillVerifier({ key: SIGNING_KEY }) },
    nowIso: () => NOW,
    ...over
  };
}

describe("9B.1 extraction — verified trajectories only, fail-closed", () => {
  it("extracts a candidate (source/trigger/constraints/examples) from a verified trajectory", () => {
    const candidate = extractSkillCandidate(verifiedTrajectory());
    expect(candidate).toBeDefined();
    expect(candidate!.name).toBe("reverse_a_short_string");
    expect(candidate!.source).toContain("traj-1");
    expect(candidate!.trigger).toBe("when asked to reverse a string");
    expect(candidate!.constraints).toHaveLength(2);
    expect(candidate!.examples).toHaveLength(4);
    expect(candidate!.producedByAgentId).toBe(PRODUCER);
  });

  it("refuses an UNVERIFIED trajectory (no passing receipt) and one with a failed receipt", () => {
    expect(isVerifiedTrajectory(verifiedTrajectory({ receipts: [] }))).toBe(false);
    expect(extractSkillCandidate(verifiedTrajectory({ receipts: [] }))).toBeUndefined();
    expect(extractSkillCandidate(verifiedTrajectory({ receipts: [trajectoryReceipt("failed")] }))).toBeUndefined();
  });

  it("refuses a trajectory with too few examples to split (needs >= 1 fit AND >= 1 held-out)", () => {
    expect(extractSkillCandidate(verifiedTrajectory({ examples: [{ id: "only", input: "ab", expectedOutput: "ba" }] }))).toBeUndefined();
  });
});

describe("9B.3 held-out eval + governed admission through the ONE kernel", () => {
  it("PROMOTE: the skill reproduces the held-out example -> signed + persisted, ledger holds the promote", async () => {
    const deps = makeDeps();
    const res = await admitSkillFromTrajectory(verifiedTrajectory(), deps, { version: "1.0.0" });

    expect(res.admitted).toBe(true);
    expect(res.decision?.decision).toBe("promote");
    expect(res.heldOut?.passed).toBe(res.heldOut?.total);
    expect((res.heldOut?.total ?? 0)).toBeGreaterThanOrEqual(1);

    // Signed + persisted exactly once; the provenance verifies with the matching HMAC verifier.
    const stored = deps.store.load();
    expect(stored).toHaveLength(1);
    expect(res.artifact?.provenance).toBeDefined();
    expect(verifyOmegaSkillArtifact(stored[0]!, { requireSignature: true, verifySignature: createHmacSkillVerifier({ key: SIGNING_KEY }) }).ok).toBe(true);

    // Non-circular: the held-out example (e4: qrst -> tsrq) is NOT embedded in the skill's instructions.
    expect(stored[0]!.skill.instructions ?? "").not.toContain("tsrq");
    expect(stored[0]!.skill.instructions ?? "").toContain("dcba"); // a fit example IS embedded

    // The decision is durable in the ledger.
    expect(deps.ledger.size()).toBe(1);
    expect(deps.ledger.list()[0]!.decision.decision).toBe("promote");
  });

  it("REFUSE (held-out fail): a skill that does not reproduce the held-out example is not admitted, nothing persisted", async () => {
    const deps = makeDeps({ executor: identityExecutor });
    const res = await admitSkillFromTrajectory(verifiedTrajectory(), deps);

    expect(res.admitted).toBe(false);
    expect(res.decision?.decision).toBe("reject");
    expect(res.reason).toContain("refused");
    // The receipt carries the failed held-out check + the failed summary.
    expect(res.receipt?.status).toBe("failed");
    expect(res.receipt?.checks.some((c) => c.id === "heldout-summary" && c.status === "failed")).toBe(true);
    // Fail-closed: no durable skill; the refusal is durable in the ledger.
    expect(deps.store.load()).toHaveLength(0);
    expect(deps.ledger.size()).toBe(1);
    expect(deps.ledger.list()[0]!.decision.decision).toBe("reject");
  });

  it("REFUSE (kernel veto): a self-authored grader (producer == held-out verifier id) is rejected even when held-out passes", async () => {
    const deps = makeDeps();
    // The held-out eval WOULD pass (reverse executor), proving the veto is the KERNEL's, not the eval's.
    const res = await admitSkillFromTrajectory(
      verifiedTrajectory({ producedByAgentId: SKILL_HELDOUT_VERIFIER_ID }),
      deps
    );

    expect(res.admitted).toBe(false);
    expect(res.decision?.decision).toBe("reject");
    const report = res.decision?.metadata?.promotionPolicy as { reasonCodes?: string[] } | undefined;
    expect(report?.reasonCodes).toContain("self_authored_grader");
    expect(deps.store.load()).toHaveLength(0);
    expect(deps.ledger.size()).toBe(1);
  });

  it("extraction failure short-circuits before the kernel (no decision, no ledger entry, nothing persisted)", async () => {
    const deps = makeDeps();
    const res = await admitSkillFromTrajectory(verifiedTrajectory({ receipts: [] }), deps);

    expect(res.admitted).toBe(false);
    expect(res.decision).toBeUndefined();
    expect(res.reason).toContain("unverified or has too few examples");
    expect(deps.store.load()).toHaveLength(0);
    expect(deps.ledger.size()).toBe(0); // no candidate ⇒ kernel never consulted
  });
});
