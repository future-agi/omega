import { describe, expect, it } from "vitest";
import { BM25_B, BM25_K1, bm25Tokenize, createBm25Index } from "./harness-os-memory-lexical.js";

/**
 * The BM25 lexical leg.
 *
 * Two families of test:
 *  1. the RETRIEVAL properties flat token overlap does not have — rarity weighting, length
 *     normalisation, term-frequency saturation;
 *  2. the GOVERNANCE property no other BM25 in this field has — corpus statistics computed over the
 *     admitted set, so a tenant you cannot read cannot move your scores.
 */

function index(documents: Record<string, string>) {
  const bm25 = createBm25Index();
  for (const [id, text] of Object.entries(documents)) {
    bm25.add(id, text);
  }
  return bm25;
}

const ALL = (bm25: ReturnType<typeof index>) => new Set(bm25.ids());

describe("tokenisation", () => {
  it("uses the same law as the record store's keyword leg", () => {
    expect(bm25Tokenize("Net-45 terms, applied_automatically!")).toEqual([
      "net",
      "45",
      "terms",
      "applied_automatically"
    ]);
  });
});

describe("BM25 retrieval properties", () => {
  it("ranks a RARE decisive term above two common ones — the defect flat overlap has", () => {
    // "payment" and "terms" are everywhere; "net45" is in exactly one document. Flat overlap
    // (matchedTokens * weight) puts the two-common-token document first. BM25 must not.
    const bm25 = index({
      answer: "our payment terms with this vendor are net45",
      noise1: "payment terms are reviewed each quarter by the payment terms committee",
      noise2: "payment terms and payment schedules and payment approvals",
      noise3: "the payment terms document lists payment terms for payment runs"
    });
    const hits = bm25.score("net45 payment terms", ALL(bm25));
    expect(hits[0]?.id).toBe("answer");
    expect(hits[0]?.matchedTerms).toContain("net45");
  });

  it("normalises for document length: padding does not buy rank", () => {
    const filler = " lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor".repeat(20);
    const bm25 = index({
      tight: "the escalation threshold is ten thousand",
      padded: `the escalation threshold is ten thousand${filler}`
    });
    const hits = bm25.score("escalation threshold", ALL(bm25));
    expect(hits[0]?.id).toBe("tight");
  });

  it("saturates term frequency: ten repeats are not ten times the evidence", () => {
    const bm25 = index({ once: "escalation", tenTimes: "escalation ".repeat(10).trim() });
    const hits = bm25.score("escalation", ALL(bm25));
    const once = hits.find((hit) => hit.id === "once")?.score ?? 0;
    const many = hits.find((hit) => hit.id === "tenTimes")?.score ?? 0;
    expect(many).toBeGreaterThan(0);
    expect(many).toBeLessThan(once * (BM25_K1 + 1));
  });

  it("returns nothing for a query with no indexed term", () => {
    const bm25 = index({ a: "alpha beta" });
    expect(bm25.score("gamma", ALL(bm25))).toEqual([]);
  });

  it("is deterministic and stably ordered", () => {
    const bm25 = index({ a: "escalation policy", b: "escalation policy", c: "escalation" });
    const first = bm25.score("escalation policy", ALL(bm25));
    expect(bm25.score("escalation policy", ALL(bm25))).toEqual(first);
    expect(first.map((hit) => hit.id)).toEqual([...first].sort((x, y) => y.score - x.score || x.id.localeCompare(y.id)).map((hit) => hit.id));
  });

  it("uses the standard Okapi constants unless overridden", () => {
    expect(BM25_K1).toBe(1.2);
    expect(BM25_B).toBe(0.75);
    const tuned = createBm25Index({ k1: 2, b: 0 });
    tuned.add("a", "escalation escalation escalation");
    tuned.add("b", "escalation");
    const hits = tuned.score("escalation", new Set(["a", "b"]));
    // b = 0 disables length normalisation entirely, so the repeated document must now win.
    expect(hits[0]?.id).toBe("a");
  });
});

describe("index maintenance", () => {
  it("replaces a document exactly on re-add", () => {
    const bm25 = index({ a: "alpha" });
    bm25.add("a", "beta");
    expect(bm25.score("alpha", ALL(bm25))).toEqual([]);
    expect(bm25.score("beta", ALL(bm25))).toHaveLength(1);
    expect(bm25.size).toBe(1);
  });

  it("removes a document and its postings", () => {
    const bm25 = index({ a: "alpha", b: "beta" });
    expect(bm25.remove("a")).toBe(true);
    expect(bm25.remove("a")).toBe(false);
    expect(bm25.has("a")).toBe(false);
    expect(bm25.score("alpha", new Set(["a", "b"]))).toEqual([]);
  });

  it("exposes its ids so a caller can evict what the store no longer holds", () => {
    const bm25 = index({ a: "alpha", b: "beta" });
    expect(bm25.ids().sort()).toEqual(["a", "b"]);
  });
});

describe("GOVERNANCE — corpus statistics are computed over the admitted set alone", () => {
  it("scores only admitted documents", () => {
    const bm25 = index({ mine: "escalation policy", theirs: "escalation policy" });
    const hits = bm25.score("escalation policy", new Set(["mine"]));
    expect(hits.map((hit) => hit.id)).toEqual(["mine"]);
  });

  it("a neighbouring tenant's corpus cannot move this tenant's scores — byte-identical", () => {
    // The same tenant-A corpus, in two stores whose OTHER contents differ wildly. If IDF were global,
    // tenant B's ten thousand "invoice" documents would deflate tenant A's "invoice" weight and
    // silently re-rank A's results — an influence leak with no cross-tenant read anywhere, which
    // every access-control test in existence would pass.
    const tenantA = {
      "a-1": "the invoice from acme is disputed",
      "a-2": "the invoice schedule is monthly",
      "a-3": "escalation requires a second approver"
    };
    const quiet = index({ ...tenantA, "b-1": "unrelated note about weather" });
    const loud = index({
      ...tenantA,
      ...Object.fromEntries(
        Array.from({ length: 400 }, (_unused, position) => [`b-${position}`, "invoice invoice invoice acme dispute"])
      )
    });
    const admitted = new Set(Object.keys(tenantA));
    expect(loud.score("invoice acme", admitted)).toEqual(quiet.score("invoice acme", admitted));
  });

  it("df counts only admitted documents, so a term unique WITHIN the tenant stays rare", () => {
    const bm25 = index({
      "a-1": "quarterly reconciliation runs on the fifth",
      "a-2": "nothing about reconciliation here at all",
      // 50 other-tenant documents all containing the term. Under global df, `reconciliation` would be
      // common; under admitted df it is in 1 of 2.
      ...Object.fromEntries(Array.from({ length: 50 }, (_u, i) => [`b-${i}`, "reconciliation reconciliation"]))
    });
    const withNeighbours = bm25.score("reconciliation", new Set(["a-1", "a-2"]));
    const isolated = createBm25Index();
    isolated.add("a-1", "quarterly reconciliation runs on the fifth");
    isolated.add("a-2", "nothing about reconciliation here at all");
    expect(withNeighbours).toEqual(isolated.score("reconciliation", new Set(["a-1", "a-2"])));
  });

  it("returns nothing when the admitted set is empty", () => {
    const bm25 = index({ a: "escalation" });
    expect(bm25.score("escalation", new Set())).toEqual([]);
  });

  it("ignores admitted ids the index has never seen", () => {
    const bm25 = index({ a: "escalation" });
    expect(bm25.score("escalation", new Set(["ghost"]))).toEqual([]);
  });
});
