import { describe, expect, it } from "vitest";
import { InMemoryMemoryStore, searchMemoryRecords } from "./stores/memory.js";
import { fuseAggregateExpansion } from "./rank/aggregate-expansion.js";
import * as aggregateExpansionRank from "./rank/aggregate-expansion.js";
import { aggregateExpansionWindow } from "./rank/aggregate-expansion.js";
import type { MemoryQuery, MemorySearchResult } from "./types.js";

// Five sessions each hold one museum visit, plainly worded; eight other records carry the counting frame words
// ("how many", "different", "across my", "in total") and so outrank them for a counting question.
const MUSEUMS = ["the Louvre in Paris", "the Prado in Madrid", "the Uffizi in Florence", "the Met in New York", "the Tate Modern in London"];
const FRAMES = [
  "How many different years did I count across my life? A different one each time.",
  "I wonder how many different things I did across my life in total.",
  "Across my years I count many different days, how many in total?",
  "How many different books did I read in total across my summers?",
  "How many different friends did I meet across my summers in total?",
  "Different weeks across my life, how many did I plan in total?",
  "How many different cities did I live in across my life in total?",
  "In total how many different meals did I eat across my summers?"
];
const COUNT = "How many different museums did I visit across my trips?";

async function seeded(options: object = {}): Promise<InMemoryMemoryStore> {
  const store = new InMemoryMemoryStore({ selector: null, ...options } as never);
  for (const [index, museum] of MUSEUMS.entries()) {
    await store.put({ scope: "workspace", workspaceId: "w", content: `One of the museums I went to was ${museum}, number ${index}.`, tags: [], importance: 0.5, sessionId: `s${index}` } as never);
  }
  for (const frame of FRAMES) await store.put({ scope: "workspace", workspaceId: "w", content: frame, tags: [], importance: 0.5 } as never);
  return store;
}
const query = (text: string, retrieval?: object): MemoryQuery => ({ scopes: ["workspace"], workspaceId: "w", text, limit: 5, ...(retrieval === undefined ? {} : { retrieval }) } as never);
const museumsIn = (results: readonly MemorySearchResult[]): number => results.filter((result) => result.record.content.includes("museums I went to")).length;
const expansionOf = (result: MemorySearchResult | undefined): { query: string; added: readonly string[] } | undefined => (result as { aggregateExpansion?: { query: string; added: readonly string[] } } | undefined)?.aggregateExpansion;

describe("aggregateExpansion: a counting question gets a second query without the counting frame", () => {
  it("(a) OFF misses museum sessions; ON holds all five in the top five and says what it added", async () => {
    const store = await seeded();
    const off = await store.search(query(COUNT));
    expect(museumsIn(off)).toBeLessThanOrEqual(3);
    const on = await store.search(query(COUNT, { aggregateExpansion: true }));
    expect(on).toHaveLength(5);
    expect(museumsIn(on)).toBe(5);
    const report = expansionOf(on[0]);
    expect(report?.query).toMatch(/museums/);
    expect(report?.query).not.toMatch(/how many|different|across/);
    expect(report?.added.length).toBeGreaterThanOrEqual(2);
    const offIds = new Set(off.map((result) => result.record.id));
    expect(report?.added.every((id) => !offIds.has(id))).toBe(true);
  });

  it("(b) a question that does not route aggregate gets the OFF result and no report", async () => {
    const store = await seeded();
    const text = "When did I go to the Louvre?";
    const off = await store.search(query(text)), on = await store.search(query(text, { aggregateExpansion: true }));
    expect(on.map((result) => result.record.id)).toEqual(off.map((result) => result.record.id));
    expect(on.every((result) => expansionOf(result) === undefined)).toBe(true);
  });

  it("(c) a question that is only the counting frame has no second query: OFF result, no report", async () => {
    const store = await seeded();
    const text = "How many in total?";
    const off = await store.search(query(text)), on = await store.search(query(text, { aggregateExpansion: true }));
    expect(on.map((result) => result.record.id)).toEqual(off.map((result) => result.record.id));
    expect(on.every((result) => expansionOf(result) === undefined)).toBe(true);
  });

  it("(d) false, inherited and accessor values give the OFF result and the getter never runs", async () => {
    const store = await seeded();
    const off = (await store.search(query(COUNT))).map((result) => result.record.id);
    let reads = 0;
    const accessor = Object.defineProperty({}, "aggregateExpansion", { enumerable: true, get: () => { reads += 1; return true; } });
    const inherited = Object.create({ aggregateExpansion: true });
    for (const retrieval of [{ aggregateExpansion: false }, inherited, accessor]) {
      const results = await store.search(query(COUNT, retrieval));
      expect(results.map((result) => result.record.id)).toEqual(off);
      expect(results.every((result) => expansionOf(result) === undefined)).toBe(true);
    }
    expect(reads).toBe(0);
  });
});

const turn = (turnIndex: number) => ({ source: { conversationId: "c", sessionId: "cs", turnIndex } });
const inGroups = (results: readonly MemorySearchResult[]): boolean => results.every((result) => (result.dialogueGroup?.recordIds ?? [result.record.id]).every((id) => results.some((other) => other.record.id === id)));

describe("aggregateExpansion r2: the caller's limit and the dialogue-group cut", () => {
  it("(e) the exported searchMemoryRecords keeps a pair at limit 2 that OFF guarantees (callerLimit falls back to the query limit)", () => {
    const rec = (id: string, content: string) => ({ id, content, scope: "workspace", workspaceId: "w", tags: [], importance: 0.5, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" }) as never;
    const records = [...Array.from({ length: 14 }, (_, i) => rec(`q${i}`, `Ada starting pottery. Ada starting pottery number ${i}.`)), rec("c1", "Ada joining choir.")];
    const text = "How long between Ada starting pottery and joining choir?";
    const base = { scopes: ["workspace"], workspaceId: "w", text, limit: 2 };
    const retrieval = { mode: "hybrid", answerFromRecalledEvidence: true, predicatePairRecall: true, strategy: "aggregate" };
    const off = searchMemoryRecords(records, { ...base, retrieval } as never).map((result) => result.record.id);
    const on = searchMemoryRecords(records, { ...base, retrieval: { ...retrieval, aggregateExpansion: true } } as never).map((result) => result.record.id);
    expect(off).toContain("c1");
    expect(on).toEqual(off);
  });

  it("(f) fuseAggregateExpansion never serves half a dialogue group at its cut", () => {
    const at = (id: string, group?: string[]): MemorySearchResult => ({ record: { id, content: id }, score: 1, ...(group === undefined ? {} : { dialogueGroup: { anchorId: group[0]!, recordIds: group } }) }) as never;
    const ask = at("ask", ["ask", "reply"]), reply = at("reply", ["ask", "reply"]);
    const first = [at("a"), at("b"), ask, reply, at("c")], second = [at("a"), at("b"), ask, reply, at("c")];
    const fused = fuseAggregateExpansion(first, second, 3, "x");
    expect(inGroups(fused)).toBe(true);
    expect(fused.map((result) => result.record.id)).toEqual(["a", "b", "c"]);
  });

  it("(g) the public search with reply promotion on never splits a question/reply pair at the fusion cut and fills the limit", async () => {
    const store = new InMemoryMemoryStore({ selector: null } as never);
    const put = (content: string, metadata?: object) => store.put({ scope: "workspace", workspaceId: "w", content, tags: [], importance: 0.5, ...(metadata === undefined ? {} : { metadata }) } as never);
    await put("Visitor: Were any museums worth it?", turn(0));
    await put("Guide: The Louvre, the Prado, the Uffizi and the Tate.", turn(1));
    for (const museum of MUSEUMS.slice(0, 4)) await put(`One of the museums I went to was ${museum}.`);
    for (const frame of FRAMES.slice(0, 3)) await put(frame);
    const retrieval = { mode: "hybrid", answerFromRecalledEvidence: true, replyPromotion: true };
    const on = await store.search({ scopes: ["workspace"], workspaceId: "w", text: COUNT, limit: 3, retrieval: { ...retrieval, aggregateExpansion: true } } as never);
    expect(inGroups(on)).toBe(true);
    expect(on).toHaveLength(3);
  });
});

describe("aggregateExpansion window bound", () => {
  it("(h) aggregateExpansionWindow bounds the deeper window", () => {
    const window = (aggregateExpansionRank as unknown as { aggregateExpansionWindow?: (limit: number) => number }).aggregateExpansionWindow;
    expect(typeof window).toBe("function");
    const pairs: Array<[number, number]> = [[1, 20], [5, 20], [10, 40], [50, 200], [51, 200], [100, 200], [300, 300]];
    expect(pairs.map(([limit]) => window?.(limit))).toEqual(pairs.map(([, expected]) => expected));
  });
});

describe("aggregateExpansion window control", () => {
  it("aggregateExpansionWindow equals Math.max(20, limit * 4) for limit <= 50", () => {
    for (let limit = 1; limit <= 50; limit += 1) expect(aggregateExpansionWindow(limit)).toBe(Math.max(20, limit * 4));
  });
});
