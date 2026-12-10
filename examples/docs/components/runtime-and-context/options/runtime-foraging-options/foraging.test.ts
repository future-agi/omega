// RuntimeForagingOptions: forageBelowFok gates the search, maxForagesPerRun caps it, maxResults is
// the count asked of the search port, the relevance judge drops rejected results and orders the rest
// by scent, persist receives each kept finding, fetchPort reads the top page, and a metacognition
// port's confidence replaces the caller's estimate.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RuntimeForaging } from "@omega/core";
import { main } from "./foraging.ts";

test("each option has its documented effect", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "fok 0.7:  confident-enough (fok 0.70 >= 0.4)",
    "fok 0.2:  foraged: low-fok knowledge gap, Status page 0.77; Forum thread 0.43",
    "          saved 2, page read: Payments API: degraded. ETA 10:00.",
    "again:    forage budget exhausted (1/1)",
    "metacognition: confident-enough (fok 0.90 >= 0.4)",
    "searches: payments API status (count 3)"
  ]);
});

test("the defaults: below 0.4, five results, three searches a run, backend order at scent 0.5", async () => {
  const counts: number[] = [];
  const foraging = new RuntimeForaging({
    searchPort: {
      id: "s",
      search: async (_q, opts) => (counts.push(opts?.count ?? -1), [
        { title: "b", url: "https://b.example.com", snippet: "b" },
        { title: "a", url: "https://a.example.com", snippet: "a" }
      ])
    },
    persist: () => { throw new Error("store is down"); }
  });
  const input = { turn: 1, goal: "g", fok: 0.39, query: "q" };
  const first = await foraging.forageIfNeeded(input);
  assert.deepEqual(first.findings.map((f) => [f.title, f.scent]), [["b", 0.5], ["a", 0.5]]);
  assert.match(first.hint!, /^\[RESEARCH\] You were uncertain about "q"/);
  assert.equal((await foraging.forageIfNeeded({ ...input, fok: 0.4 })).researched, false);
  await foraging.forageIfNeeded(input);
  await foraging.forageIfNeeded(input);
  assert.equal((await foraging.forageIfNeeded(input)).reason, "forage budget exhausted (3/3)");
  assert.deepEqual(counts, [5, 5, 5]);
});

test("a failed search is skipped and not counted", async () => {
  const foraging = new RuntimeForaging({ searchPort: { id: "s", search: async () => { throw new Error("rate limited"); } } });
  const result = await foraging.forageIfNeeded({ turn: 1, goal: "g", fok: 0, query: "q" });
  assert.equal(result.reason, "search failed: rate limited");
  assert.equal(foraging.foragesUsed, 0);
});
