import { describe, it, expect } from "vitest";
import {
  decideAcceptance,
  failClosedResult,
  isDecisivelyAccepted,
  type AcceptanceInput,
} from "./verification-gate.js";

const v = (passed: boolean, strongVerified: boolean, strongChecksExpected: boolean): AcceptanceInput => ({
  passed,
  strongVerified,
  strongChecksExpected,
});

describe("decideAcceptance — the accept / fail-closed policy", () => {
  it("FAILED: a non-pass never accepts (regardless of the strong bits)", () => {
    const d = decideAcceptance(v(false, false, true));
    expect(d.accept).toBe(false);
    expect(d.kind).toBe("failed");
    expect(d.reason).toMatch(/did not pass/i);
    // strong bits are irrelevant once it has not passed
    expect(decideAcceptance(v(false, true, true)).kind).toBe("failed");
  });

  it("VERIFIED: a pass with a decisive check accepts", () => {
    const d = decideAcceptance(v(true, true, true));
    expect(d.accept).toBe(true);
    expect(d.kind).toBe("verified");
    expect(d.reason).toMatch(/decisive/i);
  });

  it("ABSTAIN-ACCEPT: a pass when no decisive check was expected accepts (no churn)", () => {
    const d = decideAcceptance(v(true, false, false));
    expect(d.accept).toBe(true);
    expect(d.kind).toBe("abstain-accept");
    expect(d.reason).toMatch(/no decisive check|existence/i);
  });

  it("KEEP-TRYING: a weak-only pass when a decisive check was expected does NOT accept", () => {
    const d = decideAcceptance(v(true, false, true));
    expect(d.accept).toBe(false);
    expect(d.kind).toBe("keep-trying");
    expect(d.reason).toMatch(/weak/i);
  });

  it("matches the original boolean `passed && (strongVerified || !strongChecksExpected)` on every combination", () => {
    for (const passed of [true, false]) {
      for (const strongVerified of [true, false]) {
        for (const strongChecksExpected of [true, false]) {
          const original = passed && (strongVerified || !strongChecksExpected);
          expect(decideAcceptance(v(passed, strongVerified, strongChecksExpected)).accept).toBe(original);
        }
      }
    }
  });
});

describe("isDecisivelyAccepted — strict keep-best restore acceptance", () => {
  it("accepts only the verified/decisive case", () => {
    expect(isDecisivelyAccepted(v(true, true, true))).toBe(true);
  });

  it("does not relabel an abstain-accept as decisively accepted", () => {
    expect(decideAcceptance(v(true, false, false)).accept).toBe(true);
    expect(decideAcceptance(v(true, false, false)).kind).toBe("abstain-accept");
    expect(isDecisivelyAccepted(v(true, false, false))).toBe(false);
  });

  it("does not accept weak-only or failed verdicts", () => {
    expect(isDecisivelyAccepted(v(true, false, true))).toBe(false);
    expect(isDecisivelyAccepted(v(false, true, true))).toBe(false);
  });
});

describe("failClosedResult — wrap for a downstream certifier", () => {
  it("returns the verdict UNCHANGED when the gate would accept (verified)", () => {
    const input = { passed: true, strongVerified: true, strongChecksExpected: true, reason: "ok" };
    const out = failClosedResult(input);
    expect(out).toBe(input); // same reference, untouched
    expect(out.passed).toBe(true);
    expect((out as { weakOnly?: boolean }).weakOnly).toBeUndefined();
  });

  it("returns the verdict UNCHANGED on an abstain-accept (no decisive check expected)", () => {
    const input = { passed: true, strongVerified: false, strongChecksExpected: false };
    expect(failClosedResult(input)).toBe(input);
  });

  it("turns a keep-trying (weak-only) pass into passed:false + weakOnly:true, preserving other fields", () => {
    const input = {
      passed: true,
      strongVerified: false,
      strongChecksExpected: true,
      reason: "shape only",
      decisiveKinds: [] as string[],
    };
    const out = failClosedResult(input);
    expect(out.passed).toBe(false);
    expect((out as { weakOnly?: boolean }).weakOnly).toBe(true);
    expect(out.reason).toBe("shape only"); // other fields preserved
    expect(out.strongVerified).toBe(false);
  });
});
