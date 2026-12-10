import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import type { MemorySelectionReply } from "./memory-selection.js";
import type { MemoryRetrievalPolicy } from "./types.js";

// selectionNoPad composed with budget-first recall's widened window (a host `pickLimit` below the
// query's limit). No-pad wins over widened filler on a successful selection; a failed selector or a
// reply naming nothing keeps the full ranked fallback, up to the budget-first (widened) limit.
const LIMIT = 10;
const PICK = 4;
async function fixture() {
  const store = new InMemoryMemoryStore({ embedder: null, lexical: false });
  for (let i = 0; i < 12; i++) await store.put({ scope: "session", sessionId: "s", content: `orbit ledger note ${i}`, tags: [], importance: 0.5 });
  const query = { text: "orbit ledger", scopes: ["session" as const], sessionId: "s", limit: LIMIT };
  const ranked = await store.search({ ...query, limit: 12 });
  return async (reply: MemorySelectionReply, retrieval: MemoryRetrievalPolicy) => {
    const rows = await store.search({ ...query, retrieval }, { selector: { select: async () => reply }, pickLimit: PICK });
    return { ids: rows.map((r) => ranked.findIndex((s) => s.record.id === r.record.id) + 1),
      fallback: rows[0]?.selection?.fallback };
  };
}

const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

describe("budgetFirstRecall widened window with selectionNoPad", () => {
  for (const evidence of [false, true]) {
    const path = evidence ? "evidence" : "legacy";
    const base: MemoryRetrievalPolicy = { answerTimeSelection: true, ...(evidence ? { answerFromRecalledEvidence: true } : {}) };
    const noPad: MemoryRetrievalPolicy = { ...base, selectionNoPad: true };

    it(`${path}: a successful selector serves only the named head, no widened filler`, async () => {
      const run = await fixture();
      const served = await run({ text: "[m3] [m1]" }, noPad);
      expect(served).toMatchObject({ ids: [3, 1], fallback: "none" });
      // The head floor still applies to a sparse no-pad reply.
      expect(await run({ text: "[m3]" }, noPad)).toMatchObject({ ids: [3, 1], fallback: "padded" });
    });

    it(`${path}: without no-pad the same reply ${evidence ? "pads only from candidates the selector never saw" : "keeps the widened ranked tail"}`, async () => {
      const run = await fixture();
      const served = await run({ text: "[m3] [m1]" }, base);
      expect(served.ids.slice(0, 2)).toEqual([3, 1]);
      if (evidence) {
        // The whole fixture fits the default pool: every unpicked row was shown and left out, so
        // the answer path serves only the picks (plus the selector seam's own in-pool fill).
        expect([...served.ids].sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
      } else {
        expect(served.ids).toHaveLength(LIMIT);
        expect([...served.ids].sort((a, b) => a - b)).toEqual(range(LIMIT));
      }
    });

    it(`${path}: a failed selector gives the full ranked fallback within the budget-first limit`, async () => {
      const run = await fixture();
      expect(await run({ text: "[m3] [m1]", error: "provider_error" }, noPad)).toMatchObject({ ids: range(LIMIT), fallback: "full" });
    });

    it(`${path}: zero picks gives the full ranked fallback within the budget-first limit`, async () => {
      const run = await fixture();
      expect(await run({ text: "[not-in-pool]" }, noPad)).toMatchObject({ ids: range(LIMIT), fallback: "full" });
      expect(await run({ text: "" }, noPad)).toMatchObject({ ids: range(LIMIT), fallback: "full" });
    });
  }

  it("a polluted Object.prototype.selection never stands in for real selection evidence", async () => {
    const run = await fixture();
    const proto = Object.prototype as { selection?: unknown };
    proto.selection = { fallback: "none" };
    try {
      // The pool fits the pick window, so no selector call runs and the rows carry no own evidence.
      const served = await run({ text: "[m1]" }, { answerTimeSelection: true, selectionNoPad: true, selectionPool: 3 });
      expect(served.ids).toEqual(range(LIMIT));
    } finally { delete proto.selection; }
  });
});
