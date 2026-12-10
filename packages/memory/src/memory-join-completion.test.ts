import { describe, expect, it } from "vitest";

import { InMemoryMemoryStore } from "./stores/memory.js";
import {
  DEFAULT_MEMORY_JOIN_ANCHORS,
  DEFAULT_MEMORY_JOIN_COMPLETION,
  DEFAULT_MEMORY_JOIN_COMPLETIONS,
  joinCompleteRanking
} from "./memory-join-completion.js";
import type { MemoryRecordInput } from "./types.js";

/**
 * JOIN COMPLETION — the tests that decide whether a result may carry the memory that finishes it.
 *
 * Two blocks, and the split is deliberate. The first pins the ALGEBRA on the pure function, where a
 * permutation can be asserted exactly. The second pins the STORE behaviour, because a mechanism that
 * is correct in isolation and wired in wrongly is indistinguishable from one that does not exist —
 * and because the two properties that make this safe to default on (rank 1 never moves; a term the
 * corpus is full of may not justify a promotion) are properties of the WIRING, not of the algebra.
 */

const put = (content: string, tags: string[] = []): MemoryRecordInput => ({
  scope: "workspace",
  workspaceId: "w",
  content,
  tags,
  importance: 0.5
});

const query = (text: string) => ({ scopes: ["workspace" as const], workspaceId: "w", text });

/** Every token is worth 1: the weighting is not what these first tests are about. */
const flat = () => 1;

const candidate = (id: string, words: string) => ({
  id,
  tokens: new Set(words.split(/\s+/).filter(Boolean))
});

describe("joinCompleteRanking: the algebra", () => {
  it("is a permutation — same multiset of ids, same length, no duplicates", () => {
    const input = [
      candidate("a", "alpha"),
      candidate("b", "beta"),
      candidate("c", "gamma"),
      candidate("d", "delta")
    ];
    const { ordered } = joinCompleteRanking(input, new Set(["alpha", "beta", "gamma", "delta"]), flat);
    expect(ordered).toHaveLength(input.length);
    expect(new Set(ordered.map((entry) => entry.id)).size).toBe(input.length);
    expect([...ordered.map((entry) => entry.id)].sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("never moves the first result, whatever it splices behind it", () => {
    const input = [candidate("first", "alpha"), candidate("x", "beta"), candidate("y", "gamma")];
    const { ordered } = joinCompleteRanking(input, new Set(["alpha", "beta", "gamma"]), flat);
    expect(ordered[0]?.id).toBe("first");
  });

  it("splices the candidate that adds the MOST query mass the anchor lacks", () => {
    const input = [
      candidate("anchor", "alpha"),
      candidate("one-term", "beta"),
      candidate("two-terms", "beta gamma")
    ];
    const { ordered, completions } = joinCompleteRanking(
      input,
      new Set(["alpha", "beta", "gamma"]),
      flat,
      { completions: 1 }
    );
    expect(ordered.map((entry) => entry.id)).toEqual(["anchor", "two-terms", "one-term"]);
    expect(completions.get("two-terms")).toEqual({
      completes: "anchor",
      addedTerms: ["beta", "gamma"],
      addedWords: ["beta", "gamma"],
      addedMass: 2,
      // It shares no token with the anchor, so the whole promotion rests on what it ADDS. The bridge
      // is reported as absent rather than omitted: a reader must be able to tell the two apart.
      bridgeTerms: [],
      bridgeMass: 0
    });
    // The anchor is never stamped: it is not completing anything.
    expect(completions.has("anchor")).toBe(false);
  });

  it("refuses a candidate that adds nothing the anchor does not already carry", () => {
    const input = [candidate("anchor", "alpha beta"), candidate("redundant", "alpha beta")];
    const { ordered, completions } = joinCompleteRanking(input, new Set(["alpha", "beta"]), flat);
    expect(ordered.map((entry) => entry.id)).toEqual(["anchor", "redundant"]);
    expect(completions.size).toBe(0);
  });

  it("reaches a partner that adds NO new query term, on the vocabulary it shares with the anchor", () => {
    // `partner` carries only `alpha`, which the anchor already has, so its residual is exactly zero
    // and the residual-only rule was structurally blind to it. It is the shape 85.6% of LoCoMo's
    // missing multi-hop evidence has. `stranger` also adds nothing and shares nothing.
    const input = [
      candidate("anchor", "alpha rare-one rare-two"),
      candidate("stranger", "alpha unrelated"),
      candidate("partner", "alpha rare-one rare-two own-word")
    ];
    const { ordered, completions } = joinCompleteRanking(input, new Set(["alpha"]), flat, {
      completions: 1
    });
    expect(ordered.map((entry) => entry.id)).toEqual(["anchor", "partner", "stranger"]);
    const promotion = completions.get("partner");
    expect(promotion?.addedTerms).toEqual([]);
    expect(promotion?.addedMass).toBe(0);
    // The promotion is legible: it rests entirely on the bridge, and the bridge names its terms.
    expect(promotion?.bridgeTerms).toEqual(["alpha", "rare-one", "rare-two"]);
    expect(promotion?.bridgeMass).toBe(3);
  });

  it("will not promote a candidate the anchor wholly contains, which is what the bridge scores highest", () => {
    // A strict token-subset of the anchor shares EVERYTHING, so its bridge mass is maximal, and it is
    // still not a second half of an answer — it is the anchor again. One novel token is required, and
    // `partner` has exactly one where `duplicate` has none.
    const input = [
      candidate("anchor", "alpha rare-one rare-two"),
      candidate("duplicate", "alpha rare-one rare-two"),
      candidate("partner", "alpha rare-one own-word")
    ];
    const { ordered, completions } = joinCompleteRanking(input, new Set(["alpha"]), flat, {
      completions: 1
    });
    expect(ordered.map((entry) => entry.id)).toEqual(["anchor", "partner", "duplicate"]);
    expect(completions.has("duplicate")).toBe(false);
    expect(completions.get("partner")?.bridgeTerms).toEqual(["alpha", "rare-one"]);
  });

  it("will not promote a candidate that shares the anchor's words but none of the question's", () => {
    // The bridge decides BETWEEN candidates that answer the question; it never nominates one that
    // does not. `off-topic` shares two rare words with the anchor and carries no query term at all.
    const input = [
      candidate("anchor", "alpha rare-one rare-two"),
      candidate("off-topic", "rare-one rare-two elsewhere")
    ];
    const { ordered, completions } = joinCompleteRanking(input, new Set(["alpha"]), flat);
    expect(ordered.map((entry) => entry.id)).toEqual(["anchor", "off-topic"]);
    expect(completions.size).toBe(0);
  });

  it("adds the two claims on ONE scale, so a strong bridge outranks a weak addition", () => {
    // `adds-little` adds one query term worth 1 and shares nothing. `adds-nothing-shares-much` adds
    // nothing and shares three terms worth 3. The sum, not a precedence rule, decides — which is the
    // property the measured fallback arm does NOT have.
    const input = [
      candidate("anchor", "alpha rare-one rare-two rare-three"),
      candidate("adds-little", "alpha beta"),
      candidate("adds-nothing-shares-much", "alpha rare-one rare-two rare-three own")
    ];
    const { ordered } = joinCompleteRanking(input, new Set(["alpha", "beta"]), flat, {
      completions: 1
    });
    expect(ordered.map((entry) => entry.id)).toEqual([
      "anchor",
      "adds-nothing-shares-much",
      "adds-little"
    ]);
  });

  it("REFUSES a bridge built from a term the caller weights at zero", () => {
    // The share ceiling governs the bridge exactly as it governs the addition: a word most of the
    // corpus carries cannot connect two memories, and thirty records with an equal claim to one slot
    // is the defect this rule exists for. Both candidates carry the query term `on` that the anchor
    // already has, so both have residual zero and the bridge is their whole claim. They differ in ONE
    // thing: `real-bridge` also shares the rare `gamma`, and `common-bridge` shares only `on`.
    const weightOf = (token: string) => (token === "on" ? 0 : 1);
    const input = [
      candidate("anchor", "on gamma"),
      candidate("common-bridge", "on filler"),
      candidate("real-bridge", "on gamma filler")
    ];
    const { ordered, completions } = joinCompleteRanking(input, new Set(["on"]), weightOf, {
      completions: 2
    });
    expect(completions.has("real-bridge")).toBe(true);
    // Not merely ranked below — not a completion at all, because its whole claim is worth nothing.
    expect(completions.has("common-bridge")).toBe(false);
    expect(completions.get("real-bridge")?.bridgeTerms).toEqual(["gamma"]);
    expect(completions.get("real-bridge")?.bridgeMass).toBe(1);
    expect(ordered.map((entry) => entry.id)).toEqual(["anchor", "real-bridge", "common-bridge"]);
  });

  it("REFUSES a term the caller weights at zero, rather than discounting it", () => {
    const input = [candidate("anchor", "alpha"), candidate("stopword-only", "on"), candidate("real", "beta")];
    const weightOf = (token: string) => (token === "on" ? 0 : 1);
    const { ordered, completions } = joinCompleteRanking(
      input,
      new Set(["alpha", "on", "beta"]),
      weightOf,
      { completions: 2 }
    );
    // `real` is promoted; `stopword-only` is not, and is not merely ranked below — it is not a
    // completion at all, because its whole claim is a term worth nothing.
    expect(ordered.map((entry) => entry.id)).toEqual(["anchor", "real", "stopword-only"]);
    expect(completions.has("stopword-only")).toBe(false);
    expect(completions.get("real")?.addedTerms).toEqual(["beta"]);
  });

  it("breaks equal mass by the caller's own order, so the permutation is a function of the input", () => {
    const input = [
      candidate("anchor", "alpha"),
      candidate("earlier", "beta"),
      candidate("later", "gamma")
    ];
    const { ordered } = joinCompleteRanking(input, new Set(["alpha", "beta", "gamma"]), flat, {
      completions: 1
    });
    expect(ordered.map((entry) => entry.id)).toEqual(["anchor", "earlier", "later"]);
  });

  it("returns the input untouched when the budget is zero or the query has no terms", () => {
    const input = [candidate("a", "alpha"), candidate("b", "beta")];
    expect(joinCompleteRanking(input, new Set(["alpha", "beta"]), flat, { anchors: 0 }).ordered).toBe(input);
    expect(joinCompleteRanking(input, new Set(["alpha", "beta"]), flat, { completions: 0 }).ordered).toBe(input);
    expect(joinCompleteRanking(input, new Set<string>(), flat).ordered).toBe(input);
  });

  it("takes the default budget for a nonsense one rather than silently splicing nothing", () => {
    const input = [candidate("anchor", "alpha"), candidate("other", "beta")];
    const negative = joinCompleteRanking(input, new Set(["alpha", "beta"]), flat, { anchors: -1 });
    const fractional = joinCompleteRanking(input, new Set(["alpha", "beta"]), flat, { completions: 1.5 });
    expect(negative.completions.size).toBe(1);
    expect(fractional.completions.size).toBe(1);
    expect(DEFAULT_MEMORY_JOIN_ANCHORS).toBeGreaterThan(0);
    expect(DEFAULT_MEMORY_JOIN_COMPLETIONS).toBeGreaterThan(0);
  });
});

/**
 * A two-part question over a store where the two halves are NOT equally easy to find.
 *
 * The anchor carries most of the question's words and ranks first on the score alone. Twelve
 * near-duplicates carry the same words and take every slot behind it. The memory holding the OTHER
 * half — the expiry — shares almost nothing with the question except the one word `expires`, so on a
 * per-record score it is last, below every near-duplicate. That is the whole shape this module exists
 * for: the second half of the answer is not a slightly worse answer to the question.
 */
async function twoPartStore(): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore();
  await store.put(put("Priya Raman approved the Riverton lease renewal for the finance team."));
  for (let i = 0; i < 12; i += 1) {
    await store.put(put(`Riverton lease renewal packet ${i + 1} was filed by the finance team.`));
  }
  await store.put(put("It expires in November."));
  return store;
}

const TWO_PART = "Who approved the Riverton lease renewal for the finance team and when it expires?";

describe("join completion through the store", () => {
  it("returns the memories that JOINTLY answer a two-part question when it is ON", async () => {
    // The mechanism's capability, kept under test at full strength. It is asserted with the flag set
    // EXPLICITLY rather than by omission, because the default moved on 2026-07-29 and a capability test
    // that reads the default is a test of the default instead of the capability. See the sibling case
    // below for the default itself, and JOIN-DEFAULT-2026-07-29.md for why it moved.
    const store = await twoPartStore();
    const hits = await store.search({
      ...query(TWO_PART),
      limit: 2,
      retrieval: { mode: "hybrid", joinCompletion: true }
    });
    const contents = hits.map((hit) => hit.record.content);
    expect(contents.some((content) => content.includes("Priya Raman"))).toBe(true);
    expect(contents.some((content) => content.includes("expires in November"))).toBe(true);
  });

  it("is OFF by default, and an OMITTED key is byte-identical to an explicit false", async () => {
    // Measured, not preferred: LongMemEval `s` recall_all@5 resolves as a loss with it on at the arm
    // that ships, and LoCoMo multi-hop -- the subgroup it was built for -- resolves in neither
    // direction. JOIN-DEFAULT-2026-07-29.md carries the discordant counts and the held-out rule.
    expect(DEFAULT_MEMORY_JOIN_COMPLETION).toBe(false);
    const store = await twoPartStore();
    const omitted = await store.search({ ...query(TWO_PART), limit: 20, retrieval: { mode: "hybrid" } });
    const explicit = await store.search({
      ...query(TWO_PART),
      limit: 20,
      retrieval: { mode: "hybrid", joinCompletion: false }
    });
    expect(omitted.map((hit) => hit.record.id)).toEqual(explicit.map((hit) => hit.record.id));
    // And the default arm carries no join stamp at all, so a caller cannot be handed a spliced record
    // without asking for one.
    expect(omitted.every((hit) => hit.join === undefined)).toBe(true);
  });

  it("without it, the same two memories are 13 ranks apart — this is the defect, not a preference", async () => {
    const store = await twoPartStore();
    const off = await store.search({
      ...query(TWO_PART),
      limit: 20,
      retrieval: { mode: "hybrid", joinCompletion: false }
    });
    const ids = off.map((hit) => hit.record.content);
    expect(ids[0]).toContain("Priya Raman");
    expect(ids.findIndex((content) => content.includes("expires in November"))).toBeGreaterThan(1);
  });

  it("stamps the completion with what it adds, so a pair is legible rather than merely present", async () => {
    // `joinCompletion: true` is EXPLICIT because the default moved to `false` on 2026-07-29. Reading the
    // default here would have turned a test of the STAMP into a test of the DEFAULT, and it would have
    // gone quietly vacuous the moment the default moved -- which is exactly the failure mode the join
    // suite already had once (every assertion it made was about the whole list, and a caller is only
    // returned the top k).
    const store = await twoPartStore();
    const hits = await store.search({
      ...query(TWO_PART),
      limit: 5,
      retrieval: { mode: "hybrid", joinCompletion: true }
    });
    const completion = hits.find((hit) => hit.join !== undefined);
    expect(completion).toBeDefined();
    expect(completion?.record.content).toContain("expires in November");
    expect(completion?.join?.completes).toBe(hits[0]?.record.id);
    // Terms are the keyword leg's stems (keywordStem is on by default), so "expires" reads "expir".
    expect(completion?.join?.addedTerms).toContain("expir");
    expect(completion?.join?.addedMass).toBeGreaterThan(0);
    // The anchor itself is never stamped.
    expect(hits[0]?.join).toBeUndefined();
  });

  it("does not promote a record whose only claim on the query is a term most of the corpus carries", async () => {
    const store = new InMemoryMemoryStore();
    await store.put(put("Vega Cluster runs the nightly ETL job for the finance warehouse."));
    await store.put(put("The nightly ETL job feeds the tiered pricing model used by revenue ops."));
    for (let i = 0; i < 30; i += 1) {
      await store.put(put(`AVOID: file_list failed with permission denied on the workspace root (${i + 1}).`));
    }
    const hits = await store.search({
      ...query("Which downstream system depends on Vega Cluster?"),
      limit: 20,
      // EXPLICITLY ON: this asserts that the mechanism REFUSES a promotion, and with the mechanism off
      // there is no promotion to refuse. The assertion would pass without testing anything.
      retrieval: { mode: "hybrid", joinCompletion: true }
    });
    // Thirty records share exactly one token with the query — the preposition "on". None of them may
    // be promoted on it, and none of them may therefore carry a join stamp.
    const promotedJunk = hits.filter((hit) => hit.record.content.startsWith("AVOID:") && hit.join !== undefined);
    expect(promotedJunk).toEqual([]);
  });

  it("leaves an exact lookup exactly as it was", async () => {
    const store = new InMemoryMemoryStore();
    await store.put(put("The approval limit for a team lead is 5,000 USD."));
    await store.put(put("The approval limit for a director is 25,000 USD."));
    const exact = await store.search({
      ...query("approval limit for a team lead"),
      retrieval: { mode: "exact" }
    });
    expect(exact.every((hit) => hit.join === undefined)).toBe(true);
  });

  it("can be switched off, and then the ranking carries no join at all", async () => {
    const store = await twoPartStore();
    const off = await store.search({
      ...query(TWO_PART),
      limit: 20,
      retrieval: { mode: "hybrid", joinCompletion: false }
    });
    expect(off.every((hit) => hit.join === undefined)).toBe(true);
  });

  it("cannot reach a record another tenant owns, because it only ever permutes the admitted set", async () => {
    const store = new InMemoryMemoryStore();
    await store.put(put("Priya Raman approved the Riverton lease renewal for the finance team."));
    await store.put({
      scope: "workspace",
      workspaceId: "other-tenant",
      content: "It expires in November.",
      tags: [],
      importance: 0.9
    });
    // EXPLICITLY ON, for the same reason as the two cases above: the claim is that the JOIN cannot
    // cross a tenant, and a join that never runs cannot cross anything.
    const hits = await store.search({
      ...query(TWO_PART),
      limit: 20,
      retrieval: { mode: "hybrid", joinCompletion: true }
    });
    expect(hits.every((hit) => hit.record.workspaceId === "w")).toBe(true);
    expect(hits.every((hit) => !hit.record.content.includes("expires in November"))).toBe(true);
  });
});
