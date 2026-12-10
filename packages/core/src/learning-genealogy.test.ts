import { describe, expect, it } from "vitest";
import type { OmegaNegativeLearningEntry } from "./negative-learning-store.js";
import type { OmegaSelfLearningLoopReceipt } from "./self-learning-loop.js";
import { OMEGA_SELF_LEARNING_LOOP_PROTOCOL } from "./self-learning-loop.js";
import {
  OMEGA_LEARNING_GENEALOGY_PROTOCOL,
  buildLearningGenealogy,
  isLearningGenealogy,
  learningGenealogyToJson,
  summarizeLearningGenealogy
} from "./learning-genealogy.js";

// ---------------------------------------------------------------------------
// Minimal receipt factory — only the fields buildLearningGenealogy reads
// ---------------------------------------------------------------------------

const BASE_PROVENANCE = {
  cohortFingerprint: "cohort-fp-001",
  cohortId: "cohort-001",
  holdoutRatio: 0.2,
  trainRowIds: ["row-1", "row-2", "row-3"],
  holdoutRowIds: ["row-4"],
  sourceExperienceIds: ["exp-1"],
  evidenceRefs: ["eval:run-1"],
  rollbackModelId: "base-model-v1"
};

function makeReceipt(overrides: {
  loopId: string;
  outcome: OmegaSelfLearningLoopReceipt["outcome"];
  readyCapabilities?: string[];
  cohortFingerprint?: string;
  rollbackModelId?: string;
  candidateModelId?: string;
  at?: string;
  baseModel?: string;
}): OmegaSelfLearningLoopReceipt {
  const at = overrides.at ?? "2026-06-01T00:00:00.000Z";
  const cohortFingerprint = overrides.cohortFingerprint ?? BASE_PROVENANCE.cohortFingerprint;
  const rollbackModelId = overrides.rollbackModelId ?? BASE_PROVENANCE.rollbackModelId;
  const baseModel = overrides.baseModel ?? "base-model-v1";
  const candidateModelId = overrides.candidateModelId;
  const readyCapabilities = overrides.readyCapabilities ?? ["citation-retrieval"];

  const fingerprintInput = `${overrides.loopId}-${overrides.outcome}-${cohortFingerprint}`;
  const fingerprint = Buffer.from(fingerprintInput).toString("hex").slice(0, 16);

  return {
    protocol: OMEGA_SELF_LEARNING_LOOP_PROTOCOL,
    loopId: overrides.loopId,
    fingerprint,
    at,
    stage: overrides.outcome === "promoted" ? "gated" : "not-ready",
    outcome: overrides.outcome,
    baseModel,
    readiness: {
      readyForTraining: readyCapabilities.length > 0,
      selectedRowCount: 4,
      readyCapabilities,
      reasons: []
    },
    provenance: {
      ...BASE_PROVENANCE,
      cohortFingerprint,
      rollbackModelId
    },
    ...(candidateModelId !== undefined ? { candidateModelId } : {}),
    reasons: [],
    summary: `${overrides.outcome} summary`
  };
}

function makeNegativeEntry(overrides: {
  entryId: string;
  cohortFingerprint: string;
  baseModel: string;
  candidateModelId?: string;
  recordedAt?: string;
}): OmegaNegativeLearningEntry {
  const key = `baseModel=${overrides.baseModel} cohortFingerprint=${overrides.cohortFingerprint}`;
  return {
    entryId: overrides.entryId,
    key,
    recordedAt: overrides.recordedAt ?? "2026-06-01T12:00:00.000Z",
    cohortFingerprint: overrides.cohortFingerprint,
    baseModel: overrides.baseModel,
    candidateModelId: overrides.candidateModelId,
    gateDecision: "reject",
    regressionReasons: ["net improvement below threshold"]
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("buildLearningGenealogy", () => {
  it("empty inputs produce a valid genealogy with no nodes and no edges", () => {
    const genealogy = buildLearningGenealogy({ receipts: [], negativeEntries: [] });
    expect(genealogy.protocol).toBe(OMEGA_LEARNING_GENEALOGY_PROTOCOL);
    expect(genealogy.inputCount).toBe(0);
    expect(genealogy.nodes).toHaveLength(0);
    expect(genealogy.supersedes).toHaveLength(0);
    expect(genealogy.promotedCapabilities).toHaveLength(0);
    expect(genealogy.heads).toEqual({});
    expect(typeof genealogy.fingerprint).toBe("string");
  });

  it("a single promoted receipt produces one head node for its capability", () => {
    const receipt = makeReceipt({
      loopId: "loop-1",
      outcome: "promoted",
      readyCapabilities: ["citation-retrieval"],
      candidateModelId: "candidate-v2"
    });

    const genealogy = buildLearningGenealogy({ receipts: [receipt] });
    expect(genealogy.nodes).toHaveLength(1);

    const node = genealogy.nodes[0]!;
    expect(node.outcome).toBe("promote");
    expect(node.capability).toBe("citation-retrieval");
    expect(node.isHead).toBe(true);
    expect(node.candidateModelId).toBe("candidate-v2");
    expect(node.rejectedBranch).toBe(false);
    expect(node.supersedes).toBeUndefined();
    expect(node.supersededBy).toBeUndefined();

    expect(genealogy.promotedCapabilities).toEqual(["citation-retrieval"]);
    expect(genealogy.heads["citation-retrieval"]).toBe(node.nodeId);
  });

  // CONTROL 1: two promotions for the same capability → supersedes edge + later one is head
  it("[control-1] two promotions for the SAME capability produce a supersedes edge + later is head", () => {
    const receiptA = makeReceipt({
      loopId: "loop-A",
      outcome: "promoted",
      readyCapabilities: ["code-generation"],
      candidateModelId: "candidate-code-v2",
      at: "2026-06-01T00:00:00.000Z"
    });
    const receiptB = makeReceipt({
      loopId: "loop-B",
      outcome: "promoted",
      readyCapabilities: ["code-generation"],
      candidateModelId: "candidate-code-v3",
      at: "2026-06-02T00:00:00.000Z"
    });

    const genealogy = buildLearningGenealogy({ receipts: [receiptA, receiptB] });

    expect(genealogy.nodes).toHaveLength(2);
    expect(genealogy.supersedes).toHaveLength(1);

    const nodeA = genealogy.nodes.find((n) => n.loopId === "loop-A")!;
    const nodeB = genealogy.nodes.find((n) => n.loopId === "loop-B")!;
    expect(nodeA).toBeDefined();
    expect(nodeB).toBeDefined();

    // The LATER promotion (B) is the head.
    expect(nodeB.isHead).toBe(true);
    expect(nodeA.isHead).toBe(false);

    // B supersedes A.
    expect(nodeB.supersedes).toBe(nodeA.nodeId);
    // A records that it was superseded by B.
    expect(nodeA.supersededBy).toBe(nodeB.nodeId);

    // The supersedes edge list confirms the relationship.
    const edge = genealogy.supersedes[0]!;
    expect(edge.from).toBe(nodeB.nodeId);
    expect(edge.to).toBe(nodeA.nodeId);
    expect(edge.capability).toBe("code-generation");

    // Only one capability improved, B is the head.
    expect(genealogy.promotedCapabilities).toEqual(["code-generation"]);
    expect(genealogy.heads["code-generation"]).toBe(nodeB.nodeId);
  });

  // CONTROL 2: a rejected outcome produces a reject node, NOT a head
  it("[control-2] a rejected receipt produces a reject node that is NOT a head", () => {
    const receipt = makeReceipt({
      loopId: "loop-reject-1",
      outcome: "rejected",
      readyCapabilities: ["tool-calling"],
      candidateModelId: "candidate-tools-v2"
    });

    const genealogy = buildLearningGenealogy({ receipts: [receipt] });
    expect(genealogy.nodes).toHaveLength(1);

    const node = genealogy.nodes[0]!;
    expect(node.outcome).toBe("reject");
    expect(node.isHead).toBe(false);
    expect(node.rejectedBranch).toBe(false); // receipt-sourced, not a negative-entry
    expect(genealogy.promotedCapabilities).toHaveLength(0);
    expect(genealogy.heads).toEqual({});
  });

  // CONTROL 2b: a negative-learning entry produces a rejected_branch node, NOT a head
  it("[control-2b] a negative-learning entry is a rejected_branch node, NOT a head", () => {
    const entry = makeNegativeEntry({
      entryId: "neg-entry-001",
      cohortFingerprint: "cohort-fp-001",
      baseModel: "base-model-v1",
      candidateModelId: "candidate-failed-v2"
    });

    const genealogy = buildLearningGenealogy({ receipts: [], negativeEntries: [entry] });
    expect(genealogy.nodes).toHaveLength(1);

    const node = genealogy.nodes[0]!;
    expect(node.outcome).toBe("reject");
    expect(node.isHead).toBe(false);
    expect(node.rejectedBranch).toBe(true);
    expect(node.source).toBe("negative-entry");
    expect(genealogy.promotedCapabilities).toHaveLength(0);
  });

  // CONTROL 3: summary counts promotions/rejections/improved-capabilities correctly
  it("[control-3] summarizeLearningGenealogy counts promotions/rejections/capabilitiesImproved correctly", () => {
    // 2 promotions (different capabilities), 1 rejection, 1 abort, 1 lightweight
    const promotedA = makeReceipt({
      loopId: "loop-promote-1",
      outcome: "promoted",
      readyCapabilities: ["reasoning"],
      candidateModelId: "cand-r1"
    });
    const promotedB = makeReceipt({
      loopId: "loop-promote-2",
      outcome: "promoted",
      readyCapabilities: ["summarization"],
      candidateModelId: "cand-s1"
    });
    const rejected = makeReceipt({
      loopId: "loop-reject-2",
      outcome: "rejected",
      readyCapabilities: ["reasoning"],
      candidateModelId: "cand-r-fail"
    });
    const aborted = makeReceipt({
      loopId: "loop-abort-1",
      outcome: "not-ready",
      readyCapabilities: []
    });
    const lightweight = makeReceipt({
      loopId: "loop-lw-1",
      outcome: "lightweight-mode-selected",
      readyCapabilities: ["memory-recall"]
    });
    const negEntry = makeNegativeEntry({
      entryId: "neg-000",
      cohortFingerprint: "cohort-fp-002",
      baseModel: "base-model-v1"
    });

    const genealogy = buildLearningGenealogy({
      receipts: [promotedA, promotedB, rejected, aborted, lightweight],
      negativeEntries: [negEntry]
    });

    const summary = summarizeLearningGenealogy(genealogy);
    expect(summary.promotions).toBe(2);
    // 1 receipt-rejected + 1 negative-entry = 2 rejections
    expect(summary.rejections).toBe(2);
    expect(summary.aborts).toBe(1);
    expect(summary.lightweightSelections).toBe(1);
    // 2 distinct capabilities promoted
    expect(summary.capabilitiesImproved).toBe(2);
    expect(Object.keys(summary.currentHeads)).toHaveLength(2);
  });

  // CONTROL 4: deterministic — identical inputs produce identical genealogy + fingerprint
  it("[control-4] identical inputs always produce an identical genealogy and fingerprint", () => {
    const receipts = [
      makeReceipt({ loopId: "loop-x1", outcome: "promoted", readyCapabilities: ["classification"] }),
      makeReceipt({ loopId: "loop-x2", outcome: "rejected", readyCapabilities: ["classification"] }),
      makeReceipt({
        loopId: "loop-x3",
        outcome: "promoted",
        readyCapabilities: ["classification"],
        candidateModelId: "cand-cls-v2"
      })
    ];
    const negativeEntries = [
      makeNegativeEntry({ entryId: "neg-x1", cohortFingerprint: "cohort-fp-001", baseModel: "base-model-v1" })
    ];

    const g1 = buildLearningGenealogy({ receipts, negativeEntries });
    const g2 = buildLearningGenealogy({ receipts, negativeEntries });

    expect(g1.fingerprint).toBe(g2.fingerprint);
    expect(g1.nodes.length).toBe(g2.nodes.length);
    expect(g1.supersedes.length).toBe(g2.supersedes.length);
    // Deep equality on the full structure
    expect(learningGenealogyToJson(g1)).toEqual(learningGenealogyToJson(g2));
  });

  it("three promotions for the same capability chain correctly: head is the last, supersedes forms a chain", () => {
    const r1 = makeReceipt({ loopId: "chain-1", outcome: "promoted", readyCapabilities: ["routing"] });
    const r2 = makeReceipt({ loopId: "chain-2", outcome: "promoted", readyCapabilities: ["routing"] });
    const r3 = makeReceipt({ loopId: "chain-3", outcome: "promoted", readyCapabilities: ["routing"] });

    const genealogy = buildLearningGenealogy({ receipts: [r1, r2, r3] });

    const n1 = genealogy.nodes.find((n) => n.loopId === "chain-1")!;
    const n2 = genealogy.nodes.find((n) => n.loopId === "chain-2")!;
    const n3 = genealogy.nodes.find((n) => n.loopId === "chain-3")!;

    // Only the latest is head.
    expect(n1.isHead).toBe(false);
    expect(n2.isHead).toBe(false);
    expect(n3.isHead).toBe(true);

    // Chain: n3 supersedes n2, n2 supersedes n1.
    expect(n3.supersedes).toBe(n2.nodeId);
    expect(n2.supersedes).toBe(n1.nodeId);
    expect(n1.supersedes).toBeUndefined();

    // Reverse pointers.
    expect(n1.supersededBy).toBe(n2.nodeId);
    expect(n2.supersededBy).toBe(n3.nodeId);
    expect(n3.supersededBy).toBeUndefined();

    // Two supersedes edges (n2→n1 and n3→n2).
    expect(genealogy.supersedes).toHaveLength(2);
  });

  it("promotions for different capabilities are independent — no cross-capability supersedes edges", () => {
    const r1 = makeReceipt({ loopId: "cap-a-1", outcome: "promoted", readyCapabilities: ["alpha"] });
    const r2 = makeReceipt({ loopId: "cap-b-1", outcome: "promoted", readyCapabilities: ["beta"] });

    const genealogy = buildLearningGenealogy({ receipts: [r1, r2] });

    expect(genealogy.supersedes).toHaveLength(0);
    expect(genealogy.promotedCapabilities).toEqual(["alpha", "beta"]);

    const nodeA = genealogy.nodes.find((n) => n.loopId === "cap-a-1")!;
    const nodeB = genealogy.nodes.find((n) => n.loopId === "cap-b-1")!;
    expect(nodeA.isHead).toBe(true);
    expect(nodeB.isHead).toBe(true);
    expect(nodeA.supersedes).toBeUndefined();
    expect(nodeB.supersedes).toBeUndefined();
  });

  it("isLearningGenealogy guard accepts a valid genealogy and rejects non-genealogy shapes", () => {
    const genealogy = buildLearningGenealogy({ receipts: [] });
    expect(isLearningGenealogy(genealogy)).toBe(true);
    expect(isLearningGenealogy(null)).toBe(false);
    expect(isLearningGenealogy({})).toBe(false);
    expect(isLearningGenealogy({ protocol: "omega-learning-genealogy/v0" })).toBe(false);
    expect(isLearningGenealogy({ protocol: "other/v0", fingerprint: "x", inputCount: 0, nodes: [], supersedes: [] })).toBe(false);
  });

  it("learningGenealogyToJson serializes to a plain JSON object (no undefined values)", () => {
    const receipt = makeReceipt({
      loopId: "json-test-1",
      outcome: "promoted",
      readyCapabilities: ["classification"],
      candidateModelId: "cand-json-v2"
    });
    const genealogy = buildLearningGenealogy({ receipts: [receipt] });
    const json = learningGenealogyToJson(genealogy);

    // Must be round-trip-safe.
    const reparsed = JSON.parse(JSON.stringify(json)) as unknown;
    expect(isLearningGenealogy(reparsed)).toBe(true);
    // No undefined values in the serialized form.
    expect(JSON.stringify(json)).not.toContain("undefined");
  });

  it("a negative entry matched by cohortFingerprint+baseModel inherits the capability from the receipt", () => {
    const receipt = makeReceipt({
      loopId: "loop-match",
      outcome: "promoted",
      readyCapabilities: ["tool-calling"],
      cohortFingerprint: "cohort-fp-XYZ"
    });
    const entry = makeNegativeEntry({
      entryId: "neg-match-1",
      cohortFingerprint: "cohort-fp-XYZ",
      baseModel: "base-model-v1"
    });

    const genealogy = buildLearningGenealogy({ receipts: [receipt], negativeEntries: [entry] });
    const negNode = genealogy.nodes.find((n) => n.source === "negative-entry")!;
    expect(negNode.capability).toBe("tool-calling");
  });

  it("a negative entry with no matching receipt gets capability 'unknown'", () => {
    const entry = makeNegativeEntry({
      entryId: "neg-orphan",
      cohortFingerprint: "unmatched-cohort",
      baseModel: "base-model-v99"
    });

    const genealogy = buildLearningGenealogy({ receipts: [], negativeEntries: [entry] });
    const negNode = genealogy.nodes[0]!;
    expect(negNode.capability).toBe("unknown");
    expect(negNode.rejectedBranch).toBe(true);
  });

  it("abort and lightweight outcomes are recorded faithfully and never become heads", () => {
    const abort1 = makeReceipt({ loopId: "abort-empty-train", outcome: "empty-train-split", readyCapabilities: [] });
    const abort2 = makeReceipt({ loopId: "abort-empty-holdout", outcome: "empty-holdout", readyCapabilities: [] });
    const abort3 = makeReceipt({ loopId: "abort-skipped", outcome: "skipped-known-bad", readyCapabilities: [] });
    const lw = makeReceipt({ loopId: "lw-1", outcome: "lightweight-mode-selected", readyCapabilities: ["mem"] });

    const genealogy = buildLearningGenealogy({ receipts: [abort1, abort2, abort3, lw] });

    for (const node of genealogy.nodes) {
      expect(node.isHead).toBe(false);
    }
    expect(genealogy.promotedCapabilities).toHaveLength(0);
    const outcomes = genealogy.nodes.map((n) => n.outcome);
    expect(outcomes.filter((o) => o === "abort")).toHaveLength(3);
    expect(outcomes.filter((o) => o === "lightweight")).toHaveLength(1);
  });

  it("summary.currentHeads matches genealogy.heads and points to the actual head node", () => {
    const r1 = makeReceipt({ loopId: "head-check-1", outcome: "promoted", readyCapabilities: ["X"] });
    const r2 = makeReceipt({ loopId: "head-check-2", outcome: "promoted", readyCapabilities: ["X"] });

    const genealogy = buildLearningGenealogy({ receipts: [r1, r2] });
    const summary = summarizeLearningGenealogy(genealogy);

    // Summary currentHeads should match genealogy.heads
    expect(summary.currentHeads).toEqual(genealogy.heads);

    // The head node should be the later one (r2).
    const headNodeId = summary.currentHeads["X"];
    expect(headNodeId).toBeDefined();
    const headNode = genealogy.nodes.find((n) => n.nodeId === headNodeId)!;
    expect(headNode.loopId).toBe("head-check-2");
    expect(headNode.isHead).toBe(true);
  });

  it("node ordering is stable: receipt nodes come first in input order, then negative-entry nodes", () => {
    const r1 = makeReceipt({ loopId: "order-r1", outcome: "promoted", readyCapabilities: ["A"] });
    const r2 = makeReceipt({ loopId: "order-r2", outcome: "rejected", readyCapabilities: ["B"] });
    const e1 = makeNegativeEntry({ entryId: "order-e1", cohortFingerprint: "cf-1", baseModel: "bm-1" });
    const e2 = makeNegativeEntry({ entryId: "order-e2", cohortFingerprint: "cf-2", baseModel: "bm-2" });

    const genealogy = buildLearningGenealogy({ receipts: [r1, r2], negativeEntries: [e1, e2] });

    expect(genealogy.nodes[0]!.loopId).toBe("order-r1");
    expect(genealogy.nodes[1]!.loopId).toBe("order-r2");
    expect(genealogy.nodes[2]!.loopId).toBe("order-e1");
    expect(genealogy.nodes[3]!.loopId).toBe("order-e2");
  });
});
