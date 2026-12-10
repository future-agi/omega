import { describe, it, expect } from "vitest";
import { verifyAcceptance, acceptanceFeedback, type AcceptanceConstraint } from "./acceptance-verifier.js";

describe("AcceptanceVerifier — executed acceptance gate (rejects bad deliverables, not just describes them)", () => {
  // The exact raman gap: Gemini shipped a fit on the RAW axis (x0=3745), outside the Raman-shift range.
  const ramanRange: AcceptanceConstraint[] = [
    { kind: "range", path: "G.x0", min: 100, max: 3500, label: "G peak (Raman shift)" },
    { kind: "range", path: "2D.x0", min: 100, max: 3500, label: "2D peak (Raman shift)" }
  ];

  it("REJECTS raman's raw-axis output (the real failure) with an actionable reason", async () => {
    const shipped = { G: { x0: 3745.37 }, "2D": { x0: 6327.98 } }; // what Gemini actually shipped → graded 0.0
    const r = await verifyAcceptance(shipped, ramanRange);
    expect(r.accepted).toBe(false);
    expect(r.violations.join(" ")).toContain("outside the plausible range");
    expect(acceptanceFeedback(r)).toContain("REJECTED");
  });

  it("ACCEPTS any in-range output (a GENERIC plausible value, deliberately NOT the task's answer)", async () => {
    const inRange = { G: { x0: 1500 }, "2D": { x0: 2800 } }; // arbitrary in-range numbers — NOT the real fit values
    const r = await verifyAcceptance(inRange, ramanRange);
    expect(r.accepted).toBe(true);
    expect(r.violations).toHaveLength(0);
  });

  it("REJECTS a missing/non-numeric value (deliverable malformed)", async () => {
    const r = await verifyAcceptance({ G: {} }, ramanRange);
    expect(r.accepted).toBe(false);
    expect(r.violations.join(" ")).toContain("missing or non-numeric");
  });

  // The exact filter gap: the sanitizer let XSS vectors through. The command constraint RUNS the real check.
  it("REJECTS a filter output that leaks XSS (executed command check fails)", async () => {
    let ran = false;
    const xssGate: AcceptanceConstraint[] = [
      { kind: "command", label: "no XSS alert fires in headless Chrome", run: async () => { ran = true; return { ok: false, detail: "2 vectors fired alert()" }; } }
    ];
    const r = await verifyAcceptance({}, xssGate);
    expect(ran).toBe(true); // the gate actually EXECUTED the check
    expect(r.accepted).toBe(false);
    expect(r.violations.join(" ")).toContain("2 vectors fired");
  });

  it("ACCEPTS when the executed XSS check passes", async () => {
    const xssGate: AcceptanceConstraint[] = [
      { kind: "command", label: "no XSS alert", run: async () => ({ ok: true }) }
    ];
    const r = await verifyAcceptance({}, xssGate);
    expect(r.accepted).toBe(true);
  });

  it("a throwing check fails closed (does not accept on error)", async () => {
    const gate: AcceptanceConstraint[] = [
      { kind: "command", label: "browser probe", run: async () => { throw new Error("chrome crashed"); } }
    ];
    const r = await verifyAcceptance({}, gate);
    expect(r.accepted).toBe(false);
    expect(r.violations.join(" ")).toContain("chrome crashed");
  });

  it("aggregates multiple constraints — all must pass", async () => {
    const mixed: AcceptanceConstraint[] = [
      { kind: "range", path: "x", min: 0, max: 10, label: "x" },
      { kind: "command", label: "c", run: async () => ({ ok: true }) }
    ];
    expect((await verifyAcceptance({ x: 5 }, mixed)).accepted).toBe(true);
    expect((await verifyAcceptance({ x: 50 }, mixed)).accepted).toBe(false);
  });
});
