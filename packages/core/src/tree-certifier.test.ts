import { describe, it, expect, vi } from "vitest";
import { createTreeCertifier, type TreeCertifierNode } from "./tree-certifier.js";

const root: TreeCertifierNode = { depth: 0, goal: "the whole task" };
const sub: TreeCertifierNode = { depth: 1, goal: "implement function X" };

const neverStructured = vi.fn(async () => {
  throw new Error("structuredVerify should not be called when the authored test is decisive");
});

describe("createTreeCertifier — cascade", () => {
  it("a PASS from the authored test short-circuits (anchor; structured not consulted)", async () => {
    const structuredVerify = vi.fn(async () => ({ passed: true }));
    const certify = createTreeCertifier({
      executedCertify: async () => ({ verdict: "pass", evidence: "ran the real behaviour, matched reference" }),
      structuredVerify,
    });
    const cert = await certify(sub);
    expect(cert.verdict).toBe("pass");
    expect(cert.certificateKind).toBe("anchor");
    expect(structuredVerify).not.toHaveBeenCalled();
  });

  it("a FAIL from the authored test short-circuits (anchor; structured not consulted)", async () => {
    const certify = createTreeCertifier({
      executedCertify: async () => ({ verdict: "fail", evidence: "produced 7, reference is 42" }),
      structuredVerify: neverStructured,
    });
    const cert = await certify(sub);
    expect(cert.verdict).toBe("fail");
    expect(cert.certificateKind).toBe("anchor");
    expect(cert.evidence).toContain("42");
  });

  it("falls back to structured checks when the authored test is insufficient", async () => {
    const structuredVerify = vi.fn(async () => ({ passed: true }));
    const certify = createTreeCertifier({
      executedCertify: async () => ({ verdict: "insufficient", evidence: "could not author a decisive test" }),
      structuredVerify,
    });
    const cert = await certify(sub);
    expect(cert.verdict).toBe("pass");
    expect(structuredVerify).toHaveBeenCalledOnce();
  });
});

describe("within-certify iteration (the GAVE-UP fix)", () => {
  it("re-runs the primary on insufficient until it becomes decisive, before falling back", async () => {
    let n = 0;
    const executedCertify = vi.fn(async () => {
      n += 1;
      return n < 3 ? { verdict: "insufficient" as const } : { verdict: "pass" as const, evidence: "decisive on attempt 3" };
    });
    const certify = createTreeCertifier({ executedCertify, structuredVerify: neverStructured, withinCertifyRetries: 3 });
    const cert = await certify(sub);
    expect(cert.verdict).toBe("pass");
    expect(executedCertify).toHaveBeenCalledTimes(3);
  });

  it("does NOT re-run on a decisive pass/fail", async () => {
    const executedCertify = vi.fn(async () => ({ verdict: "fail" as const, evidence: "x" }));
    const certify = createTreeCertifier({ executedCertify, structuredVerify: neverStructured, withinCertifyRetries: 5 });
    await certify(sub);
    expect(executedCertify).toHaveBeenCalledOnce();
  });

  it("stops re-authoring and falls back after exhausting retries", async () => {
    const executedCertify = vi.fn(async () => ({ verdict: "insufficient" as const }));
    const structuredVerify = vi.fn(async () => ({ passed: false, reason: "deliverable wrong", observed: "got nil" }));
    const certify = createTreeCertifier({ executedCertify, structuredVerify, withinCertifyRetries: 2 });
    const cert = await certify(sub);
    expect(executedCertify).toHaveBeenCalledTimes(3); // 1 + 2 retries
    expect(cert.verdict).toBe("fail");
    expect(cert.evidence).toContain("deliverable wrong");
  });

  it("treats a throwing primary as insufficient (fail-soft) then falls back", async () => {
    const executedCertify = vi.fn(async () => {
      throw new Error("sandbox blew up");
    });
    const structuredVerify = vi.fn(async () => ({ passed: true }));
    const certify = createTreeCertifier({ executedCertify, structuredVerify });
    const cert = await certify(sub);
    expect(cert.verdict).toBe("pass");
    expect(structuredVerify).toHaveBeenCalledOnce();
  });

  it("reports authored-check diagnostics for insufficient reality attempts", async () => {
    const events: Array<{ stage: string } & Record<string, unknown>> = [];
    const authoredCheck = "#!/usr/bin/env python3\nprint('REALITY_VERDICT: INSUFFICIENT: demo')\n".repeat(100);
    const certify = createTreeCertifier({
      executedCertify: async () => ({
        verdict: "insufficient",
        evidence: "no REALITY_VERDICT emitted by the executed check",
        authoredCheck,
      }),
      structuredVerify: async () => ({ passed: false, inconclusive: true, reason: "no runnable check" }),
      onProgress: (stage, meta) => events.push({ stage, ...meta }),
    });
    await certify(root);
    const ev = events.find((e) => e.stage === "tree_certify");
    expect(ev?.evidencePreview).toContain("no REALITY_VERDICT");
    expect(ev?.authoredCheckPreview).toContain("#!/usr/bin/env python3");
    expect(ev?.authoredCheckLength).toBe(authoredCheck.length);
    expect(String(ev?.authoredCheckPreview).length).toBeLessThanOrEqual(4000);
  });
});

describe("root vs sub-step shaping", () => {
  it("an inconclusive structured result is INSUFFICIENT at the root (keep working)", async () => {
    const certify = createTreeCertifier({
      executedCertify: async () => ({ verdict: "insufficient" }),
      structuredVerify: async () => ({ passed: false, inconclusive: true, reason: "no runnable check" }),
    });
    const cert = await certify(root);
    expect(cert.verdict).toBe("insufficient");
    expect(cert.certificateKind).toBe("none");
  });

  it("an inconclusive structured result PASSES THROUGH at a sub-step (none)", async () => {
    const certify = createTreeCertifier({
      executedCertify: async () => ({ verdict: "insufficient" }),
      structuredVerify: async () => ({ passed: false, inconclusive: true }),
    });
    const cert = await certify(sub);
    expect(cert.verdict).toBe("pass");
    expect(cert.certificateKind).toBe("none");
  });
});

describe("budget guard", () => {
  it("returns insufficient without calling either certifier when over budget", async () => {
    const executedCertify = vi.fn(async () => ({ verdict: "pass" as const }));
    const structuredVerify = vi.fn(async () => ({ passed: true }));
    let t = 1000;
    const certify = createTreeCertifier({ executedCertify, structuredVerify, deadlineMs: 500, now: () => t });
    const cert = await certify(sub);
    expect(cert.verdict).toBe("insufficient");
    expect(cert.evidence).toContain("budget");
    expect(executedCertify).not.toHaveBeenCalled();
    expect(structuredVerify).not.toHaveBeenCalled();
  });
});
