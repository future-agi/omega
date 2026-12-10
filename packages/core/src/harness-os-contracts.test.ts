import { describe, expect, it } from "vitest";
import {
  OMEGA_ARTIFACT_REF_PROTOCOL,
  OMEGA_GROUND_TRUTH_RECEIPT_PROTOCOL,
  OMEGA_PROMOTION_DECISION_PROTOCOL,
  createAgentProcessRef,
  createArtifactRef,
  createGroundTruthContract,
  createGroundTruthReceipt,
  createMemoryScopeRef,
  createPromotionDecision,
  createRealtimeSessionRef,
  isGroundTruthReceipt,
  parseGroundTruthReceipt,
  promotionDecisionAllowsPromotion,
  summarizeGroundTruthReceipt,
  validateGroundTruthReceipt
} from "./index.js";

function passingReceipt() {
  const contract = createGroundTruthContract({
    id: "contract_release",
    subjectKind: "release",
    requiredTrustTier: "strong",
    allowedOracleKinds: ["execution"],
    requiredEvidenceRefs: ["test-log"]
  });

  return createGroundTruthReceipt({
    id: "receipt_release",
    generatedAt: "2026-07-01T10:00:00.000Z",
    subject: {
      kind: "release",
      id: "omega-core-contract-slice"
    },
    contract,
    verifier: {
      id: "vitest-core",
      kind: "execution",
      trustTier: "strong",
      independent: true
    },
    checks: [{
      id: "unit-tests",
      status: "passed",
      assertions: ["core contract tests passed"],
      evidenceRefs: ["test-log"],
      command: {
        command: ["pnpm", "--filter", "@omega/core", "test", "--", "src/harness-os-contracts.test.ts"],
        exitCode: 0,
        durationMs: 1
      }
    }]
  });
}

describe("Omega harness OS contracts", () => {
  it("creates stable refs for process, artifact, memory, and realtime lanes", () => {
    const process = createAgentProcessRef({
      id: "process_1",
      kind: "agent",
      status: "running",
      agentId: "agent_researcher",
      sessionId: "session_1"
    });
    const artifact = createArtifactRef({
      id: "artifact_1",
      kind: "proof",
      uri: "file://proof.json",
      sha256: "abc123",
      sizeBytes: 42
    });
    const memory = createMemoryScopeRef({
      id: "memory_process_1",
      scope: "process",
      processId: process.id,
      workspaceId: "omega"
    });
    const realtime = createRealtimeSessionRef({
      id: "realtime_1",
      provider: "livekit",
      roomId: "room_1",
      status: "active",
      participantIds: ["human", "agent", "human"],
      processId: process.id
    });

    expect(process).toMatchObject({ protocol: "omega-agent-process-ref/v0", id: "process_1", status: "running" });
    expect(artifact).toMatchObject({ protocol: OMEGA_ARTIFACT_REF_PROTOCOL, kind: "proof" });
    expect(memory).toMatchObject({ protocol: "omega-memory-scope-ref/v0", scope: "process", processId: "process_1" });
    expect(realtime.participantIds).toEqual(["human", "agent"]);
  });

  it("creates a ground-truth receipt and validates the wire shape", () => {
    const receipt = passingReceipt();

    expect(receipt.protocol).toBe(OMEGA_GROUND_TRUTH_RECEIPT_PROTOCOL);
    expect(receipt.status).toBe("passed");
    expect(isGroundTruthReceipt(receipt)).toBe(true);
    expect(parseGroundTruthReceipt(receipt)).toBe(receipt);
    expect(summarizeGroundTruthReceipt(receipt)).toContain("subject=release:omega-core-contract-slice");
  });

  it("aggregates skipped checks as oracle_insufficient", () => {
    const receipt = createGroundTruthReceipt({
      subject: { kind: "tool", id: "forge_candidate" },
      verifier: {
        id: "dry-run",
        kind: "simulation",
        trustTier: "weak",
        independent: false
      },
      checks: [{
        id: "not-executed",
        status: "skipped",
        assertions: ["sandbox unavailable"]
      }]
    });

    expect(receipt.status).toBe("oracle_insufficient");
  });

  it("enforces the contract trust tier, oracle kind, and evidence refs", () => {
    const contract = createGroundTruthContract({
      subjectKind: "tool",
      requiredTrustTier: "strong",
      allowedOracleKinds: ["execution"],
      requiredEvidenceRefs: ["held-out-log"]
    });

    expect(() => createGroundTruthReceipt({
      subject: { kind: "tool", id: "candidate_tool" },
      contract,
      verifier: {
        id: "model-judge",
        kind: "model_judge",
        trustTier: "weak",
        independent: false
      },
      checks: [{
        id: "judged",
        status: "passed",
        assertions: ["looks good"],
        evidenceRefs: ["model-output"]
      }]
    })).toThrow("not allowed by contract");

    expect(() => createGroundTruthReceipt({
      subject: { kind: "tool", id: "candidate_tool" },
      contract,
      verifier: {
        id: "executor",
        kind: "execution",
        trustTier: "strong",
        independent: true
      },
      checks: [{
        id: "executed",
        status: "passed",
        assertions: ["ran command"],
        evidenceRefs: ["different-log"]
      }]
    })).toThrow("missing required evidence refs");
  });

  it("fails closed for promotion unless a passing ground-truth receipt is attached", () => {
    expect(() => createPromotionDecision({
      decision: "promote",
      subject: { kind: "release", id: "release_without_receipt" },
      reason: "manual optimism"
    })).toThrow("cannot promote without");

    const receipt = passingReceipt();
    const decision = createPromotionDecision({
      id: "promotion_release",
      decision: "promote",
      subject: { kind: "release", id: "omega-core-contract-slice" },
      reason: "execution proof passed",
      groundTruthReceipts: [receipt],
      proofReceiptRefs: ["proof-store:receipt_release"]
    });

    expect(decision.protocol).toBe(OMEGA_PROMOTION_DECISION_PROTOCOL);
    expect(decision.groundTruthReceipts).toHaveLength(1);
    expect(promotionDecisionAllowsPromotion(decision)).toBe(true);
  });

  it("reports validation issues for malformed ground-truth receipts", () => {
    const validation = validateGroundTruthReceipt({
      protocol: OMEGA_GROUND_TRUTH_RECEIPT_PROTOCOL,
      status: "passed",
      id: "bad",
      generatedAt: "2026-07-01T10:00:00.000Z",
      subject: { kind: "", id: "" },
      verifier: { id: "verifier", kind: "execution", trustTier: "strong", independent: true },
      checks: []
    });

    expect(validation.ok).toBe(false);
    expect(validation.issues.map((issue) => issue.path)).toEqual(expect.arrayContaining(["$.subject.kind", "$.subject.id", "$.checks"]));
  });
});
