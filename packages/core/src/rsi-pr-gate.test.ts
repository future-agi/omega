// rsi-pr-gate — the GRADED self-improve gate (the moat). A change opens a PR ONLY after a PRODUCER-INDEPENDENT
// grader passes it without regression, and the verdict is sealed into a hash-chained, offline-verifiable
// receipt. These prove: the gate law, the receipt chain (tamper-evident), independence enforcement, and the
// runtime's three outcomes (proposal_failed / graded-accepted / graded-refused).

import { describe, expect, it } from "vitest";

import {
  OMEGA_SELF_IMPROVE_RECEIPT_GENESIS_HASH,
  OMEGA_SELF_IMPROVE_RECEIPT_PROTOCOL,
  computeSelfImproveReceiptHash,
  gradeAcceptsChange,
  runGradedSelfImprove,
  sealSelfImproveReceipt,
  verifySelfImproveReceiptChain,
  type IndependentGrade,
  type IndependentGrader,
  type SelfImproveChangeProposal,
  type SelfImproveProposer,
} from "./rsi-pr-gate.js";

const PROPOSAL: SelfImproveChangeProposal = {
  summary: "Tighten the retry backoff",
  head: "omega/self-improve/alpha",
  title: "Self-improve: tighten retry backoff",
  body: "Reduce thundering-herd on 429s.",
  diffHash: "diff_sha_alpha",
};

function proposerOf(proposal: SelfImproveChangeProposal | undefined): SelfImproveProposer {
  return { propose: async () => proposal };
}

function graderOf(grade: IndependentGrade): IndependentGrader {
  return { grade: async () => grade };
}

const PASS_GRADE: IndependentGrade = {
  pass: true,
  baselineFitness: 0.7,
  candidateFitness: 0.9,
  evidence: "held-out suite 90/100 vs baseline 70/100",
  gradedBy: "held-out-test-suite",
};

describe("gradeAcceptsChange — the gate law", () => {
  it("accepts a passing, non-regressing grade", () => {
    expect(gradeAcceptsChange(PASS_GRADE)).toBe(true);
  });

  it("REFUSES a grade the verifier failed (even if fitness rose)", () => {
    expect(gradeAcceptsChange({ ...PASS_GRADE, pass: false })).toBe(false);
  });

  it("REFUSES a 'passing' change that regresses the baseline (looser grader bar cannot override no-regression)", () => {
    expect(gradeAcceptsChange({ ...PASS_GRADE, pass: true, baselineFitness: 0.9, candidateFitness: 0.7 })).toBe(false);
  });

  it("accepts an exactly-equal fitness (equal is not a regression)", () => {
    expect(gradeAcceptsChange({ ...PASS_GRADE, baselineFitness: 0.8, candidateFitness: 0.8 })).toBe(true);
  });
});

describe("runGradedSelfImprove — propose → grade → seal", () => {
  it("proposal_failed when the proposer produces no change (nothing to grade, no receipt)", async () => {
    const outcome = await runGradedSelfImprove({
      owner: "acme",
      repo: "widgets",
      goal: "be better",
      repoRoot: "/tmp/wt",
      base: "main",
      proposer: proposerOf(undefined),
      grader: graderOf(PASS_GRADE),
    });
    expect(outcome.kind).toBe("proposal_failed");
  });

  it("graded + accepted with a pass verdict receipt when the independent grader passes", async () => {
    const outcome = await runGradedSelfImprove({
      owner: "acme",
      repo: "widgets",
      goal: "tighten retries",
      repoRoot: "/tmp/wt",
      base: "main",
      proposalId: "rsi-1",
      proposer: proposerOf(PROPOSAL),
      grader: graderOf(PASS_GRADE),
      now: () => 1_700_000_000_000,
    });
    expect(outcome.kind).toBe("graded");
    if (outcome.kind !== "graded") return;
    expect(outcome.accepted).toBe(true);
    expect(outcome.receipt.verdict).toBe("pass");
    expect(outcome.receipt.proposalHash).toBe("diff_sha_alpha");
    expect(outcome.receipt.grade.candidateFitness).toBe(0.9);
    expect(outcome.receipt.protocol).toBe(OMEGA_SELF_IMPROVE_RECEIPT_PROTOCOL);
    expect(outcome.receipt.prevReceiptHash).toBe(OMEGA_SELF_IMPROVE_RECEIPT_GENESIS_HASH);
    // The receipt is self-consistent (its hash recomputes).
    expect(computeSelfImproveReceiptHash(outcome.receipt)).toBe(outcome.receipt.receiptHash);
  });

  it("graded + NOT accepted (the moat) with a fail verdict receipt when the grade fails — this is what blocks the PR", async () => {
    const outcome = await runGradedSelfImprove({
      owner: "acme",
      repo: "widgets",
      goal: "risky change",
      repoRoot: "/tmp/wt",
      base: "main",
      proposer: proposerOf(PROPOSAL),
      grader: graderOf({ ...PASS_GRADE, pass: false, candidateFitness: 0.5, evidence: "held-out suite regressed" }),
    });
    expect(outcome.kind).toBe("graded");
    if (outcome.kind !== "graded") return;
    expect(outcome.accepted).toBe(false);
    expect(outcome.receipt.verdict).toBe("fail");
  });

  it("throws when the same object is both proposer and grader (producer-independence violated)", async () => {
    const both = { propose: async () => PROPOSAL, grade: async () => PASS_GRADE };
    await expect(
      runGradedSelfImprove({
        owner: "acme",
        repo: "widgets",
        goal: "cheat",
        repoRoot: "/tmp/wt",
        base: "main",
        proposer: both,
        grader: both,
      }),
    ).rejects.toThrow(/not independent/i);
  });
});

describe("verifySelfImproveReceiptChain — tamper-evident merge-rate ledger", () => {
  function chainOf(count: number) {
    const receipts = [];
    let prev = OMEGA_SELF_IMPROVE_RECEIPT_GENESIS_HASH;
    for (let i = 0; i < count; i += 1) {
      const receipt = sealSelfImproveReceipt(
        {
          owner: "acme",
          repo: "widgets",
          goal: `goal ${i}`,
          proposalId: `rsi-${i}`,
          proposalHash: `diff_${i}`,
          verdict: i % 2 === 0 ? "pass" : "fail",
          grade: { pass: i % 2 === 0, baselineFitness: 0.5, candidateFitness: 0.6, evidence: `e${i}` },
          gradedAt: new Date(1_700_000_000_000 + i).toISOString(),
        },
        prev,
      );
      receipts.push(receipt);
      prev = receipt.receiptHash;
    }
    return receipts;
  }

  it("verifies an intact chain", () => {
    expect(verifySelfImproveReceiptChain(chainOf(3))).toMatchObject({ ok: true, checked: 3 });
  });

  it("detects an edited receipt (content hash mismatch)", () => {
    const chain = chainOf(3);
    const tampered = [...chain];
    tampered[1] = { ...chain[1]!, goal: "SECRETLY CHANGED" };
    expect(verifySelfImproveReceiptChain(tampered)).toMatchObject({ ok: false, brokenAtIndex: 1, reason: "content_hash_mismatch" });
  });

  it("detects a reordered / dropped receipt (prev hash mismatch)", () => {
    const chain = chainOf(3);
    const reordered = [chain[0]!, chain[2]!, chain[1]!];
    expect(verifySelfImproveReceiptChain(reordered)).toMatchObject({ ok: false, reason: "prev_hash_mismatch" });
  });
});
