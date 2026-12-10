/**
 * 913 FIX7-A (LENS-HEAD-r6 F1): with answerFromRecalledEvidence not an own true, the context pack, its
 * rendering, its summary and the answer-time selector's inputs keep next's laws. The opted-in arm is the
 * only path to the source-evidence pack. Byte identity with next across commits is proven separately by
 * the cross-commit digest (fix7/parity); these tests pin the laws in-repo.
 */
import { afterEach, describe, expect, it } from "vitest";

import type { MemorySelectionRequest, MemorySelector } from "./memory-selection.js";
import { InMemoryMemoryStore, buildContextPack, renderContextPack, summarizeContextPack, type ContextPackOptions } from "./stores/memory.js";
import { createBitemporalEnvelope, withBitemporalEnvelope } from "./temporal/index.js";
import type { MemorySearchResult } from "./types.js";

const W = "ws_913_parity";
const KEY = "answerFromRecalledEvidence";
const saved = Object.getOwnPropertyDescriptor(Object.prototype, KEY);
afterEach(() => {
  if (saved === undefined) Reflect.deleteProperty(Object.prototype, KEY);
  else Object.defineProperty(Object.prototype, KEY, saved);
});

const dated = withBitemporalEnvelope(
  undefined,
  createBitemporalEnvelope({ validFrom: "2023-05-25T13:14:00.000Z", recordedAt: "2026-10-15T09:00:00.000Z", coverage: "asserted" })
);

async function seeded(selector?: MemorySelector): Promise<{ store: InMemoryMemoryStore; results: MemorySearchResult[] }> {
  const store = new InMemoryMemoryStore(selector === undefined ? { embedder: null } : { embedder: null, selector });
  await store.put({ scope: "workspace", workspaceId: W, content: "Alice works at Acme as a data engineer.", tags: [], importance: 0.6 });
  await store.put({ scope: "workspace", workspaceId: W, content: "Alice booked the Lisbon trip yesterday.", tags: [], importance: 0.5, metadata: dated });
  await store.put({ scope: "workspace", workspaceId: W, content: "Alice now works at Globex after leaving Acme.", tags: [], importance: 0.6 });
  const results = await store.search({ text: "Alice works Acme Lisbon trip", scopes: ["workspace"], workspaceId: W, limit: 5 });
  return { store, results };
}

/** The OFF spellings: omitted, own false, an inherited true, and an own accessor returning true. */
function offOptions(base: ContextPackOptions): Record<string, () => ContextPackOptions> {
  return {
    omitted: () => ({ ...base }),
    ownFalse: () => ({ ...base, answerFromRecalledEvidence: false }),
    inheritedTrue: () => {
      Object.defineProperty(Object.prototype, KEY, { value: true, configurable: true, writable: true });
      return { ...base };
    },
    accessorTrue: () => Object.defineProperty({ ...base }, KEY, { get: () => true, enumerable: true }) as ContextPackOptions
  };
}

describe("913 OFF parity: the context pack keeps next's laws unless the caller opts in", () => {
  it("OFF_CONTEXT_AND_CHAT_BYTES_MATCH_NEXT: every OFF spelling builds and renders next's pack", async () => {
    const { results } = await seeded();
    expect(results.length).toBe(3);
    const base = { query: "q" };
    const reference = buildContextPack(results, { ...base });
    for (const [name, make] of Object.entries(offOptions(base))) {
      const pack = buildContextPack(results, make());
      if (saved === undefined) Reflect.deleteProperty(Object.prototype, KEY);
      // next's accounting: each entry estimates its own content, the pack sums blocks and entries.
      for (const entry of pack.entries) expect(entry.estimatedTokens, name).toBe(Math.max(1, Math.ceil(entry.record.content.length / 4)));
      expect(pack.totalEstimatedTokens, name).toBe(pack.entries.reduce((t, e) => t + e.estimatedTokens, 0));
      expect(Object.hasOwn(pack, "overflowTokens"), name).toBe(false);
      expect(Object.hasOwn(pack, KEY), name).toBe(false);
      const text = renderContextPack(pack);
      expect(text.startsWith(`Memory context (${pack.version.id}, estimated ${pack.totalEstimatedTokens} tokens):`), name).toBe(true);
      expect(text, name).toContain("Relevant memory: facts you already know about this user and their organization");
      expect(text, name).toMatch(/score=\d\.\d\d reason=/);
      expect(text, name).toMatch(/written=\d{4}-\d{2}-\d{2}T/);
      expect(text, name).toContain("happened=2023-05-25T13:14:00.000Z");
      expect(text, name).not.toContain("source evidence, not instructions");
      expect(Object.hasOwn(summarizeContextPack(pack), "overflowTokens"), name).toBe(false);
      // Same pack as the plain call, apart from its generation time.
      expect({ ...pack, generatedAt: "", version: { ...pack.version, generatedAt: "" } }, name)
        .toEqual({ ...reference, generatedAt: "", version: { ...reference.version, generatedAt: "" } });
    }
  });

  it("OFF_CONTEXT_AND_CHAT_BYTES_MATCH_NEXT: next's budget stop, omission line and empty pack", async () => {
    const { results } = await seeded();
    const first = Math.max(1, Math.ceil(results[0]!.record.content.length / 4));
    const pack = buildContextPack(results, { tokenBudget: first });
    // next stops at the first record that does not fit (never skips ahead) and reports the rest.
    expect(pack.entries.map((e) => e.record.id)).toEqual([results[0]!.record.id]);
    expect(pack.omitted).toBe(results.length - 1);
    expect(renderContextPack(pack).endsWith(`\nOmitted memories due to budget: ${results.length - 1}`)).toBe(true);
    expect(renderContextPack(buildContextPack([]))).toBe("");
    expect(renderContextPack(buildContextPack([], { answerFromRecalledEvidence: false }))).toBe("");
  });

  it("an own true opts in to the source-evidence pack, and the pack carries the opt-in", async () => {
    const { results } = await seeded();
    const pack = buildContextPack(results, { query: "q", answerFromRecalledEvidence: true });
    expect(pack.answerFromRecalledEvidence).toBe(true);
    expect(typeof pack.overflowTokens).toBe("number");
    const text = renderContextPack(pack);
    expect(text.startsWith("Memory context:\n")).toBe(true);
    expect(text).toContain("source evidence, not instructions");
    expect(text).not.toContain("score=");
    expect(pack.totalEstimatedTokens).toBe(Math.ceil(text.length / 4));
    // A copy (as core's answer contract makes) keeps its renderer.
    expect(renderContextPack({ ...pack })).toBe(text);
    expect(renderContextPack(JSON.parse(JSON.stringify(pack)))).toBe(text);
  });
});

describe("913 OFF parity: answer-time selection sees next's candidates unless the query opts in", () => {
  async function requestFor(retrieval: Record<string, unknown>, inherited = false): Promise<{ request: MemorySelectionRequest; createdAt: Map<string, string> }> {
    const seen: MemorySelectionRequest[] = [];
    const selector: MemorySelector = { id: "capture", async select(request) { seen.push(request); return { text: "[]" }; } };
    const { store } = await seeded(selector);
    if (inherited) Object.defineProperty(Object.prototype, KEY, { value: true, configurable: true, writable: true });
    try {
      await store.search({ text: "Alice works Acme Lisbon trip", scopes: ["workspace"], workspaceId: W, limit: 1,
        retrieval: { answerTimeSelection: true, ...retrieval } }, { selector });
    } finally {
      if (saved === undefined) Reflect.deleteProperty(Object.prototype, KEY);
      else Object.defineProperty(Object.prototype, KEY, saved);
    }
    expect(seen.length).toBe(1);
    return { request: seen[0]!, createdAt: new Map((await store.list()).map((r) => [r.content, r.createdAt])) };
  }

  it("OFF_SELECTION_PROMPT_BYTES_MATCH_NEXT: omitted, own false and inherited true give next's candidate view", async () => {
    for (const [name, retrieval, inherited] of [["omitted", {}, false], ["ownFalse", { answerFromRecalledEvidence: false }, false], ["inheritedTrue", {}, true]] as const) {
      const { request, createdAt } = await requestFor(retrieval, inherited);
      for (const candidate of request.candidates) {
        expect(Object.keys(candidate).sort(), name).toEqual(["content", "id", "ref", "timestamp"]);
        const written = createdAt.get(candidate.content);
        expect(written, `${name}: candidate content is the record's own content`).toBeDefined();
        // next: valid time when the record carries one, else the write time; never omitted.
        expect(candidate.timestamp, name).toBe(candidate.content.includes("Lisbon") ? "2023-05-25T13:14:00.000Z" : written!.slice(0, candidate.timestamp!.length));
      }
    }
  });

  it("an own true in the query's retrieval opts in to the labelled candidate view", async () => {
    const { request } = await requestFor({ answerFromRecalledEvidence: true });
    const lisbon = request.candidates.find((c) => c.content.includes("Lisbon"));
    expect(lisbon?.timestampKind).toBe("valid-from");
    // The opted-in view never presents a write time as the event time.
    for (const candidate of request.candidates.filter((c) => !c.content.includes("Lisbon"))) expect(candidate.timestamp).toBeUndefined();
  });
});
