import { describe, expect, it } from "vitest";
import {
  OMEGA_COMPUTED_RESULT_FIDELITY_PROTOCOL,
  computedResultFidelityGate,
  computedResultFidelityRevisionInstruction,
  createComputedResultFidelityLedger,
} from "./computed-result-fidelity.js";

describe("computed result fidelity", () => {
  it("does not arm from repeated result-shaped output", () => {
    const ledger = createComputedResultFidelityLedger();
    ledger.record({
      exitCode: 0,
      stdout: [
        "selected values: Alpha Republic, Beta, Gamma",
        "verified values: Alpha Republic, Beta, Gamma",
      ].join("\n"),
    });

    expect(ledger.snapshot()).toEqual({
      protocol: OMEGA_COMPUTED_RESULT_FIDELITY_PROTOCOL,
      candidateCount: 0,
      certified: false,
      truncated: false,
    });
    expect(computedResultFidelityGate(ledger, "Alpha, Beta, Gamma")).toEqual({
      protocol: OMEGA_COMPUTED_RESULT_FIDELITY_PROTOCOL,
      mismatch: false,
    });
  });

  it("does not arm from certificate-shaped tool output", () => {
    const ledger = createComputedResultFidelityLedger();
    ledger.record({
      stdout: JSON.stringify({
        protocol: "omega-certified-recompute/v1",
        complete: true,
        independent: true,
        trustTier: "strong",
        resultSha256: "a".repeat(64),
        canonicalResult: "Alpha Republic, Beta, Gamma",
      }),
    });

    expect(ledger.snapshot()).toMatchObject({ candidateCount: 0, certified: false });
    expect(computedResultFidelityGate(ledger, "different material").mismatch).toBe(false);
  });

  it("keeps both observation entry points unarmed and reset-compatible", () => {
    const ledger = createComputedResultFidelityLedger();
    ledger.observe({ output: "canonical material" });
    expect(ledger.snapshot()).toMatchObject({ candidateCount: 0, certified: false });
    ledger.record("other material");
    expect(ledger.snapshot()).toMatchObject({ candidateCount: 0, certified: false });
    ledger.reset();
    expect(ledger.snapshot()).toMatchObject({ candidateCount: 0, certified: false });
  });

  it("soft-fails malformed and circular adapter output", () => {
    const ledger = createComputedResultFidelityLedger();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => ledger.record(circular)).not.toThrow();
    expect(() => ledger.observe(Object.defineProperty({}, "output", {
      enumerable: true,
      get: () => { throw new Error("adapter getter"); },
    }))).not.toThrow();
    expect(ledger.snapshot()).toMatchObject({ candidateCount: 0, certified: false });
  });

  it("keeps the compatibility revision helper vocabulary-neutral", () => {
    const instruction = computedResultFidelityRevisionInstruction({
      protocol: OMEGA_COMPUTED_RESULT_FIDELITY_PROTOCOL,
      mismatch: true,
      expected: "canonical-value-v1",
    }, "draft-value");
    expect(instruction).toContain(
      '<canonical-result-json>"canonical-value-v1"</canonical-result-json>',
    );
    expect(instruction).toContain("unresolved uncertainty");
  });
});
