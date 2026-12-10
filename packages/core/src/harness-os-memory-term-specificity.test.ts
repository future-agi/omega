/**
 * The IDF term-specificity model: its arithmetic, its tenant boundary, and the NEGATIVE result that
 * keeps it off by default.
 *
 * The last describe block is the important one. It pins the reason the held-out supersession item is
 * still 0/2 — not as a note in a document that can drift from the code, but as an executable
 * statement about the two records: they match the SAME tokens, so their term mass is identical and no
 * function of matched-term document frequency can order them. If someone later changes the item, the
 * corpus, or the weighting, this test says which of the three moved.
 */

import { describe, expect, it } from "vitest";

import {
  DEFAULT_MEMORY_TERM_SPECIFICITY,
  buildMemoryTermSpecificity
} from "./harness-os-memory-lexical.js";
import { InMemoryMemoryStore } from "@omega/memory/stores";

const tokens = (text: string): Set<string> =>
  new Set(text.toLowerCase().split(/[^a-z0-9_]+/g).filter((token) => token.length > 0));

describe("the weight is earned from the corpus and has no free parameter", () => {
  it("scores a term in exactly one document at 1, so it degrades to the flat law", () => {
    const model = buildMemoryTermSpecificity([tokens("alpha"), tokens("beta"), tokens("gamma")]);
    expect(model.weight("alpha")).toBeCloseTo(1, 12);
    expect(model.corpusSize).toBe(3);
  });

  it("is monotone decreasing in document frequency", () => {
    const model = buildMemoryTermSpecificity([
      tokens("rare common"),
      tokens("common"),
      tokens("common"),
      tokens("common")
    ]);
    expect(model.weight("rare")).toBeGreaterThan(model.weight("common"));
    expect(model.weight("common")).toBeGreaterThan(0);
    expect(model.weight("rare")).toBeLessThanOrEqual(1);
  });

  it("gives an unseen term the maximum weight rather than a divide-by-zero", () => {
    const model = buildMemoryTermSpecificity([tokens("alpha")]);
    expect(model.weight("never-written")).toBe(1);
  });

  it("reproduces the flat count exactly on an empty corpus", () => {
    const model = buildMemoryTermSpecificity([]);
    expect(model.mass(["a", "b", "c"])).toBe(3);
  });

  it("counts DOCUMENTS, not occurrences", () => {
    const repeated = buildMemoryTermSpecificity([tokens("x x x x x"), tokens("y")]);
    const once = buildMemoryTermSpecificity([tokens("x"), tokens("y")]);
    expect(repeated.weight("x")).toBe(once.weight("x"));
  });
});

describe("the statistics are a tenant boundary, not a convenience", () => {
  it("a neighbouring tenant's corpus cannot move this tenant's term weights", async () => {
    // Same query, same records for tenant A, wildly different neighbour. If `df` were computed over
    // the STORE rather than the admitted set, B's 40 copies of "quarterly" would deflate A's weight
    // for it and re-rank A's results with no cross-tenant read anywhere.
    async function scoresFor(withNeighbour: boolean): Promise<number[]> {
      const store = new InMemoryMemoryStore();
      for (const content of [
        "quarterly revenue for the Helios line came in at 4.1m",
        "the office coffee machine is quarterly serviced"
      ]) {
        await store.put({ scope: "workspace", workspaceId: "tenant-a", content, tags: [], importance: 0.5 });
      }
      if (withNeighbour) {
        for (let i = 0; i < 40; i += 1) {
          await store.put({
            scope: "workspace",
            workspaceId: "tenant-b",
            content: `quarterly quarterly quarterly note ${i}`,
            tags: [],
            importance: 0.5
          });
        }
      }
      const results = await store.search({
        scopes: ["workspace"],
        workspaceId: "tenant-a",
        text: "quarterly revenue",
        limit: 10,
        retrieval: { mode: "hybrid", termSpecificity: true }
      });
      return results.map((result) => result.score);
    }
    expect(await scoresFor(true)).toStrictEqual(await scoresFor(false));
  });
});

describe("the negative result this model exists to record", () => {
  const SUPERSEDED = "The approval limit for a team lead is 5,000 USD.";
  const CURRENT = "As of 15 January 2026 the approval limit for a team lead changed to 12,000 USD.";
  const FREEZE_OLD = "Deployment freezes start on the 20th of each month.";
  const FREEZE_NEW =
    "From February 2026 deployment freezes start on the 25th of each month, replacing the earlier rule.";

  /** A stand-in corpus with the shape of `omega-mem-holdout-v1`: the four policy records plus filler. */
  function corpus(): Set<string>[] {
    return [
      tokens(SUPERSEDED),
      tokens(CURRENT),
      tokens(FREEZE_OLD),
      tokens(FREEZE_NEW),
      ...Array.from({ length: 30 }, (_, i) => tokens(`AVOID: file_list failed with permission denied ${i}`))
    ];
  }

  it("cannot separate two records that matched the SAME tokens — sup-2, exactly", () => {
    const model = buildMemoryTermSpecificity(corpus());
    const query = tokens("When does the deployment freeze begin?");
    const matched = (text: string): string[] => [...query].filter((token) => tokens(text).has(token));
    expect(matched(FREEZE_OLD)).toStrictEqual(matched(FREEZE_NEW));
    expect(model.mass(matched(FREEZE_NEW))).toBe(model.mass(matched(FREEZE_OLD)));
  });

  it("narrows the superseded record's lead on sup-1 without crossing zero", () => {
    const model = buildMemoryTermSpecificity(corpus());
    const query = tokens("What is the approval limit for a team lead today?");
    const matched = (text: string): string[] => [...query].filter((token) => tokens(text).has(token));
    const flatLead = matched(SUPERSEDED).length - matched(CURRENT).length;
    const massLead = model.mass(matched(SUPERSEDED)) - model.mass(matched(CURRENT));
    expect(flatLead).toBe(1);
    expect(massLead).toBeGreaterThan(0);
    expect(massLead).toBeLessThan(flatLead);
  });

  it("ships OFF, and the constant says so", () => {
    expect(DEFAULT_MEMORY_TERM_SPECIFICITY).toBe(false);
  });
});
