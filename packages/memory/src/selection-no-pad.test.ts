import { expect, it, vi } from "vitest";
import { InMemoryMemoryStore } from "./stores/memory.js";
import { planMemoryRetrieval } from "./strategy/plan.js";
import { selectMemoryCandidates, withMemoryAnswerTimeSelection, type MemorySelectionReply } from "./memory-selection.js";
import type { MemoryRetrievalPolicy } from "./types.js";

const enabled = { answerTimeSelection: true, selectionNoPad: true };
async function fixture() {
  const store = new InMemoryMemoryStore({ embedder: null, lexical: false });
  for (let i = 0; i < 6; i++) await store.put({ scope: "session", sessionId: "s", content: `orbit ledger note ${i}`, tags: [], importance: 0.5 });
  const query = { text: "orbit ledger", scopes: ["session" as const], sessionId: "s", limit: 4 };
  const ranked = await store.search({ ...query, limit: 6 });
  const run = async (reply: MemorySelectionReply, retrieval: MemoryRetrievalPolicy = enabled) => {
    const rows = await store.search({ ...query, retrieval }, { selector: { select: async () => reply } });
    return { ids: rows.map(r => ranked.findIndex(s => s.record.id === r.record.id) + 1),
      evidence: rows.map(r => r.selection), fallback: rows[0]?.selection?.fallback, padded: rows[0]?.selection?.padded };
  };
  return run;
}

it("ON_NAMED_ONLY_NO_PAD", async () => {
  const run = await fixture();
  for (const retrieval of [enabled, { ...enabled, answerFromRecalledEvidence: true }]) {
    expect(await run({ text: "[m6] [m1] [unknown] [m6]" }, retrieval)).toMatchObject({ ids: [6, 1], fallback: "none", padded: 0 });
  }
});

it("ON_HEAD_FLOOR_KEPT", async () => {
  const run = await fixture();
  expect(await run({ text: "[m6]" })).toMatchObject({ ids: [6, 1], fallback: "padded", padded: 1 });
});

it("ON_FAILED_SELECTOR_STILL_FULL", async () => {
  const run = await fixture();
  // The same non-empty reply is usable on success and ignored on error.
  expect(await run({ text: "[m1]", error: "provider_error" })).toMatchObject({ ids: [1, 2, 3, 4], fallback: "full", padded: 4 });
  expect(await run({ text: "[m1]" })).toMatchObject({ ids: [1], fallback: "none", padded: 0 });
});

it("ON_ZERO_NAMED_STILL_FULL", async () => {
  const run = await fixture();
  expect(await run({ text: "[not-in-pool]" })).toMatchObject({ ids: [1, 2, 3, 4], fallback: "full", padded: 4 });
  expect(await run({ text: "[not-in-pool] [m1]" })).toMatchObject({ ids: [1], fallback: "none", padded: 0 });
});

it("OFF_BYTE_IDENTICAL", async () => {
  const run = await fixture();
  const reply = { text: "[m2]" };
  const base = { answerTimeSelection: true };
  const getter = vi.fn(() => true);
  const control = await run(reply, base);
  expect(control).toMatchObject({ ids: [2, 1, 3, 4], fallback: "padded", padded: 3 });
  for (const retrieval of [{ ...base, selectionNoPad: false }, Object.assign(Object.create({ selectionNoPad: true }), base),
    Object.defineProperty({ ...base }, "selectionNoPad", { get: getter, enumerable: true })]) {
    expect(JSON.stringify(await run(reply, retrieval))).toBe(JSON.stringify(control));
  }
  expect(getter).not.toHaveBeenCalled();
  const own = Object.defineProperty({ ...base }, "selectionNoPad", { value: true });
  expect((await run(reply, own)).ids).toEqual([2, 1]);
});

it("PLANNER_DOES_NOT_LAUNDER", () => {
  const getter = vi.fn(() => true);
  const plan = (policy: MemoryRetrievalPolicy) => planMemoryRetrieval("orbit ledger", policy, "auto").policy;
  const accessor = Object.defineProperty({ answerTimeSelection: true }, "selectionNoPad", { enumerable: true, get: getter });
  const hidden = Object.defineProperty({ answerTimeSelection: true }, "selectionNoPad", { value: true });
  for (const copy of [plan, (p: MemoryRetrievalPolicy) => withMemoryAnswerTimeSelection(p, true)]) {
    expect(copy(accessor)).not.toHaveProperty("selectionNoPad");
    expect(getter).not.toHaveBeenCalled();
    expect(copy(enabled)).toMatchObject(enabled);
    expect(copy(hidden)).toMatchObject(enabled);
  }
});

it("ON_GROUPED_NO_ADMITTED_PICK_USES_RANKED_FALLBACK", async () => {
  // Dialogue groups have at most three members. At limit two, the named triple cannot fit.
  const group = ["m3", "m4", "m5"];
  const rows = ["m1", "m2", ...group].map(id => ({ id, row: id,
    candidate: { id, content: id, ...(group.includes(id) ? { supportIds: group } : {}) } }));
  const selected = await selectMemoryCandidates({ select: async () => ({ text: "[m4]" }) },
    { query: "orbit", limit: 2 }, rows, (id, evidence) => `${id}:${evidence.fallback}:${evidence.named}:${evidence.padded}`,
    { pad: false, live: () => true });
  expect(selected).toEqual(["m1:full:1:2", "m2:full:1:2"]);
});

it("ON_GROUPED_SELECTION_KEEPS_WHOLE_NAMED_UNIT_WITHOUT_FILLERS", async () => {
  const rows = ["m1", "m2", "m3", "m4", "m5", "m6"].map(id => ({ id, row: id,
    candidate: { id, content: id, ...(id === "m5" || id === "m6" ? { supportIds: ["m5", "m6"] } : {}) } }));
  const options = { pad: false, live: () => true };
  const selected = await selectMemoryCandidates({ select: async () => ({ text: "[m6]" }) }, { query: "orbit", limit: 4 }, rows, row => row, options);
  expect(selected).toEqual(["m5", "m6", "m1"]);
});
