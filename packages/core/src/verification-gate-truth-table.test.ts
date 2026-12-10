import { describe, expect, it } from "vitest";
import { decideAcceptance, failClosedResult, isDecisivelyAccepted } from "./verification-gate.js";

/** Every one of the 8 input combinations, against the boolean the gate is documented to equal. */
describe("verification gate: exhaustive truth table", () => {
  const bits = [false, true];
  for (const passed of bits) for (const strongVerified of bits) for (const strongChecksExpected of bits) {
    const v = { passed, strongVerified, strongChecksExpected };
    it(`passed=${passed} strong=${strongVerified} expected=${strongChecksExpected}`, () => {
      const d = decideAcceptance(v);
      expect(d.accept).toBe(passed && (strongVerified || !strongChecksExpected));
      expect(d.kind).toBe(!passed ? "failed" : strongVerified ? "verified" : !strongChecksExpected ? "abstain-accept" : "keep-trying");
      expect(d.reason.length).toBeGreaterThan(0);
      expect(isDecisivelyAccepted(v)).toBe(d.kind === "verified");
      const wrapped = failClosedResult({ ...v, observed: "x" });
      if (d.accept) expect(wrapped).toEqual({ ...v, observed: "x" });
      else expect(wrapped).toEqual({ ...v, observed: "x", passed: false, weakOnly: true });
    });
  }

  it("a failed check never passes through failClosedResult, whatever else is set", () => {
    const failed = { passed: false, strongVerified: true, strongChecksExpected: true };
    expect(failClosedResult(failed).passed).toBe(false);
  });
});
