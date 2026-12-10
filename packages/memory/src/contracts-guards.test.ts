/**
 * The evidence contracts that gate promotion: a receipt must satisfy its contract (oracle kind, trust
 * tier, evidence refs), the validators must name what is wrong, and a promotion decision can only say
 * "promote" on receipts that passed.
 */
import { describe, expect, it } from "vitest";
import {
  PROMOTION_BLAST_RADIUS_SCOPES,
  createGroundTruthContract,
  createGroundTruthReceipt,
  createPromotionDecision,
  isGroundTruthReceipt,
  isPromotionBlastRadiusScope,
  isPromotionRiskTier,
  parseGroundTruthReceipt,
  promotionDecisionAllowsPromotion,
  summarizeGroundTruthReceipt,
  validateGroundTruthReceipt
} from "./contracts.js";
import { createOmegaEvidenceProofReceipt } from "./proof-receipts.js";

const check = (status: "passed" | "failed" | "warning" | "skipped" | "oracle_insufficient" = "passed", evidenceRefs: string[] = ["log"]) =>
  ({ id: `c-${status}`, status, assertions: ["it holds"], evidenceRefs });
const verifier = { id: "v", kind: "execution", trustTier: "strong", independent: true } as const;
const subject = { kind: "memory", id: "m1" };
const receipt = (status: Parameters<typeof check>[0] = "passed", extra: Record<string, unknown> = {}) =>
  createGroundTruthReceipt({ subject, verifier, checks: [check(status)], ...extra });

describe("ground-truth contract enforcement", () => {
  const contract = createGroundTruthContract({ subjectKind: "memory", requiredTrustTier: "strong", allowedOracleKinds: ["execution"], requiredEvidenceRefs: ["log"] });

  it("a contract needs at least one oracle kind, and a negative freshness or quorum count is refused", () => {
    expect(() => createGroundTruthContract({ subjectKind: "memory", requiredTrustTier: "weak", allowedOracleKinds: [] })).toThrow(/at least one allowed oracle/);
    expect(() => createGroundTruthContract({ subjectKind: "memory", requiredTrustTier: "weak", allowedOracleKinds: ["execution"], freshnessMs: -1 })).toThrow(/non-negative/);
    expect(() => createGroundTruthContract({ subjectKind: " ", requiredTrustTier: "weak", allowedOracleKinds: ["execution"] })).toThrow(/subjectKind is required/);
    expect(() => createGroundTruthContract({ subjectKind: "m", requiredTrustTier: "weak", allowedOracleKinds: ["execution"], quorum: { minDecisiveOracles: -1 } })).toThrow(/quorum.minDecisiveOracles/);
    const q = createGroundTruthContract({ subjectKind: "m", requiredTrustTier: "weak", allowedOracleKinds: ["execution"], quorum: { minDecisiveOracles: 2.7, requireRefutation: true, rejectWarnings: false } });
    expect(q.quorum).toEqual({ minDecisiveOracles: 2, requireRefutation: true });
    expect(q.insufficientDisposition).toBe("fail_closed");
  });

  it("a receipt is refused when the verifier kind, trust tier or evidence refs do not satisfy the contract", () => {
    expect(receipt("passed", { contract }).status).toBe("passed");
    expect(() => receipt("passed", { contract, verifier: { ...verifier, kind: "model_judge" } })).toThrow(/not allowed by contract/);
    expect(() => receipt("passed", { contract, verifier: { ...verifier, trustTier: "weak" } })).toThrow(/does not satisfy required tier/);
    expect(() => createGroundTruthReceipt({ subject, verifier, contract, checks: [check("passed", ["other"])] })).toThrow(/missing required evidence refs: log/);
    expect(() => createGroundTruthReceipt({ subject, verifier, checks: [] })).toThrow(/at least one check/);
    expect(() => createGroundTruthReceipt({ subject, verifier, checks: [{ id: "c", status: "passed", assertions: ["  "] }] })).toThrow(/assertions/);
  });

  it("the receipt status is the worst check: failed > insufficient/skipped > warning > passed", () => {
    const status = (...s: Array<Parameters<typeof check>[0]>) =>
      createGroundTruthReceipt({ subject, verifier, checks: s.map((x, i) => ({ ...check(x), id: `c${i}` })) }).status;
    expect(status("passed", "failed", "warning")).toBe("failed");
    expect(status("passed", "skipped")).toBe("oracle_insufficient");
    expect(status("passed", "oracle_insufficient")).toBe("oracle_insufficient");
    expect(status("passed", "warning")).toBe("warning");
    expect(status("passed", "passed")).toBe("passed");
  });

  it("command evidence is kept verbatim, and an empty or non-string command is refused", () => {
    const withCommand = createGroundTruthReceipt({ subject, verifier, checks: [{ ...check(), command: { command: ["cp", "a", "a"], cwd: " /w ", exitCode: 0, durationMs: 12 } }] });
    expect(withCommand.checks[0]!.command).toMatchObject({ command: ["cp", "a", "a"], cwd: "/w", exitCode: 0, durationMs: 12 });
    expect(() => createGroundTruthReceipt({ subject, verifier, checks: [{ ...check(), command: { command: [] } }] })).toThrow(/requires command/);
    expect(() => createGroundTruthReceipt({ subject, verifier, checks: [{ ...check(), command: { command: [" "] } }] })).toThrow(/requires command/);
    expect(() => createGroundTruthReceipt({ subject, verifier, checks: [{ ...check(), command: { command: ["ok"], durationMs: -5 } }] })).toThrow(/durationMs/);
  });

  it("evidenceRefs are trimmed, de-duplicated, and empty entries dropped", () => {
    const r = createGroundTruthReceipt({ subject, verifier, checks: [check()], evidenceRefs: { " logs ": ["a", "a", "b"], empty: [], "  ": ["x"] } });
    expect(r.evidenceRefs).toEqual({ logs: ["a", "b"] });
  });
});

describe("receipt validation", () => {
  it("accepts what the constructor builds and names every defect of a hand-built receipt", () => {
    const good = receipt();
    expect(validateGroundTruthReceipt(good)).toEqual({ ok: true, issues: [] });
    expect(isGroundTruthReceipt(JSON.parse(JSON.stringify(good)))).toBe(true);
    expect(parseGroundTruthReceipt(good)).toBe(good);

    const bad = { protocol: "nope", status: "great", id: "", generatedAt: 5, subject: [], verifier: { id: "v", kind: "psychic", trustTier: "huge", independent: "yes" }, checks: [{ id: "c", status: "?", assertions: [""] }] };
    const issues = validateGroundTruthReceipt(bad).issues.map((i) => i.path);
    expect(issues).toEqual(expect.arrayContaining(["$.protocol", "$.status", "$.id", "$.generatedAt", "$.subject", "$.verifier.kind", "$.verifier.trustTier", "$.verifier.independent", "$.checks[0].status", "$.checks[0].assertions"]));
    expect(validateGroundTruthReceipt(null)).toMatchObject({ ok: false, issues: [{ path: "$" }] });
    expect(validateGroundTruthReceipt({ ...good, checks: [] }).issues.map((i) => i.path)).toContain("$.checks");
    expect(validateGroundTruthReceipt({ ...good, verifier: 3 }).issues.map((i) => i.path)).toContain("$.verifier");
    expect(validateGroundTruthReceipt({ ...good, checks: [7] }).issues.map((i) => i.path)).toContain("$.checks[0]");
    expect(() => parseGroundTruthReceipt(bad)).toThrow(/Invalid GroundTruthReceipt/);
    expect(isGroundTruthReceipt({})).toBe(false);
  });

  it("the one-line summary shows only the problems that exist", () => {
    expect(summarizeGroundTruthReceipt(receipt())).toBe("omega-ground-truth-receipt/v0 status=passed subject=memory:m1 verifier=v tier=strong checks=1");
    const mixed = createGroundTruthReceipt({ subject, verifier, checks: [check("failed"), { ...check("skipped"), id: "s" }, { ...check("warning"), id: "w" }] });
    expect(summarizeGroundTruthReceipt(mixed)).toMatch(/failed=1 insufficient=1 warnings=1$/);
  });
});

describe("promotion decisions", () => {
  const decide = (decision: string, receipts: ReturnType<typeof receipt>[], extra: Record<string, unknown> = {}) =>
    createPromotionDecision({ decision: decision as never, subject, reason: "because", groundTruthReceipts: receipts, ...extra });

  it("promote needs at least one receipt and every receipt passed or warning; no other kind ever allows promotion", () => {
    expect(promotionDecisionAllowsPromotion(decide("promote", [receipt("passed"), receipt("warning")]))).toBe(true);
    expect(() => decide("promote", [])).toThrow(/cannot promote/);
    expect(() => decide("promote", [receipt("passed"), receipt("failed")])).toThrow(/cannot promote/);
    expect(() => decide("promote", [receipt("skipped")])).toThrow(/cannot promote/);
    expect(promotionDecisionAllowsPromotion(decide("quarantine", [receipt("passed")]))).toBe(false);
    expect(() => decide("celebrate", [])).toThrow(/kind must be one of/);
    expect(() => createPromotionDecision({ decision: "promote", subject, reason: "  ", groundTruthReceipts: [receipt()] })).toThrow(/reason is required/);
  });

  it("subject risk tier, blast radius and monitoring obligations are validated", () => {
    expect(isPromotionRiskTier("strong")).toBe(true);
    expect(isPromotionRiskTier("extreme")).toBe(false);
    expect(PROMOTION_BLAST_RADIUS_SCOPES.every(isPromotionBlastRadiusScope)).toBe(true);
    expect(isPromotionBlastRadiusScope("galaxy")).toBe(false);
    const ok = decide("promote", [receipt()], { subject: { ...subject, riskTier: "medium", blastRadius: { scope: "org", description: " one org " } }, obligations: { rollbackRef: "rb", monitor: { windowMs: 1000, signal: "errors" } } });
    expect(ok.subject).toMatchObject({ riskTier: "medium", blastRadius: { scope: "org", description: "one org" } });
    expect(ok.obligations).toEqual({ rollbackRef: "rb", monitor: { windowMs: 1000, signal: "errors" } });
    const bad = (over: Record<string, unknown>) => () => decide("promote", [receipt()], over);
    expect(bad({ subject: { ...subject, riskTier: "extreme" } })).toThrow(/riskTier/);
    expect(bad({ subject: { ...subject, blastRadius: { scope: "galaxy" } } })).toThrow(/blastRadius.scope/);
    expect(bad({ subject: { ...subject, blastRadius: [] } })).toThrow(/blastRadius must be an object/);
    expect(bad({ obligations: { monitor: { windowMs: 0, signal: "s" } } })).toThrow(/windowMs/);
    expect(bad({ obligations: { monitor: { windowMs: 5, signal: " " } } })).toThrow(/signal/);
    expect(bad({ obligations: { monitor: 7 } })).toThrow(/monitor must be an object/);
    expect(bad({ obligations: 7 })).toThrow(/obligations must be an object/);
    expect(decide("promote", [receipt()], { obligations: {} }).obligations).toBeUndefined();
  });
});

describe("evidence proof receipts", () => {
  const input = { surface: "memory-test", subject: { kind: "k", id: "i" }, checks: [{ id: "c1", status: "passed", assertions: ["a", "a", " b "] }] } as const;

  it("derive the status from the checks, de-duplicate assertions and refs, and drop empties", () => {
    const r = createOmegaEvidenceProofReceipt({ ...input, evidenceRefs: { " refs ": ["x", "x", " y"], none: [] } });
    expect(r).toMatchObject({ protocol: "omega-evidence-proof/v0", status: "passed", surface: "memory-test" });
    expect(r.checks[0]!.assertions).toEqual(["a", "b"]);
    expect(r.evidenceRefs).toEqual({ refs: ["x", "y"] });
    const status = (...s: Array<"passed" | "failed" | "warning" | "skipped">) =>
      createOmegaEvidenceProofReceipt({ ...input, checks: s.map((x, i) => ({ id: `c${i}`, status: x, assertions: ["a"] })) }).status;
    expect(status("passed", "failed", "warning")).toBe("failed");
    expect(status("passed", "warning")).toBe("warning");
    expect(status("skipped", "skipped")).toBe("skipped");
    expect(status("passed", "skipped")).toBe("passed");
    expect(createOmegaEvidenceProofReceipt({ ...input, status: "warning" }).status).toBe("warning"); // an explicit status is honoured
  });

  it("refuse an empty check list, a blank surface/id, an assertion-less check and an unknown status", () => {
    expect(() => createOmegaEvidenceProofReceipt({ ...input, checks: [] })).toThrow(/at least one check/);
    expect(() => createOmegaEvidenceProofReceipt({ ...input, surface: " " })).toThrow(/requires surface/);
    expect(() => createOmegaEvidenceProofReceipt({ ...input, subject: { kind: "k", id: " " } })).toThrow(/subject.id/);
    expect(() => createOmegaEvidenceProofReceipt({ ...input, checks: [{ id: "c", status: "passed", assertions: [" "] }] })).toThrow(/assertions/);
    expect(() => createOmegaEvidenceProofReceipt({ ...input, checks: [{ id: "c", status: "great" as never, assertions: ["a"] }] })).toThrow(/passed, failed, warning, or skipped/);
  });
});
