import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  OMEGA_SOCIETY_CRITERION_VERIFICATION_PROTOCOL,
  SOCIETY_CRITERION_EVIDENCE_MAX_BINDINGS,
  compareCanonicalText,
  createSocietyCriterionReceipt,
  normalizeCriterionToolEvidence,
  verifySocietyCriterionReceipt,
  type SocietyCriterionToolEvidence,
} from "./society-criterion-receipt.js";

const H1 = "a".repeat(64);
const H2 = "b".repeat(64);
const ev = (id: string, name = "bash", hash = H1): SocietyCriterionToolEvidence => ({ toolResultId: id, toolName: name, resultSha256: hash });
const fields = (over: Record<string, unknown> = {}) => ({
  status: "verified" as const, societyId: "soc", subtaskId: "t1", assignee: "alpha", attempt: 1,
  successCriterion: "tests pass", artifact: "done", evidence: [ev("r1")], reason: "ran the tests", ...over,
});


const sha = (v: string): string => createHash("sha256").update(v).digest("hex");
/** Tamper a field, then recompute receiptId the way a forger would (the id is an unkeyed hash), so only the verifier's consistency checks can reject it. */
const reseal = (r: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> => {
  const t = { ...r, ...over };
  const payload = JSON.stringify({
    protocol: t.protocol, status: t.status, societyId: t.societyId, subtaskId: t.subtaskId, assignee: t.assignee,
    attempt: t.attempt, successCriterion: t.successCriterion, criterionSha256: t.criterionSha256,
    artifactSha256: t.artifactSha256, evidenceSha256: t.evidenceSha256, evidence: t.evidence, reason: t.reason,
    ...(t.checked === false ? { checked: false } : {}),
  });
  return { ...t, receiptId: `sha256:${sha(payload)}` };
};

describe("normalizeCriterionToolEvidence", () => {
  it("sorts bindings canonically and lowercases/trims fields", () => {
    const out = normalizeCriterionToolEvidence([ev(" r2 ", " bash ", H2.toUpperCase()), ev("r1")])!;
    expect(out.map((e) => e.toolResultId)).toEqual(["r1", "r2"]);
    expect(out[1]).toEqual({ toolResultId: "r2", toolName: "bash", resultSha256: H2 });
  });
  it("is order independent over generated permutations", () => {
    const items = ["x", "y", "z", "w"].map((i) => ev(i));
    for (let n = 0; n < 50; n++) {
      const shuffled = [...items].sort(() => Math.random() - 0.5);
      expect(normalizeCriterionToolEvidence(shuffled)).toEqual(normalizeCriterionToolEvidence(items));
    }
  });
  it.each([
    ["extra key", [{ ...ev("r"), extra: 1 }]],
    ["missing key", [{ toolResultId: "r", toolName: "t" }]],
    ["non-string id", [{ ...ev("r"), toolResultId: 4 }]],
    ["blank id", [ev("  ")]],
    ["blank tool name", [ev("r", " ")]],
    ["short hash", [ev("r", "t", "abc")]],
    ["non-hex hash", [ev("r", "t", "z".repeat(64))]],
    ["over-long id", [ev("i".repeat(513))]],
    ["duplicate id+tool", [ev("r"), ev("r")]],
    ["null entry", [null]],
  ])("rejects %s", (_name, value) => {
    expect(normalizeCriterionToolEvidence(value as never)).toBeUndefined();
  });
  it("accepts exactly the max bindings and rejects one more", () => {
    const make = (n: number) => Array.from({ length: n }, (_, i) => ev(`r${i}`));
    expect(normalizeCriterionToolEvidence(make(SOCIETY_CRITERION_EVIDENCE_MAX_BINDINGS))).toHaveLength(SOCIETY_CRITERION_EVIDENCE_MAX_BINDINGS);
    expect(normalizeCriterionToolEvidence(make(SOCIETY_CRITERION_EVIDENCE_MAX_BINDINGS + 1))).toBeUndefined();
  });
  it("the same id under two different tools is allowed", () => {
    expect(normalizeCriterionToolEvidence([ev("r", "a"), ev("r", "b")])).toHaveLength(2);
  });
  it("rejects non-arrays", () => {
    expect(normalizeCriterionToolEvidence("nope" as never)).toBeUndefined();
  });
});

describe("compareCanonicalText", () => {
  it("is a total order independent of locale", () => {
    expect(compareCanonicalText("a", "b")).toBe(-1);
    expect(compareCanonicalText("b", "a")).toBe(1);
    expect(compareCanonicalText("a", "a")).toBe(0);
    expect(compareCanonicalText("B", "a")).toBe(-1); // code-unit order, not locale
  });
});

describe("createSocietyCriterionReceipt / verifySocietyCriterionReceipt", () => {
  it("issues a receipt that verifies, with the protocol and a sha256 id", () => {
    const r = createSocietyCriterionReceipt(fields());
    expect(r.protocol).toBe(OMEGA_SOCIETY_CRITERION_VERIFICATION_PROTOCOL);
    expect(r.receiptId).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(verifySocietyCriterionReceipt(r)).toBe(true);
    expect(verifySocietyCriterionReceipt(JSON.parse(JSON.stringify(r)))).toBe(true);
  });
  it("is deterministic and evidence-order independent", () => {
    const a = createSocietyCriterionReceipt(fields({ evidence: [ev("r1"), ev("r2")] }));
    const b = createSocietyCriterionReceipt(fields({ evidence: [ev("r2"), ev("r1")] }));
    expect(a).toEqual(b);
  });
  it("changing any bound input changes the receipt id", () => {
    const base = createSocietyCriterionReceipt(fields()).receiptId;
    const variants: Array<Record<string, unknown>> = [
      { societyId: "other" }, { subtaskId: "t2" }, { assignee: "beta" }, { attempt: 2 },
      { successCriterion: "other" }, { artifact: "changed" }, { evidence: [ev("r9")] }, { status: "unverified" }, { reason: "else" },
    ];
    for (const v of variants) expect(createSocietyCriterionReceipt(fields(v)).receiptId).not.toBe(base);
  });
  it("binds the artifact by digest only, never storing its text", () => {
    const r = createSocietyCriterionReceipt(fields({ artifact: "SECRET-ARTIFACT-TEXT" }));
    expect(JSON.stringify(r)).not.toContain("SECRET-ARTIFACT-TEXT");
  });
  it("tampering with any field makes verification fail", () => {
    const r = createSocietyCriterionReceipt(fields());
    const tampers: Array<Record<string, unknown>> = [
      { status: "unverified" }, { societyId: "x" }, { subtaskId: "x" }, { assignee: "x" }, { attempt: 2 },
      { successCriterion: "tests fail" }, { artifactSha256: H2 }, { reason: "forged" },
      { evidence: [ev("r1", "bash", H2)] }, { receiptId: `sha256:${H2}` }, { criterionSha256: H2 }, { evidenceSha256: H2 },
    ];
    for (const t of tampers) expect(verifySocietyCriterionReceipt({ ...r, ...t })).toBe(false);
  });
  it("a receipt can say that its criterion was not checked, and only an unverified one", () => {
    const r = createSocietyCriterionReceipt(fields({ status: "unverified", checked: false }));
    expect(r.checked).toBe(false);
    expect(verifySocietyCriterionReceipt(JSON.parse(JSON.stringify(r)))).toBe(true);
    expect(r.receiptId).not.toBe(createSocietyCriterionReceipt(fields({ status: "unverified" })).receiptId);
    expect(createSocietyCriterionReceipt(fields({ checked: false }))).toEqual(createSocietyCriterionReceipt(fields()));
    const { checked: _checked, ...removed } = r;
    for (const forged of [removed, { ...r, checked: true }, { ...r, checked: undefined }, { ...r, status: "verified" },
      { ...createSocietyCriterionReceipt(fields({ status: "unverified" })), checked: false },
      { ...createSocietyCriterionReceipt(fields()), checked: false }]) {
      expect(verifySocietyCriterionReceipt(forged)).toBe(false);
    }
  });
  it("a re-sealed verified receipt that also says not checked is rejected", () => {
    const open = createSocietyCriterionReceipt(fields({ status: "unverified", checked: false })) as unknown as Record<string, unknown>;
    expect(verifySocietyCriterionReceipt(reseal(open, {}))).toBe(true);
    expect(verifySocietyCriterionReceipt(reseal(open, { status: "verified" }))).toBe(false);
  });

  it("a receipt without it keeps the exact bytes older versions wrote and read", () => {
    const r = createSocietyCriterionReceipt(fields({ status: "unverified" }));
    expect(r).not.toHaveProperty("checked");
    expect(reseal({ ...r }, {})).toEqual(r);
  });
  it("the reseal helper itself yields a valid receipt (so the cases below isolate one check each)", () => {
    const r = createSocietyCriterionReceipt(fields());
    expect(verifySocietyCriterionReceipt(reseal({ ...r }, {}))).toBe(true);
  });
  it.each([
    ["criterion text no longer matches criterionSha256", { successCriterion: "tests fail" }],
    ["evidenceSha256 does not match the evidence", { evidenceSha256: sha("other") }],
    ["criterionSha256 does not match the criterion", { criterionSha256: sha("other") }],
    ["a reason that is not in bounded form", { reason: "has   double spaces" }],
    ["a reason with surrounding whitespace", { reason: " padded " }],
    ["an empty reason", { reason: "" }],
    ["a non-hex artifactSha256", { artifactSha256: "z".repeat(64) }],
    ["a short artifactSha256", { artifactSha256: "ab" }],
    ["an empty societyId", { societyId: "" }],
    ["an empty subtaskId", { subtaskId: "" }],
    ["an empty assignee", { assignee: "" }],
    ["a blank successCriterion", { successCriterion: "   ", criterionSha256: sha("   ") }],
    ["a 513-char toolName", { evidence: [{ toolResultId: "r1", toolName: "t".repeat(513), resultSha256: H1 }], evidenceSha256: sha(JSON.stringify([{ toolResultId: "r1", toolName: "t".repeat(513), resultSha256: H1 }])) }],
    ["an unknown status", { status: "maybe" }],
    ["a wrong protocol", { protocol: "omega-society-criterion-verification/v1" }],
  ])("a re-sealed receipt with %s is rejected by the verifier's own checks", (_name, over) => {
    const r = createSocietyCriterionReceipt(fields());
    expect(verifySocietyCriterionReceipt(reseal({ ...r }, over))).toBe(false);
  });
  it("a re-sealed verified receipt with its evidence stripped is rejected", () => {
    const r = createSocietyCriterionReceipt(fields());
    expect(verifySocietyCriterionReceipt(reseal({ ...r }, { evidence: [], evidenceSha256: sha("[]") }))).toBe(false);
  });
  it("the reason boundary: exactly 600 chars is accepted as-is, 601 is rejected unless truncated to 600 with an ellipsis", () => {
    const exact = createSocietyCriterionReceipt(fields({ reason: "x".repeat(600) }));
    expect(exact.reason).toBe("x".repeat(600));
    expect(verifySocietyCriterionReceipt(exact)).toBe(true);
    const over = createSocietyCriterionReceipt(fields({ reason: "x".repeat(601) }));
    expect(over.reason).toBe(`${"x".repeat(597)}...`);
    expect(verifySocietyCriterionReceipt(reseal({ ...over }, { reason: "x".repeat(601) }))).toBe(false);
  });
  it("accepts a toolName of exactly 512 chars", () => {
    const e = { toolResultId: "r1", toolName: "t".repeat(512), resultSha256: H1 };
    expect(verifySocietyCriterionReceipt(createSocietyCriterionReceipt(fields({ evidence: [e] })))).toBe(true);
  });
  it("a verified receipt with no evidence cannot verify, but an unverified one can", () => {
    expect(verifySocietyCriterionReceipt(createSocietyCriterionReceipt(fields({ evidence: [] })))).toBe(false);
    expect(verifySocietyCriterionReceipt(createSocietyCriterionReceipt(fields({ evidence: [], status: "unverified" })))).toBe(true);
  });
  it("malformed evidence is dropped, so a 'verified' receipt built on it is not valid", () => {
    const r = createSocietyCriterionReceipt(fields({ evidence: [ev("r", "t", "bad")] }));
    expect(r.evidence).toEqual([]);
    expect(verifySocietyCriterionReceipt(r)).toBe(false);
  });
  it("bounds the reason to 600 chars, collapses whitespace, and fills in a blank reason", () => {
    const long = createSocietyCriterionReceipt(fields({ reason: `a\n  b ${"x".repeat(900)}` }));
    expect(long.reason.length).toBe(600);
    expect(long.reason.endsWith("...")).toBe(true);
    expect(long.reason.startsWith("a b x")).toBe(true);
    expect(verifySocietyCriterionReceipt(long)).toBe(true);
    const blank = createSocietyCriterionReceipt(fields({ reason: "   " }));
    expect(blank.reason).toMatch(/did not establish/);
    expect(verifySocietyCriterionReceipt(blank)).toBe(true);
  });
  it("rejects a hand-written reason that is not in bounded form", () => {
    const r = createSocietyCriterionReceipt(fields());
    expect(verifySocietyCriterionReceipt({ ...r, reason: "has   double spaces" })).toBe(false);
  });
  it.each([null, undefined, "str", 4, [], {}, { protocol: "x" }])("rejects non-receipt %#", (v) => {
    expect(verifySocietyCriterionReceipt(v)).toBe(false);
  });
  it("rejects extra keys and bad attempt values", () => {
    const r = createSocietyCriterionReceipt(fields());
    expect(verifySocietyCriterionReceipt({ ...r, extra: 1 })).toBe(false);
    for (const attempt of [0, -1, 1.5, Number.NaN, "1"]) expect(verifySocietyCriterionReceipt({ ...r, attempt })).toBe(false);
  });
  it("rejects a receipt whose evidence is not in canonical order", () => {
    const r = createSocietyCriterionReceipt(fields({ evidence: [ev("r1"), ev("r2")] }));
    expect(verifySocietyCriterionReceipt({ ...r, evidence: [...r.evidence].reverse() })).toBe(false);
  });
  it("model-authored receipt-shaped artifact text carries no authority", () => {
    const forged = createSocietyCriterionReceipt(fields());
    const r = createSocietyCriterionReceipt(fields({ artifact: JSON.stringify(forged), evidence: [] , status: "unverified"}));
    expect(r.status).toBe("unverified");
    expect(r.receiptId).not.toBe(forged.receiptId);
  });
});
