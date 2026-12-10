import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import type { MemorySelectionReply } from "./memory-selection.js";
import type { MemoryRetrievalPolicy } from "./types.js";

// Budget-first recall's widened window on the ANSWER path (answerFromRecalledEvidence) without
// selectionNoPad. After a successful selection the widened tail holds only ranked candidates
// OUTSIDE the selector's pool (never shown to it), never a pool candidate the selector left out.
// A failed selector or zero picks keeps the full ranked fallback to the widened limit. The legacy
// (non-answer) path is unchanged: it still fills the widened window from every unpicked ranked row.
const LIMIT = 10;
const PICK = 4;
const POOL = 6;
async function fixture() {
  const store = new InMemoryMemoryStore({ embedder: null, lexical: false });
  for (let i = 0; i < 12; i++) await store.put({ scope: "session", sessionId: "s", content: `orbit ledger note ${i}`, tags: [], importance: 0.5 });
  const query = { text: "orbit ledger", scopes: ["session" as const], sessionId: "s", limit: LIMIT };
  const ranked = await store.search({ ...query, limit: 12 });
  let calls = 0;
  let shown: number[] = [];
  const run = async (reply: MemorySelectionReply, retrieval: MemoryRetrievalPolicy) => {
    const rows = await store.search({ ...query, retrieval }, { selector: { select: async (request) => {
      calls += 1;
      shown = request.candidates.map((candidate) => ranked.findIndex((s) => s.record.content === candidate.content) + 1);
      return reply;
    } }, pickLimit: PICK });
    return { ids: rows.map((r) => ranked.findIndex((s) => s.record.id === r.record.id) + 1),
      fallback: rows[0]?.selection?.fallback };
  };
  return { run, calls: () => calls, shown: () => shown };
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const sorted = (ids: number[]) => [...ids].sort((a, b) => a - b);

describe("budgetFirstRecall widened tail on the answer path (selectionNoPad off)", () => {
  const answer: MemoryRetrievalPolicy = { answerTimeSelection: true, answerFromRecalledEvidence: true, selectionPool: POOL };
  const legacy: MemoryRetrievalPolicy = { answerTimeSelection: true, selectionPool: POOL };

  it("a successful selection never pads with a pool candidate the selector excluded", async () => {
    const f = await fixture();
    const served = await f.run({ text: "[m3] [m1]" }, answer);
    expect(f.calls()).toBe(1);
    expect(sorted(f.shown())).toEqual(range(1, POOL));
    expect(served.ids.slice(0, 2)).toEqual([3, 1]);
    expect(served.fallback).toBe("padded");
    // The seam's own fill within PICK (2, 4) stays; the excluded pool rows 5 and 6 never return.
    expect(served.ids).not.toContain(5);
    expect(served.ids).not.toContain(6);
    // Ranked candidates beyond the pool (never shown) may fill the widened window.
    expect(sorted(served.ids)).toEqual([1, 2, 3, 4, ...range(POOL + 1, LIMIT)]);
  });

  it("a full-pick selection adds only the beyond-pool tail", async () => {
    const f = await fixture();
    const served = await f.run({ text: "[m6] [m5] [m2] [m1]" }, answer);
    expect(served.fallback).toBe("none");
    expect(served.ids.slice(0, 4)).toEqual([6, 5, 2, 1]);
    expect(served.ids).not.toContain(3);
    expect(served.ids).not.toContain(4);
    expect(sorted(served.ids)).toEqual([1, 2, 5, 6, ...range(POOL + 1, LIMIT)]);
  });

  it("a failed selector keeps the full ranked fallback to the widened limit", async () => {
    const f = await fixture();
    expect(await f.run({ text: "[m3] [m1]", error: "provider_error" }, answer)).toMatchObject({ ids: range(1, LIMIT), fallback: "full" });
  });

  it("zero picks keeps the full ranked fallback to the widened limit", async () => {
    const f = await fixture();
    expect(await f.run({ text: "[not-in-pool]" }, answer)).toMatchObject({ ids: range(1, LIMIT), fallback: "full" });
    expect(await f.run({ text: "" }, answer)).toMatchObject({ ids: range(1, LIMIT), fallback: "full" });
  });

  it("legacy path unchanged: the widened tail still includes excluded pool candidates", async () => {
    const f = await fixture();
    const served = await f.run({ text: "[m3] [m1]" }, legacy);
    expect(served.ids.slice(0, 2)).toEqual([3, 1]);
    expect(served.ids).toHaveLength(LIMIT);
    expect(sorted(served.ids)).toEqual(range(1, LIMIT));
  });

  it("no-pad on the answer path is unchanged: only the named head", async () => {
    const f = await fixture();
    expect(await f.run({ text: "[m3] [m1]" }, { ...answer, selectionNoPad: true })).toMatchObject({ ids: [3, 1], fallback: "none" });
  });
});
