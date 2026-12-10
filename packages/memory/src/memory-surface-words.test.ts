import { describe, expect, it } from "vitest";

import { InMemoryMemoryStore } from "./stores/memory.js";

const put = (content: string) => ({
  scope: "workspace" as const,
  workspaceId: "acme",
  content,
  tags: [] as string[],
  importance: 0.5
});

const JOIN_NOTES = [
  "Billing service: owned by the Payments team.",
  "Billing service dashboards load slowly.",
  "Billing service restarts nightly.",
  "Billing service logs rotate weekly.",
  "Priya is the engineer for Payments this week."
];

const ASSOCIATION_NOTES = [
  "The Vega cluster outage started when disk DX117 failed.",
  "Cluster upgrades happen every first Monday.",
  "Outage reviews are due by Friday.",
  "Cluster alerts page the duty engineer.",
  "DX117 was shipped back after the outage."
];

async function storeOf(notes: readonly string[]): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore();
  for (const content of notes) await store.put(put(content));
  return store;
}

const joinSearch = (store: InMemoryMemoryStore, keywordStem?: boolean) =>
  store.search({
    text: "billing service engineer",
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: { mode: "hybrid", strategy: "off", joinCompletion: true, ...(keywordStem === undefined ? {} : { keywordStem }) }
  });

const associationSearch = (store: InMemoryMemoryStore, keywordStem?: boolean) =>
  store.search({
    text: "vega cluster outage",
    scopes: ["workspace"],
    workspaceId: "acme",
    retrieval: {
      mode: "hybrid",
      strategy: "off",
      lexicalAssociation: true,
      associationAnchors: 1,
      associationPeriod: 2,
      ...(keywordStem === undefined ? {} : { keywordStem })
    }
  });

describe("join completion surface words", () => {
  it("reports the completing record's own spelling next to the stems, same length and order", async () => {
    const hits = await joinSearch(await storeOf(JOIN_NOTES));
    const join = hits.find((hit) => hit.join !== undefined)?.join;
    expect(join).toBeDefined();
    expect(join?.addedTerms).toContain("engin");
    expect(join?.addedWords).toHaveLength(join?.addedTerms.length ?? -1);
    expect(join?.addedWords).toEqual((join?.addedTerms ?? []).map((term) => (term === "engin" ? "engineer" : expect.any(String))));
    expect(join?.addedWords).toContain("engineer");
  });

  it("reports words equal to the terms when keywordStem is false", async () => {
    const hits = await joinSearch(await storeOf(JOIN_NOTES), false);
    const join = hits.find((hit) => hit.join !== undefined)?.join;
    expect(join).toBeDefined();
    expect(join?.addedWords).toEqual(join?.addedTerms);
    expect(join?.addedTerms).toContain("engineer");
  });

  it("leaves scores, order and addedTerms exactly as they were", async () => {
    const hits = await joinSearch(await storeOf(JOIN_NOTES));
    expect(hits.map((hit) => `${hit.score.toFixed(2)} ${hit.record.content}`)).toEqual([
      // Re-pinned: equal scores are ordered by a hash of the record's content, not by insertion order, so two
      // equivalent stores serve one order. The scores and the join placement are what this test pins.
      "4.30 Billing service: owned by the Payments team.",
      "2.70 Priya is the engineer for Payments this week.",
      "4.30 Billing service logs rotate weekly.",
      "4.30 Billing service restarts nightly.",
      "4.30 Billing service dashboards load slowly."
    ]);
    expect(hits.find((hit) => hit.join !== undefined)?.join?.addedTerms).toEqual(["engin"]);
  });
});

describe("lexical association surface words", () => {
  it("reports the associated record's own spelling next to the stems, same length and order", async () => {
    const hits = await associationSearch(await storeOf(ASSOCIATION_NOTES));
    const association = hits.find((hit) => hit.association !== undefined)?.association;
    expect(association).toBeDefined();
    expect(association?.words).toHaveLength(association?.terms.length ?? -1);
    expect(association?.terms).toContain("outag");
    expect(association?.words).toContain("outage");
    expect(association?.words).toContain("dx117");
    expect(association?.words).not.toContain("outag");
  });

  it("reports words equal to the terms when keywordStem is false", async () => {
    const hits = await associationSearch(await storeOf(ASSOCIATION_NOTES), false);
    const association = hits.find((hit) => hit.association !== undefined)?.association;
    expect(association).toBeDefined();
    expect(association?.words).toEqual(association?.terms);
  });

  it("leaves scores, order and terms exactly as they were", async () => {
    const hits = await associationSearch(await storeOf(ASSOCIATION_NOTES));
    expect(hits.map((hit) => `${hit.score.toFixed(2)} ${hit.record.content}`)).toEqual([
      "7.40 The Vega cluster outage started when disk DX117 failed.",
      "2.70 DX117 was shipped back after the outage.",
      // Re-pinned: the equal-score tail follows the content-hash tie-break, not insertion order.
      "2.70 Cluster alerts page the duty engineer.",
      "2.70 Cluster upgrades happen every first Monday.",
      "2.70 Outage reviews are due by Friday."
    ]);
    expect(hits.find((hit) => hit.association !== undefined)?.association?.terms).toEqual(["dx117", "the", "outag"]);
  });
});
