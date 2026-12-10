// RuntimeForaging hardening: every gate boundary, malformed search/judge output, and concurrency.
import { describe, expect, it } from "vitest";
import { RuntimeForaging } from "./runtime-foraging.js";
import type { RelevanceJudgePort } from "./relevance-judge-port.js";
import type { WebFetchPort, WebSearchPort } from "./web-research.js";

const R = (n: number) => ({ title: `t${n}`, url: `https://x.example/${n}`, snippet: `s${n}` });
const search = (results: ReturnType<typeof R>[], seen: { queries: string[]; counts: Array<number | undefined> } = { queries: [], counts: [] }): WebSearchPort => ({
  id: "s",
  async search(q, o) {
    seen.queries.push(q);
    seen.counts.push(o?.count);
    return results;
  }
});
const input = (over: Partial<Parameters<RuntimeForaging["forageIfNeeded"]>[0]> = {}) => ({ turn: 1, goal: "goal", fok: 0.1, query: "q", ...over });

describe("RuntimeForaging gate boundaries", () => {
  it("fok exactly at the threshold does not forage; just below does", async () => {
    const f = new RuntimeForaging({ searchPort: search([R(1)]), forageBelowFok: 0.4 });
    expect((await f.forageIfNeeded(input({ fok: 0.4 }))).researched).toBe(false);
    expect((await f.forageIfNeeded(input({ fok: 0.3999 }))).researched).toBe(true);
  });

  it("a non-finite fok is not confidence: NaN must not skip the gate and spend a search", async () => {
    const seen = { queries: [] as string[], counts: [] as Array<number | undefined> };
    const f = new RuntimeForaging({ searchPort: search([R(1)], seen) });
    const nan = await f.forageIfNeeded(input({ fok: Number.NaN }));
    // Unknown confidence reads as 0 (uncertain): one search, counted once, same as fok 0.
    expect(nan.researched).toBe(true);
    expect(nan.foragesUsed).toBe(1);
    expect(seen.queries).toEqual(["q"]);
  });

  it("maxForagesPerRun: 0 never searches, and the reason names the budget", async () => {
    const seen = { queries: [] as string[], counts: [] as Array<number | undefined> };
    const f = new RuntimeForaging({ searchPort: search([R(1)], seen), maxForagesPerRun: 0 });
    const r = await f.forageIfNeeded(input());
    expect(r.researched).toBe(false);
    expect(r.reason).toMatch(/budget exhausted \(0\/0\)/);
    expect(seen.queries).toEqual([]);
  });

  it("an empty query falls back to the goal; both empty is a no-op without a search", async () => {
    const seen = { queries: [] as string[], counts: [] as Array<number | undefined> };
    const f = new RuntimeForaging({ searchPort: search([R(1)], seen) });
    await f.forageIfNeeded(input({ query: "   ", goal: "the goal" }));
    expect(seen.queries).toEqual(["the goal"]);
    const none = await f.forageIfNeeded(input({ query: " ", goal: " " }));
    expect(none.reason).toBe("no query to forage on");
    expect(seen.queries.length).toBe(1);
    expect(none.foragesUsed).toBe(1);
  });

  it("an empty-query no-op gives the slot back: a later real forage still searches", async () => {
    const seen = { queries: [] as string[], counts: [] as Array<number | undefined> };
    const f = new RuntimeForaging({ searchPort: search([R(1)], seen), maxForagesPerRun: 1 });
    await f.forageIfNeeded(input({ query: " ", goal: " " }));
    const real = await f.forageIfNeeded(input({ query: "q" }));
    expect(real.reason).not.toMatch(/budget exhausted/);
    expect(seen.queries).toEqual(["q"]);
  });

  it("clips the query to 400 characters and passes maxResults to the backend", async () => {
    const seen = { queries: [] as string[], counts: [] as Array<number | undefined> };
    const f = new RuntimeForaging({ searchPort: search([R(1)], seen), maxResults: 2 });
    await f.forageIfNeeded(input({ query: "a".repeat(900) }));
    expect(seen.queries[0]).toHaveLength(400);
    expect(seen.counts[0]).toBe(2);
  });

  it("an empty result set still spends one forage and reports it", async () => {
    const f = new RuntimeForaging({ searchPort: search([]) });
    const r = await f.forageIfNeeded(input());
    expect(r).toMatchObject({ researched: true, findings: [], foragesUsed: 1 });
    expect(r.reason).toContain("no results");
    expect(r.hint).toBeUndefined();
  });

  it("a failed search does not spend budget", async () => {
    let n = 0;
    const flaky: WebSearchPort = { id: "f", async search() { n += 1; if (n === 1) throw new Error("boom"); return [R(1)]; } };
    const f = new RuntimeForaging({ searchPort: flaky, maxForagesPerRun: 1 });
    expect((await f.forageIfNeeded(input())).reason).toBe("search failed: boom");
    expect(f.foragesUsed).toBe(0);
    expect((await f.forageIfNeeded(input())).researched).toBe(true);
  });
});

describe("RuntimeForaging concurrency", () => {
  it("never exceeds maxForagesPerRun when several turns forage at once", async () => {
    let calls = 0;
    const slow: WebSearchPort = { id: "slow", async search() { calls += 1; await new Promise((r) => setTimeout(r, 15)); return [R(1)]; } };
    const f = new RuntimeForaging({ searchPort: slow, maxForagesPerRun: 2 });
    const results = await Promise.all(Array.from({ length: 6 }, () => f.forageIfNeeded(input())));
    expect(calls).toBe(2);
    expect(f.foragesUsed).toBe(2);
    expect(results.filter((r) => r.researched)).toHaveLength(2);
  });
});

describe("RuntimeForaging scent ranking", () => {
  const judgeOf = (table: Record<string, { s: number; i: number; r: number; rec: "admit-full" | "admit-summary" | "reject" }>): RelevanceJudgePort => ({
    async judge(_goal, item) {
      const t = table[item.id];
      if (t === undefined) throw new Error("unjudgeable");
      return { similarity: t.s, informationValue: t.i, reliability: t.r, recommendation: t.rec } as never;
    }
  });

  it("scent = mean(similarity, informationValue) x reliability, sorted descending", async () => {
    const f = new RuntimeForaging({
      searchPort: search([R(1), R(2), R(3)]),
      relevanceJudge: judgeOf({
        "https://x.example/1": { s: 0.5, i: 0.5, r: 1, rec: "admit-full" },
        "https://x.example/2": { s: 1, i: 1, r: 0.5, rec: "admit-summary" },
        "https://x.example/3": { s: 0.2, i: 0.2, r: 1, rec: "admit-full" }
      })
    });
    const r = await f.forageIfNeeded(input());
    expect(r.findings.map((x) => x.url)).toEqual(["https://x.example/1", "https://x.example/2", "https://x.example/3"]);
    expect(r.findings.map((x) => Number(x.scent.toFixed(3)))).toEqual([0.5, 0.5, 0.2]);
  });

  it("a judge that throws drops only that result; an all-rejected set says so and persists nothing", async () => {
    const persisted: string[] = [];
    const f = new RuntimeForaging({
      searchPort: search([R(1), R(2)]),
      relevanceJudge: judgeOf({ "https://x.example/1": { s: 1, i: 1, r: 1, rec: "reject" } }),
      persist: (x) => { persisted.push(x.url); }
    });
    const r = await f.forageIfNeeded(input());
    expect(r.reason).toContain("below scent threshold");
    expect(r.findings).toEqual([]);
    expect(persisted).toEqual([]);
    expect(f.foragesUsed).toBe(1);
  });

  it("a judge returning a non-finite score never puts NaN into a finding", async () => {
    const f = new RuntimeForaging({
      searchPort: search([R(1), R(2)]),
      relevanceJudge: judgeOf({
        "https://x.example/1": { s: Number.NaN, i: 0.5, r: 1, rec: "admit-full" },
        "https://x.example/2": { s: 0.9, i: 0.9, r: 1, rec: "admit-full" }
      })
    });
    const r = await f.forageIfNeeded(input());
    for (const finding of r.findings) expect(Number.isFinite(finding.scent)).toBe(true);
    expect(r.findings[0]?.url).toBe("https://x.example/2");
  });
});

describe("RuntimeForaging deep read", () => {
  const fetchOf = (pages: Record<string, string | Error>, seen: string[] = []): WebFetchPort => ({
    id: "f",
    async fetchPage(url) {
      seen.push(url);
      const p = pages[url];
      if (p instanceof Error) throw p;
      return { url, text: p ?? "" } as never;
    }
  });

  it("tries at most three candidates, skips blocked and empty pages, and uses the first readable one", async () => {
    const seen: string[] = [];
    const f = new RuntimeForaging({
      searchPort: search([R(1), R(2), R(3), R(4)]),
      fetchPort: fetchOf({ "https://x.example/1": new Error("fetch failed"), "https://x.example/2": "", "https://x.example/3": "THREE", "https://x.example/4": "FOUR" }, seen)
    });
    const r = await f.forageIfNeeded(input());
    expect(r.topPageText).toBe("THREE");
    expect(seen).toEqual(["https://x.example/1", "https://x.example/2", "https://x.example/3"]);
    expect(r.hint).toContain("THREE");
  });

  it("when all three candidates fail the forage still returns snippets, with no page text", async () => {
    const f = new RuntimeForaging({
      searchPort: search([R(1), R(2), R(3), R(4)]),
      fetchPort: fetchOf({ "https://x.example/1": new Error("x"), "https://x.example/2": new Error("x"), "https://x.example/3": new Error("x"), "https://x.example/4": "FOUR" })
    });
    const r = await f.forageIfNeeded(input());
    expect(r.topPageText).toBeUndefined();
    expect(r.hint).toContain("t1");
    expect(r.hint).not.toContain("FOUR");
  });

  it("the hint lists at most five findings and clips the page excerpt to 1200 characters", async () => {
    const f = new RuntimeForaging({
      searchPort: search(Array.from({ length: 8 }, (_, i) => R(i + 1))),
      fetchPort: fetchOf({ "https://x.example/1": "z".repeat(5000) })
    });
    const r = await f.forageIfNeeded(input());
    expect(r.findings).toHaveLength(8);
    const hint = r.hint ?? "";
    expect(hint).toContain("5. t5");
    expect(hint).not.toContain("6. t6");
    expect(hint.match(/z+/)?.[0].length).toBe(1200);
  });
});
