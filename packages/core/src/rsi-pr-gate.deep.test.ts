// The graded self-improve gate, adversarially: non-finite fitness, a missing diff hash, a failing
// proposer or grader, and a long receipt chain that is cut, spliced or replayed.
import { describe, expect, it } from "vitest";
import {
  OMEGA_SELF_IMPROVE_RECEIPT_GENESIS_HASH,
  gradeAcceptsChange,
  runGradedSelfImprove,
  sealSelfImproveReceipt,
  verifySelfImproveReceiptChain,
  type IndependentGrade,
  type SelfImproveChangeProposal
} from "./rsi-pr-gate.js";

const P: SelfImproveChangeProposal = { summary: "s", head: "h", title: "t", diffHash: "d1" };
const G: IndependentGrade = { pass: true, baselineFitness: 0.5, candidateFitness: 0.6, evidence: "e" };
const base = { owner: "o", repo: "r", goal: "g", repoRoot: "/x", base: "main", now: () => 0 };
const run = (grade: IndependentGrade, proposal: SelfImproveChangeProposal | undefined = P, extra = {}) =>
  runGradedSelfImprove({ ...base, proposer: { propose: async () => proposal }, grader: { grade: async () => grade }, ...extra });

describe("the gate law with non-finite or malformed grades", () => {
  it("never accepts a grade with a non-finite fitness on either side, whatever pass says", () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(gradeAcceptsChange({ ...G, candidateFitness: bad }), `candidate ${bad}`).toBe(false);
      expect(gradeAcceptsChange({ ...G, baselineFitness: bad }), `baseline ${bad}`).toBe(false);
    }
  });

  it("a regression of exactly the epsilon is tolerated, one larger is refused", () => {
    expect(gradeAcceptsChange({ ...G, baselineFitness: 0.5, candidateFitness: 0.5 - 1e-10 })).toBe(true);
    expect(gradeAcceptsChange({ ...G, baselineFitness: 0.5, candidateFitness: 0.5 - 1e-6 })).toBe(false);
  });

  it("pass must be the boolean true, not a truthy value", () => {
    expect(gradeAcceptsChange({ ...G, pass: "yes" as never })).toBe(false);
    expect(gradeAcceptsChange({ ...G, pass: 1 as never })).toBe(false);
  });
});

describe("runGradedSelfImprove failure paths", () => {
  it("a proposal with no diff hash is refused before grading: nothing unidentifiable is sealed", async () => {
    let graded = false;
    await expect(runGradedSelfImprove({ ...base, proposer: { propose: async () => ({ ...P, diffHash: "" }) }, grader: { grade: async () => { graded = true; return G; } } })).rejects.toThrow(/diffHash/);
    expect(graded).toBe(false);
  });

  it("a grader that throws propagates and seals no receipt (no PR on an unjudged change)", async () => {
    await expect(runGradedSelfImprove({ ...base, proposer: { propose: async () => P }, grader: { grade: async () => { throw new Error("grader down"); } } })).rejects.toThrow("grader down");
  });

  it("a proposer that throws propagates and the grader is never consulted", async () => {
    let graded = false;
    await expect(runGradedSelfImprove({ ...base, proposer: { propose: async () => { throw new Error("no repo"); } }, grader: { grade: async () => { graded = true; return G; } } })).rejects.toThrow("no repo");
    expect(graded).toBe(false);
  });

  it("the grader sees the proposal and the exact context the proposer saw", async () => {
    let seen: unknown;
    await runGradedSelfImprove({ ...base, proposer: { propose: async () => P }, grader: { grade: async (c) => { seen = c; return G; } } });
    expect(seen).toEqual({ goal: "g", repoRoot: "/x", base: "main", proposal: P });
  });

  it("a refused grade seals verdict fail and carries the grader's evidence; an accepted one seals pass", async () => {
    const no = await run({ ...G, pass: false, evidence: "tests red" });
    const yes = await run(G);
    expect(no).toMatchObject({ kind: "graded", accepted: false, receipt: { verdict: "fail", grade: { evidence: "tests red" } } });
    expect(yes).toMatchObject({ kind: "graded", accepted: true, receipt: { verdict: "pass" } });
  });

  it("chaining: a second cycle seals over the first receipt's hash, and the pair verifies", async () => {
    const a = await run(G);
    const b = await run(G, { ...P, diffHash: "d2" }, { prevReceiptHash: (a as { receipt: { receiptHash: string } }).receipt.receiptHash });
    const chain = [(a as never as { receipt: never }).receipt, (b as never as { receipt: never }).receipt];
    expect(verifySelfImproveReceiptChain(chain)).toMatchObject({ ok: true, checked: 2 });
  });
});

describe("receipt chain under attack", () => {
  const seal = (n: number, prev?: string) => sealSelfImproveReceipt({ owner: "o", repo: "r", goal: "g", proposalHash: `h${n}`, verdict: "pass", grade: { pass: true, baselineFitness: 0, candidateFitness: 1, evidence: "e" }, gradedAt: "t" }, prev);
  const chainOf = (n: number) => {
    const out = [];
    let prev = OMEGA_SELF_IMPROVE_RECEIPT_GENESIS_HASH;
    for (let i = 0; i < n; i += 1) { const r = seal(i, prev); out.push(r); prev = r.receiptHash; }
    return out;
  };

  it("an empty chain verifies; a chain starting from the wrong genesis does not", () => {
    expect(verifySelfImproveReceiptChain([])).toEqual({ ok: true, checked: 0 });
    expect(verifySelfImproveReceiptChain(chainOf(2), "other-genesis")).toMatchObject({ ok: false, brokenAtIndex: 0, reason: "prev_hash_mismatch" });
  });

  it("editing ANY field of ANY receipt in a 20-receipt chain is caught at exactly that index", () => {
    const base20 = chainOf(20);
    const fields = ["owner", "repo", "goal", "proposalHash", "verdict", "gradedAt"] as const;
    for (let i = 0; i < 20; i += 5) {
      for (const f of fields) {
        const copy = base20.map((r) => ({ ...r }));
        (copy[i] as Record<string, unknown>)[f] = "tampered";
        expect(verifySelfImproveReceiptChain(copy), `${f}@${i}`).toMatchObject({ ok: false, brokenAtIndex: i, reason: "content_hash_mismatch" });
      }
      const copy = base20.map((r) => ({ ...r, grade: { ...r.grade } }));
      copy[i]!.grade.candidateFitness = 0.123;
      expect(verifySelfImproveReceiptChain(copy)).toMatchObject({ ok: false, brokenAtIndex: i });
    }
  });

  it("dropping a middle receipt, duplicating one, or swapping two is caught", () => {
    const c = chainOf(6);
    expect(verifySelfImproveReceiptChain([...c.slice(0, 2), ...c.slice(3)])).toMatchObject({ ok: false, brokenAtIndex: 2 });
    expect(verifySelfImproveReceiptChain([...c.slice(0, 3), c[2]!, ...c.slice(3)])).toMatchObject({ ok: false });
    expect(verifySelfImproveReceiptChain([c[0]!, c[2]!, c[1]!, ...c.slice(3)])).toMatchObject({ ok: false, brokenAtIndex: 1 });
  });

  it("a receipt that survives a JSON round trip still verifies (the ledger can be stored)", () => {
    const c = JSON.parse(JSON.stringify(chainOf(5)));
    expect(verifySelfImproveReceiptChain(c)).toMatchObject({ ok: true, checked: 5 });
  });

  it("key order of a stored receipt does not matter, but a changed prevReceiptHash with a recomputed hash is still a link break", () => {
    const c = chainOf(3);
    const reordered = c.map((r) => Object.fromEntries(Object.entries(r).reverse())) as typeof c;
    expect(verifySelfImproveReceiptChain(reordered).ok).toBe(true);
    const spliced = [c[0]!, seal(9, OMEGA_SELF_IMPROVE_RECEIPT_GENESIS_HASH), c[2]!];
    expect(verifySelfImproveReceiptChain(spliced)).toMatchObject({ ok: false, brokenAtIndex: 1, reason: "prev_hash_mismatch" });
  });
});
