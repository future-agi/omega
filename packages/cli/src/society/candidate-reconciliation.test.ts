import { describe, expect, it } from "vitest";
import {
  SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL,
  normalizeSocietyCandidate,
  societyCandidateReconciliation,
  societyCandidateReconciliationInstruction,
} from "./candidate-reconciliation.js";

describe("society candidate reconciliation", () => {
  it("exposes a stable protocol for durable candidate-resolution receipts", () => {
    expect(SOCIETY_CANDIDATE_RESOLUTION_PROTOCOL).toBe("omega-society-candidate-resolution/v1");
  });

  it("normalizes formatting-only list differences without inventing a conflict", () => {
    const receipt = societyCandidateReconciliation({
      workers: [
        { unitId: "primary", output: "FINAL ANSWER: Alpha, Beta" },
        { unitId: "check", output: "FINAL ANSWER: alpha,beta." },
      ],
      synthesized: "FINAL ANSWER: Alpha, Beta",
    });
    expect(receipt.conflictingConcreteCandidates).toBe(false);
    expect(receipt.synthesizedDiffersFromWorkers).toBe(false);
    expect(receipt.required).toBe(false);
  });

  it("ignores unresolved outputs as votes and records concrete disagreement", () => {
    const receipt = societyCandidateReconciliation({
      workers: [
        { unitId: "primary", output: "FINAL ANSWER: unresolved" },
        { unitId: "first", output: "FINAL ANSWER: Alpha" },
        { unitId: "second", output: "FINAL ANSWER: Beta" },
      ],
      synthesized: "FINAL ANSWER: Gamma",
    });
    expect(receipt.concreteCandidates).toEqual(["alpha", "beta"]);
    expect(receipt.conflictingConcreteCandidates).toBe(true);
    expect(receipt.synthesizedDiffersFromWorkers).toBe(true);
    expect(receipt.required).toBe(true);
    expect(societyCandidateReconciliationInstruction(receipt)).toContain("Do not choose by majority");
  });

  it("keeps candidate normalization source-neutral", () => {
    expect(normalizeSocietyCandidate("  One,  Two! ")).toBe("one,two");
  });
});
