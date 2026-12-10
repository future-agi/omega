import { describe, expect, it } from "vitest";
import { buildContextPack, renderContextPack, type ContextPackOptions } from "./stores/memory.js";
import type { MemorySearchResult } from "./types.js";

// Budget-first admission composed with the session-grouped renderer: the pack it admits must fit the
// budget as rendered (session headers, speaker labels, regrouped rows), in both pack builders.
function turn(id: string, turnIndex: number, sessionId: string, content: string): MemorySearchResult {
  return {
    record: {
      id, scope: "user", ownerId: "u", content, tags: [],
      createdAt: "2024-01-01T00:00:00.000Z", updatedAt: "2024-01-01T00:00:00.000Z",
      metadata: { source: { conversationId: "c", sessionId, turnIndex, role: "user", speaker: "Ann", timestamp: `2024-01-0${turnIndex + 1}T00:00:00Z` } }
    },
    score: 0.5,
    reason: "x"
  } as MemorySearchResult;
}

const fact: MemorySearchResult = {
  record: { id: "c", scope: "user", ownerId: "u", content: "a fact thing", tags: [], metadata: {}, createdAt: "2024-01-01T00:00:00.000Z", updatedAt: "2024-01-01T00:00:00.000Z" },
  score: 0.5,
  reason: "x"
} as MemorySearchResult;

const rows = [turn("a", 0, "s1", "hello there one two"), turn("b", 1, "s2", "more text here please"), fact, turn("d", 2, "s1", "another turn about stuff and things")];

describe("budgetFirstRecall with sessionGroupedContext", () => {
  for (const evidence of [false, true]) {
    it(`${evidence ? "evidence" : "legacy"} pack never renders over the budget and reports its rendered size`, () => {
      let admittedSome = false;
      for (let tokenBudget = 1; tokenBudget < 400; tokenBudget++) {
        const options = { tokenBudget, budgetFirstRecall: true, sessionGroupedContext: true, ...(evidence ? { answerFromRecalledEvidence: true } : {}) } as ContextPackOptions;
        const pack = buildContextPack(rows, options);
        // An evidence context's omitted-memories notice is outside the budget, so its reported size is the render without it.
        const rendered = Math.ceil(renderContextPack(evidence ? { ...pack, omitted: 0 } : pack).length / 4);
        expect(pack.totalEstimatedTokens, `budget ${tokenBudget}`).toBe(rendered);
        expect(rendered, `budget ${tokenBudget}`).toBeLessThanOrEqual(tokenBudget);
        if (pack.entries.length > 0) admittedSome = true;
      }
      expect(admittedSome).toBe(true);
    });
  }
});
