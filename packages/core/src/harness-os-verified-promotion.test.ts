// Omega Agent Harness OS - VERIFIED release promotion (Phase 1E completion) tests.
//
// promoteReleaseVerified is the path where the reality harness actually RUNS: fresh execution NOW, under
// a contract that always demands a QUORUM, decided by the one promotion kernel where the quorum-demanded
// rule refuses anything without a satisfying quorum receipt. These tests drive the REAL flow (real
// command execution via the pre-registered command oracle, real ledger, real refusal errors) — no mocks
// of the path under test.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { createHarnessOs, readJsonlSync } from "./harness-os-runtime.js";
import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  type GroundTruthReceipt
} from "./harness-os-contracts.js";
import { decidePromotion } from "./harness-os-promotion-kernel.js";
import { OMEGA_REALITY_HARNESS_PROTOCOL } from "./harness-os-reality-harness.js";
import {
  AgentReleasePromotionRefusedError,
  type AgentReleaseGate,
  type AgentReleaseGateKind,
  type AgentReleaseGateStatus,
  type AgentReleaseRecord
} from "./releases.js";

const tmpDirs: string[] = [];
function scratchDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-verified-promo-"));
  tmpDirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of tmpDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function gate(kind: AgentReleaseGateKind, status: AgentReleaseGateStatus, required = true): AgentReleaseGate {
  return { id: kind, kind, name: `${kind} gate`, status, required, summary: `${kind} ${status}`, evidenceIds: [] };
}

function readyRelease(gates: readonly AgentReleaseGate[], overrides: Partial<AgentReleaseRecord> = {}): AgentReleaseRecord {
  return {
    id: "rel_verified",
    agentId: "ag_test",
    agentName: "Test Agent",
    environment: "staging",
    status: "ready",
    fingerprint: "f".repeat(64),
    createdAt: "2026-07-01T00:00:00.000Z",
    createdBy: "author-1",
    policy: { id: "test", allowWarnings: true },
    agent: { id: "ag_test", name: "Test Agent", instructions: "do the work", model: "static" },
    promptVersions: [],
    gates: [...gates],
    evidence: [],
    approvals: [],
    artifacts: [],
    ...overrides
  };
}

const PASSING_CMD = [process.execPath, "-e", "process.exit(0)"] as const;
const FAILING_CMD = [process.execPath, "-e", "console.error('broke'); process.exit(3)"] as const;

describe("promoteReleaseVerified - fresh reality verification under a demanded quorum", () => {
  it("promotes when the FRESH check passes: strong quorum receipt joins the medium record receipts", async () => {
    const root = scratchDir();
    const os = createHarnessOs({ rootDir: root });
    const release = readyRelease([gate("eval", "passed")], {
      evidence: [{
        id: "opt_verified",
        kind: "optimization_run",
        status: "accepted",
        passed: true,
        score: 0.9,
        summary: "Selected v1 at score 0.9",
        metadata: {
          candidateVerdict: {
            candidateId: "v1",
            score: 0.9,
            bar: 0.8,
            barLabel: "minScore",
            baseline: { id: "v0", score: 0.7 },
            delta: 0.2,
            won: true
          }
        }
      }]
    });

    const promoted = await os.promoteReleaseVerified(release, {
      verifyCommand: [...PASSING_CMD],
      promotedBy: "rm",
      reason: "fresh check green"
    });

    expect(promoted.status).toBe("promoted");
    expect(promoted.metadata?.promotionDecision).toBe("promote");

    // The ledger holds the decision, and its evidence includes a QUORUM-mode strong receipt minted by
    // the reality harness (not a translated record) — the thing plain promoteRelease can never produce.
    const entries = os.promotion.ledger.list();
    expect(entries.length).toBe(1);
    expect(entries[0]!.decision.candidateVerdict).toMatchObject({
      candidateId: "v1",
      score: 0.9,
      bar: 0.8,
      baseline: { id: "v0", score: 0.7 },
      won: true
    });
    const receipts = entries[0]!.decision.groundTruthReceipts;
    const quorumReceipt = receipts.find((r) => r.metadata?.mode === "quorum");
    expect(quorumReceipt).toBeDefined();
    expect(quorumReceipt?.metadata?.harness).toBe(OMEGA_REALITY_HARNESS_PROTOCOL);
    expect(quorumReceipt?.status).toBe("passed");
    expect(quorumReceipt?.verifier.trustTier).toBe("strong");
    expect(quorumReceipt?.verifier.id).toBe("harness-os-command-oracle");

    // Durable: the decision survives on disk (Article XI - refusals AND promotes are audit history).
    const onDisk = readJsonlSync(path.join(root, "promotion", "decisions.jsonl"));
    expect(onDisk.records.length).toBe(1);
  });

  it("REFUSES when the fresh check fails: the veto out-ranks every passing recorded gate", async () => {
    const os = createHarnessOs({ rootDir: scratchDir() });
    // Every RECORDED gate passed - the exact confident-wrong shape: the record says fine, reality says no.
    const release = readyRelease([gate("eval", "passed"), gate("benchmark", "passed")]);

    await expect(
      os.promoteReleaseVerified(release, { verifyCommand: [...FAILING_CMD], reason: "should veto" })
    ).rejects.toThrowError(AgentReleasePromotionRefusedError);

    // The refusal is ledger-recorded (durable audit), with the failed fresh receipt as evidence.
    const entries = os.promotion.ledger.list();
    expect(entries.length).toBe(1);
    expect(entries[0]!.decision.decision).not.toBe("promote");
    expect(entries[0]!.decision.groundTruthReceipts.some((r) => r.status === "failed")).toBe(true);
  });

  it("REFUSES fail-closed when the fresh check cannot run at all (spawn failure ⇒ no quorum evidence)", async () => {
    const os = createHarnessOs({ rootDir: scratchDir() });
    const release = readyRelease([gate("eval", "passed")]);

    await expect(
      os.promoteReleaseVerified(release, { verifyCommand: ["/definitely/not/a/real/binary-omega-x"] })
    ).rejects.toThrowError(AgentReleasePromotionRefusedError);
    expect(os.promotion.ledger.list()[0]?.decision.decision).not.toBe("promote");
  });

  it("rejects an invalid verifyCommand eagerly (invalid_options), without touching the ledger", async () => {
    const os = createHarnessOs();
    await expect(os.promoteReleaseVerified(readyRelease([gate("eval", "passed")]), { verifyCommand: [] })).rejects.toThrowError(
      /verifyCommand/
    );
    expect(os.promotion.ledger.size()).toBe(0);
  });

  it("honors a strengthened quorum: demanding a refuter no default oracle can satisfy ⇒ refuse (fail-closed)", async () => {
    const os = createHarnessOs({ rootDir: scratchDir() });
    const release = readyRelease([gate("eval", "passed")]);
    // The runtime has only the command oracle (a verifier). requireRefutation demands an adversary; none
    // is registered, so the quorum cannot be met and the promotion must refuse - never silently pass.
    await expect(
      os.promoteReleaseVerified(release, {
        verifyCommand: [...PASSING_CMD],
        quorum: { minDecisiveOracles: 1, requireRefutation: true }
      })
    ).rejects.toThrowError(AgentReleasePromotionRefusedError);
  });
});

// ---------------------------------------------------------------------------
// The kernel-level rule in isolation: contracts that demand a quorum refuse
// receipts that were not minted by the quorum path (or whose census falls short).
// ---------------------------------------------------------------------------

function plainStrongReceipt(): GroundTruthReceipt {
  return createGroundTruthReceipt({
    subject: { kind: "release", id: "rel_x" },
    verifier: { id: "independent-verifier", kind: "execution", trustTier: "strong", independent: true },
    checks: [{ id: "c1", status: "passed", assertions: ["ran fine"] }]
  });
}

function quorumModeReceipt(census: Record<string, number>): GroundTruthReceipt {
  return createGroundTruthReceipt({
    subject: { kind: "release", id: "rel_x" },
    verifier: { id: "independent-verifier", kind: "execution", trustTier: "strong", independent: true },
    checks: [{ id: "c1", status: "passed", assertions: ["quorum met"] }],
    metadata: {
      harness: OMEGA_REALITY_HARNESS_PROTOCOL,
      mode: "quorum",
      quorum: {
        total: census.total ?? 1,
        passish: census.passish ?? 1,
        failed: census.failed ?? 0,
        warning: 0,
        insufficient: 0,
        distinctKinds: census.distinctKinds ?? 1,
        independent: census.independent ?? 1,
        refutersRun: census.refutersRun ?? 0,
        refutersCleared: census.refutersCleared ?? 0,
        vetoedBy: []
      }
    }
  });
}

describe("promotion kernel - quorum-demanded rule", () => {
  const producer = { id: "author-1", kind: "agent" as const };
  const subject = { kind: "release", id: "rel_x" };

  function contractWithQuorum(quorum: Parameters<typeof createGroundTruthContract>[0]["quorum"]) {
    return createGroundTruthContract({
      subjectKind: "release",
      requiredTrustTier: "strong",
      allowedOracleKinds: ["execution"],
      quorum
    });
  }

  it("refuses a passing NON-quorum receipt when the contract demands a quorum", () => {
    const decision = decidePromotion({
      subject,
      producer,
      receipts: [plainStrongReceipt()],
      contract: contractWithQuorum({ minDecisiveOracles: 1 }),
      policy: {},
      decidedBy: "kernel-test"
    });
    expect(decision.decision).not.toBe("promote");
    expect(JSON.stringify(decision.metadata ?? {})).toContain("quorum_not_satisfied");
  });

  it("refuses a quorum receipt whose recorded census falls short of the contract's policy (re-derived, not trusted)", () => {
    const decision = decidePromotion({
      subject,
      producer,
      receipts: [quorumModeReceipt({ passish: 1, distinctKinds: 1, independent: 0 })],
      contract: contractWithQuorum({ minDecisiveOracles: 1, minIndependentOracles: 1 }),
      policy: {},
      decidedBy: "kernel-test"
    });
    expect(decision.decision).not.toBe("promote");
  });

  it("promotes when the quorum receipt's census satisfies the demanded policy", () => {
    const decision = decidePromotion({
      subject,
      producer,
      receipts: [quorumModeReceipt({ passish: 2, distinctKinds: 2, independent: 2 })],
      contract: contractWithQuorum({ minDecisiveOracles: 2, minDistinctKinds: 2, minIndependentOracles: 2 }),
      policy: {},
      decidedBy: "kernel-test"
    });
    expect(decision.decision).toBe("promote");
  });

  it("does not apply (unchanged behavior) when the contract carries no quorum", () => {
    const decision = decidePromotion({
      subject,
      producer,
      receipts: [plainStrongReceipt()],
      contract: createGroundTruthContract({ subjectKind: "release", requiredTrustTier: "strong", allowedOracleKinds: ["execution"] }),
      policy: {},
      decidedBy: "kernel-test"
    });
    expect(decision.decision).toBe("promote");
  });
});
