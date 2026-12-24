import { describe, expect, it, vi } from "vitest";
import { RuntimeForaging, OMEGA_RUNTIME_FORAGING_PROTOCOL } from "./runtime-foraging.js";
import type { ForageFinding } from "./runtime-foraging.js";
import { createRelevanceJudgeMock, type RelevanceJudgePort } from "./relevance-judge-port.js";
import { createMetacognitionMock } from "./metacognition-port.js";
import { OMEGA_FAN_OUT_DEFAULT_CONCURRENCY } from "./fan-out-limits.js";
import type { MetacognitionPort } from "./metacognition-port.js";
import type { WebSearchPort } from "./web-research.js";

const GOAL = "implement unbounded adaptive rejection sampling in R";

function searchPortReturning(results: Array<{ title: string; url: string; snippet: string }>): WebSearchPort {
  return {
    id: "mock-search",
    async search() {
      return results;
    }
  };
}

const RESULTS = [
  { title: "ARS for log-concave densities", url: "https://r.example/ars", snippet: "handles unbounded support via tangent envelopes" },
  { title: "Unrelated blog", url: "https://blog.example/cats", snippet: "ten cute cats" }
];

// Judge: the ARS page is highly relevant (admit-full), the cat blog is rejected.
const judge = createRelevanceJudgeMock({
  "https://r.example/ars": { similarity: 0.92, informationValue: 0.9, reliability: 0.95, recommendation: "admit-full" },
  "https://blog.example/cats": { similarity: 0.05, informationValue: 0.05, reliability: 0.5, recommendation: "reject" }
});

describe("RuntimeForaging — gap-triggered external research", () => {
  it("does NOT forage when feeling-of-knowing is high (don't waste a search)", async () => {
    const f = new RuntimeForaging({ searchPort: searchPortReturning(RESULTS), relevanceJudge: judge });
    const r = await f.forageIfNeeded({ turn: 1, goal: GOAL, fok: 0.8, query: "unbounded ARS" });
    expect(r.researched).toBe(false);
    expect(r.reason).toContain("confident");
    expect(f.foragesUsed).toBe(0);
  });

  it("forages when fok is low, ranks by information scent, and drops rejects (information diet)", async () => {
    const f = new RuntimeForaging({ searchPort: searchPortReturning(RESULTS), relevanceJudge: judge });
    const r = await f.forageIfNeeded({ turn: 1, goal: GOAL, fok: 0.15, query: "unbounded ARS in R" });
    expect(r.researched).toBe(true);
    // The cat blog (reject) is dropped; only the relevant ARS page survives.
    expect(r.findings).toHaveLength(1);
    expect(r.findings[0]?.url).toBe("https://r.example/ars");
    expect(r.findings[0]?.scent).toBeGreaterThan(0.5);
    // The hint is actionable and carries the source.
    expect(r.hint).toContain("[RESEARCH]");
    expect(r.hint).toContain("r.example/ars");
    expect(f.foragesUsed).toBe(1);
  });

  it("ranks a high-scent result above a lower-scent one", async () => {
    const two = [
      { title: "low", url: "https://x/low", snippet: "tangential" },
      { title: "high", url: "https://x/high", snippet: "exact answer" }
    ];
    const j = createRelevanceJudgeMock({
      "https://x/low": { similarity: 0.4, informationValue: 0.3, reliability: 0.6, recommendation: "summarize" },
      "https://x/high": { similarity: 0.95, informationValue: 0.9, reliability: 0.95, recommendation: "admit-full" }
    });
    const f = new RuntimeForaging({ searchPort: searchPortReturning(two), relevanceJudge: j });
    const r = await f.forageIfNeeded({ turn: 1, goal: GOAL, fok: 0.1, query: "q" });
    expect(r.findings.map((x) => x.url)).toEqual(["https://x/high", "https://x/low"]);
  });

  it("respects the per-run forage budget", async () => {
    const f = new RuntimeForaging({ searchPort: searchPortReturning(RESULTS), relevanceJudge: judge, maxForagesPerRun: 1 });
    const r1 = await f.forageIfNeeded({ turn: 1, goal: GOAL, fok: 0.1, query: "q1" });
    const r2 = await f.forageIfNeeded({ turn: 2, goal: GOAL, fok: 0.1, query: "q2" });
    expect(r1.researched).toBe(true);
    expect(r2.researched).toBe(false);
    expect(r2.reason).toContain("budget");
  });

  it("fail-soft: a search backend error degrades to 'did not forage', never throws", async () => {
    const flaky: WebSearchPort = { id: "flaky", async search() { throw new Error("ENETUNREACH"); } };
    const f = new RuntimeForaging({ searchPort: flaky, relevanceJudge: judge });
    const r = await f.forageIfNeeded({ turn: 1, goal: GOAL, fok: 0.1, query: "q" });
    expect(r.researched).toBe(false);
    expect(r.reason).toContain("search failed");
  });

  it("works without a relevance judge (neutral scent, backend order preserved)", async () => {
    const f = new RuntimeForaging({ searchPort: searchPortReturning(RESULTS) });
    const r = await f.forageIfNeeded({ turn: 1, goal: GOAL, fok: 0.1, query: "q" });
    expect(r.researched).toBe(true);
    expect(r.findings).toHaveLength(2);
    expect(r.findings[0]?.url).toBe("https://r.example/ars");
  });

  it("is deterministic + carries the protocol", async () => {
    expect(OMEGA_RUNTIME_FORAGING_PROTOCOL).toBe("omega-runtime-foraging/v0");
    const mk = () => new RuntimeForaging({ searchPort: searchPortReturning(RESULTS), relevanceJudge: judge });
    const a = await mk().forageIfNeeded({ turn: 1, goal: GOAL, fok: 0.1, query: "q" });
    const b = await mk().forageIfNeeded({ turn: 1, goal: GOAL, fok: 0.1, query: "q" });
    expect(a.findings).toEqual(b.findings);
    expect(a.hint).toEqual(b.hint);
  });
});

describe("RuntimeForaging — DEEP: metacognitive FOK + persistence", () => {
  it("real metacognitive FOK overrides the proxy fok: forages even when the passed proxy is HIGH", async () => {
    // The runtime-supplied proxy fok is HIGH (0.9) — under the proxy-only path the agent would NOT
    // forage. But the model's real self-assessment is LOW, so foraging MUST fire.
    const lowConfidence = createMetacognitionMock({
      [`${GOAL}::ran tests`]: { confidence: 0.05, rationale: "the failing case is unexplained" }
    });
    const f = new RuntimeForaging({
      searchPort: searchPortReturning(RESULTS),
      relevanceJudge: judge,
      metacognition: lowConfidence
    });
    const r = await f.forageIfNeeded({
      turn: 1,
      goal: GOAL,
      fok: 0.9, // HIGH proxy — would suppress foraging if it were the trigger
      query: "unbounded ARS in R",
      metaContext: { admitted: ["seen the error"], lastAction: "ran tests", lastOutcome: "1 test failed" }
    });
    expect(r.researched).toBe(true);
    expect(r.reason).toContain("foraged");
    expect(f.foragesUsed).toBe(1);
  });

  it("real metacognitive FOK overrides the proxy fok the OTHER way: HIGH real confidence suppresses despite a LOW proxy", async () => {
    // Proxy fok is LOW (0.1) — proxy-only path would forage. But the model is genuinely confident,
    // so the real FOK suppresses the wasted search.
    const highConfidence = createMetacognitionMock({
      [`${GOAL}::ran tests`]: { confidence: 0.95, rationale: "I already have the answer in context" }
    });
    const f = new RuntimeForaging({
      searchPort: searchPortReturning(RESULTS),
      relevanceJudge: judge,
      metacognition: highConfidence
    });
    const r = await f.forageIfNeeded({
      turn: 1,
      goal: GOAL,
      fok: 0.1, // LOW proxy — would trigger foraging if it were the trigger
      query: "unbounded ARS in R",
      metaContext: { admitted: [], lastAction: "ran tests" }
    });
    expect(r.researched).toBe(false);
    expect(r.reason).toContain("confident-enough");
    // Reason carries the REAL fok (0.95), not the passed proxy (0.10).
    expect(r.reason).toContain("0.95");
    expect(f.foragesUsed).toBe(0);
  });

  it("persists every kept finding through the persist sink (research reaches memory, not a vanishing hint)", async () => {
    const persisted: ForageFinding[] = [];
    const persist = vi.fn(async (finding: ForageFinding) => {
      persisted.push(finding);
    });
    const f = new RuntimeForaging({
      searchPort: searchPortReturning(RESULTS),
      relevanceJudge: judge,
      persist
    });
    const r = await f.forageIfNeeded({ turn: 1, goal: GOAL, fok: 0.1, query: "unbounded ARS in R" });
    expect(r.researched).toBe(true);
    // Only the surviving (non-reject) finding is kept AND persisted — the cat blog never reaches memory.
    expect(r.findings).toHaveLength(1);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(persisted.map((x) => x.url)).toEqual(["https://r.example/ars"]);
    // The persisted object IS the kept finding (scent-ranked), not a placeholder.
    expect(persisted[0]).toEqual(r.findings[0]);
  });

  it("fail-soft: a throwing persist sink never aborts the forage or loses findings", async () => {
    const persist = vi.fn(async () => {
      throw new Error("memory backend unreachable");
    });
    const f = new RuntimeForaging({
      searchPort: searchPortReturning(RESULTS),
      relevanceJudge: judge,
      persist
    });
    const r = await f.forageIfNeeded({ turn: 1, goal: GOAL, fok: 0.1, query: "q" });
    expect(r.researched).toBe(true);
    expect(r.findings).toHaveLength(1);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it("fail-soft: a throwing metacognition assessment falls back to the passed proxy fok", async () => {
    const throwingMeta: MetacognitionPort = {
      id: "throwing-meta",
      async assessConfidence() {
        throw new Error("provider down");
      }
    };
    // Proxy fok is HIGH ⇒ on fallback the agent stays confident and does NOT forage.
    const f = new RuntimeForaging({
      searchPort: searchPortReturning(RESULTS),
      relevanceJudge: judge,
      metacognition: throwingMeta
    });
    const r = await f.forageIfNeeded({ turn: 1, goal: GOAL, fok: 0.8, query: "q", metaContext: { admitted: [], lastAction: "x" } });
    expect(r.researched).toBe(false);
    expect(r.reason).toContain("0.80");
  });

  it("default-OFF unchanged: with no metacognition + no persist, the proxy fok still drives the gate byte-identically", async () => {
    const f = new RuntimeForaging({ searchPort: searchPortReturning(RESULTS), relevanceJudge: judge });
    // HIGH proxy ⇒ no forage (same as the original suppression test).
    const high = await f.forageIfNeeded({ turn: 1, goal: GOAL, fok: 0.8, query: "q" });
    expect(high.researched).toBe(false);
    expect(high.reason).toContain("0.80");
    // LOW proxy ⇒ forage, no persistence attempted, findings only returned.
    const low = await f.forageIfNeeded({ turn: 2, goal: GOAL, fok: 0.1, query: "q" });
    expect(low.researched).toBe(true);
    expect(low.findings).toHaveLength(1);
  });
});

describe("RuntimeForaging — judge calls overlap, bounded by the shared fan-out width", () => {
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const many = Array.from({ length: 9 }, (_, i) => ({ title: `Result ${i}`, url: `https://r.example/${i}`, snippet: `ARS notes, part ${i}` }));

  // Later results answer first; every result gets the same scores, so only the backend order can break the ties.
  function timedJudge(stats: { inFlight: number; peak: number; calls: number }, fail?: (url: string) => boolean): RelevanceJudgePort {
    return {
      id: "timed-judge",
      async judge(_goal, item) {
        stats.calls += 1;
        stats.inFlight += 1;
        stats.peak = Math.max(stats.peak, stats.inFlight);
        await sleep((many.length - Number(item.id.split("/").at(-1))) * 3);
        stats.inFlight -= 1;
        if (fail?.(item.id) === true) throw new Error("judge down");
        return { similarity: 0.8, informationValue: 0.8, reliability: 0.9, recommendation: "admit-full" };
      }
    };
  }

  it(`judges at most ${OMEGA_FAN_OUT_DEFAULT_CONCURRENCY} results at once, once each, and keeps backend order for equal scent`, async () => {
    const stats = { inFlight: 0, peak: 0, calls: 0 };
    const f = new RuntimeForaging({ searchPort: searchPortReturning(many), relevanceJudge: timedJudge(stats), maxResults: many.length });
    const r = await f.forageIfNeeded({ turn: 1, goal: GOAL, fok: 0.1, query: "ARS" });
    expect(stats.calls).toBe(many.length);
    expect(stats.peak).toBe(OMEGA_FAN_OUT_DEFAULT_CONCURRENCY);
    expect(r.findings.map((finding) => finding.url)).toEqual(many.map((result) => result.url));
  });

  it("a judge that throws for one result drops only that result", async () => {
    const stats = { inFlight: 0, peak: 0, calls: 0 };
    const f = new RuntimeForaging({
      searchPort: searchPortReturning(many.slice(0, 3)),
      relevanceJudge: timedJudge(stats, (url) => url.endsWith("/1"))
    });
    const r = await f.forageIfNeeded({ turn: 1, goal: GOAL, fok: 0.1, query: "ARS" });
    expect(stats.calls).toBe(3);
    expect(r.findings.map((finding) => finding.url)).toEqual(["https://r.example/0", "https://r.example/2"]);
  });
});
