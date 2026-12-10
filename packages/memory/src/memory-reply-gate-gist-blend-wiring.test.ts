import { describe, expect, it, vi } from "vitest";
import { searchMemoryRecords } from "./stores/memory.js";
import type { MemoryEmbeddingSearchOptions } from "./embedding.js";
import type { MemoryGistSearchOptions } from "./memory-gist.js";
import type { MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult } from "./types.js";

// Deterministic scorer integration, not provider evidence. No helper mocks or model calls.
const now = "2026-01-01T00:00:00.000Z";
const record = (id: string, content: string, importance = 0): MemoryRecord => ({
  id, content, importance, scope: "workspace", workspaceId: "w", sessionId: "s",
  tags: [], createdAt: now, updatedAt: now
});
const ids = (rows: readonly MemorySearchResult[]) => rows.map((row) => row.record.id);
const base: MemoryRetrievalPolicy = { strategy: "off", includeDiagnostics: true, rankResolution: false };
const query = (text: string, retrieval: MemoryRetrievalPolicy, limit = 3): MemoryQuery =>
  ({ text, retrieval, limit, now, scopes: ["workspace"], workspaceId: "w", sessionId: "s" });
const vector = (cosine: number) => [cosine, Math.sqrt(1 - cosine * cosine)];
const replyRecords = [
  record("q", "Ari: Where is the zephyr observatory?"), record("r", "Bo: Near the coast."),
  record("a", "Calendar ready."), record("b", "Dinner at seven."),
  ...["c", "d", "e", "f"].map((id) => record(id, "Train timetable."))
];
const replyEmbedding: MemoryEmbeddingSearchOptions = {
  queryEmbedding: [1, 0], weight: 10,
  recordEmbeddings: new Map(replyRecords.map((row) => [row.id, vector(
    ({ q: 1, a: 0.9, b: 0.8, r: 0.1 } as Record<string, number>)[row.id] ?? 0.05)]))
};
const replySearch = (retrieval: MemoryRetrievalPolicy, text = "zephyr observatory", records = replyRecords, limit = 3) =>
  searchMemoryRecords(records, query(text, retrieval, limit), replyEmbedding);
const gistRecords = [record("head", "shared head", 1), record("second", "shared second", 0.8),
  record("third", "shared third", 0.6), record("tail", "shared: I did not visit the coast.", 0.3)];
const gist: MemoryGistSearchOptions = { queryEmbedding: [1, 0], gistEmbeddings: new Map([
  ["head", [0, 1]], ["second", [0, 1]], ["third", [0, 1]], ["tail", [1, 0]]
]) };
const gistSearch = (retrieval: MemoryRetrievalPolicy, records = gistRecords, vectors: MemoryGistSearchOptions | undefined = gist) =>
  searchMemoryRecords(records, query("shared", retrieval, 20), undefined, undefined, undefined, vectors);
function offPolicies(key: "replyQueryGate" | "gistBlend", policy: MemoryRetrievalPolicy) {
  const getter = vi.fn(() => { throw new Error("opt-in accessor invoked"); });
  return { getter, policies: [policy, { ...policy, [key]: false }, { ...policy, [key]: "true" },
    Object.assign(Object.create({ [key]: true }), policy),
    Object.defineProperty({ ...policy }, key, { enumerable: true, get: getter })] as MemoryRetrievalPolicy[] };
}
function sameEvidence(rows: readonly MemorySearchResult[], baseline: readonly MemorySearchResult[]) {
  for (const row of rows) {
    const original = baseline.find((entry) => entry.record.id === row.record.id)!;
    expect(row.record).toBe(original.record);
    expect(row.score).toBe(original.score);
    expect(row.signals).toEqual(original.signals);
    expect(row.reason).toBe(original.reason);
  }
}

describe("reply gate and gist blend scorer wiring", () => {
  it("REPLY_GATE_OFF_IDENTICAL", () => {
    for (const strategy of ["off", "focused", "auto"] as const) {
      const policy = { ...base, strategy, replyPromotion: true };
      const expected = replySearch(policy);
      expect(ids(expected)).toEqual(["q", "r", "a"]);
      const { getter, policies } = offPolicies("replyQueryGate", policy);
      for (const candidate of policies) expect(JSON.stringify(replySearch(candidate))).toBe(JSON.stringify(expected));
      expect(getter).not.toHaveBeenCalled();
    }
  });

  it("GIST_BLEND_OFF_IDENTICAL", () => {
    for (const strategy of ["off", "focused", "auto"] as const) {
      // A supplied gist argument already triggers legacy rescue even without gistRescue:true.
      const policy = { ...base, strategy, gistCutoff: 1 };
      const expected = gistSearch(policy);
      expect(expected.some((row) => row.gist !== undefined)).toBe(true);
      const { getter, policies } = offPolicies("gistBlend", policy);
      for (const candidate of policies) expect(JSON.stringify(gistSearch(candidate))).toBe(JSON.stringify(expected));
      expect(getter).not.toHaveBeenCalled();
    }
  });

  it("REPLY_GATE_ON_BLOCKS_NONSPECIFIC_PROMOTION", () => {
    for (const text of ["violet museum", "where is the", "zephyr nebula", "observatory", "Ari observatory"]) {
      expect(ids(replySearch({ ...base, replyPromotion: true }, text))).toEqual(["q", "r", "a"]);
      const gated = replySearch({ ...base, replyPromotion: true, replyQueryGate: true }, text);
      expect(ids(gated)).toEqual(["q", "a", "b"]);
      expect(gated.every((row) => row.reply === undefined)).toBe(true);
      sameEvidence(gated, replySearch(base, text, replyRecords, 20));
    }
  });

  it("REPLY_GATE_ON_KEEPS_SPECIFIC_PROMOTION", () => {
    for (const strategy of ["off", "focused", "auto"] as const) {
      const policy = { ...base, strategy, replyPromotion: true, replyQueryGate: true };
      const result = replySearch(policy);
      expect(ids(result)).toEqual(["q", "r", "a"]);
      expect(result[1]?.reply).toEqual({ completes: "q" });
      sameEvidence(result, replySearch({ ...base, strategy }, "zephyr observatory", replyRecords, 20));
      // The real query limit is the helper's protected window, not its default ten.
      expect(ids(replySearch(policy, "zephyr observatory", replyRecords, 4))).toEqual(["q", "a", "b", "r"]);
    }
  });

  it("GIST_BLEND_ON_REORDERS_BY_BLEND", () => {
    for (const strategy of ["off", "focused"] as const) {
      const policy = { ...base, strategy };
      const baseline = gistSearch(policy);
      expect(ids(baseline)).toEqual(["head", "second", "third", "tail"]);
      const result = gistSearch({ ...policy, gistBlend: true });
      expect(ids(result)).toEqual(["head", "tail", "second", "third"]);
      sameEvidence(result, baseline);
      // Unit weight cannot cross a larger score gap; unlike a fixed rescue slot.
      const highGap = gistRecords.map((row) => row.id === "head" ? { ...row, importance: 4 }
        : row.id === "second" ? { ...row, importance: 3 } : row);
      expect(ids(gistSearch({ ...policy, gistBlend: true }, highGap))).toEqual(["head", "second", "tail", "third"]);
    }
  });

  it("GIST_BLEND_ON_RETURNS_ORIGINAL_RECORDS", () => {
    const records = gistRecords.map((row) => ({ ...row, metadata: { gist: "invented claim: visited the coast" } }));
    const baseline = gistSearch(base, records);
    const result = gistSearch({ ...base, gistBlend: true, gistCutoff: 1 }, records);
    expect(ids(result)).toEqual(["head", "tail", "second", "third"]);
    expect(result[1]?.record).toBe(records[3]);
    expect(result[1]?.record.content).toBe("shared: I did not visit the coast.");
    expect(result.every((row) => row.gist === undefined)).toBe(true); // no stacked rescue
    sameEvidence(result, baseline);
  });

  it("keeps reply boundary, session, admission and score-floor constraints", () => {
    const policy = { ...base, replyPromotion: true, replyQueryGate: true };
    const boundary = replyRecords.map((row) => row.id === "b" ? { ...row, content: "zephyr timetable" }
      : row.id === "a" ? { ...row, importance: 3 } : row);
    expect(ids(replySearch(base, "zephyr observatory", boundary))).toEqual(["q", "a", "b"]);
    expect(replySearch(policy, "zephyr observatory", boundary).some((row) => row.reply)).toBe(false);
    for (const patch of [{ workspaceId: "foreign" }, { sessionId: "other" }, { metadata: { expiresAt: "2025-01-01T00:00:00.000Z" } }]) {
      const records = replyRecords.map((row) => row.id === "r" ? { ...row, ...patch } : row);
      expect(replySearch(policy, "zephyr observatory", records).some((row) => row.reply)).toBe(false);
    }
    expect(replySearch({ ...policy, minScore: 5 }).some((row) => row.reply)).toBe(false);
    expect(replySearch({ ...policy, replyPromotion: false }).some((row) => row.reply)).toBe(false);
    // A large foreign pool must not turn common local query terms into rare ones.
    const common = replyRecords.map((row) => ({ ...row, content: `${row.content} zephyr observatory` }));
    const foreign = Array.from({ length: 40 }, (_, i) => ({ ...record(`foreign-${i}`, "unrelated"), workspaceId: "foreign" }));
    expect(replySearch(policy, "zephyr observatory", [...common, ...foreign]).some((row) => row.reply)).toBe(false);
  });

  it("does not let source-neighbor nomination bypass the query gate", () => {
    const records = replyRecords.map((row, turnIndex) => ({ ...row,
      metadata: { source: { conversationId: "c", sessionId: "source-s", turnIndex } } }));
    const policy: MemoryRetrievalPolicy = { ...base, replyPromotion: true, answerFromRecalledEvidence: true,
      boundedQueryVariants: "off", conversationFactValidity: "off" };
    expect(replySearch(policy, "violet museum", records).some((row) => row.dialogueGroup)).toBe(true);
    const result = replySearch({ ...policy, replyQueryGate: true }, "violet museum", records);
    expect(ids(result)).toEqual(["q", "a", "b"]);
    expect(result.every((row) => row.reply === undefined && row.dialogueGroup === undefined)).toBe(true);
  });

  it("blends only admitted positive-score records and uses no metadata evidence", () => {
    const denied = [{ ...record("foreign", "shared", 100), workspaceId: "foreign" },
      { ...record("expired", "shared", 100), metadata: { expiresAt: "2025-01-01T00:00:00.000Z" } }, record("zero", "unmatched")];
    const records = [...gistRecords, ...denied];
    const vectors = { ...gist, gistEmbeddings: new Map([...gist.gistEmbeddings, ...denied.map((row) => [row.id, [1, 0]] as const)]) };
    const result = gistSearch({ ...base, gistBlend: true }, records, vectors);
    expect(ids(result)).toEqual(["head", "tail", "second", "third"]);
    sameEvidence(result, gistSearch(base));
    expect(ids(gistSearch({ ...base, gistBlend: true, minScore: 3.5 }))).toEqual(["head", "second", "third"]);
  });

  it("ignores absent or invalid precomputed gist vectors and exact lookup", () => {
    const policy = { ...base, gistBlend: true };
    const noGist = searchMemoryRecords(gistRecords, query("shared", policy, 20));
    expect(ids(noGist)).toEqual(["head", "second", "third", "tail"]);
    for (const values of [[], [0, 0], [1], [NaN, 0], [Infinity, 0], [-1, 0]]) {
      expect(ids(gistSearch(policy, gistRecords, { ...gist, gistEmbeddings: new Map([["tail", values]]) }))).toEqual(ids(noGist));
    }
    expect(gistSearch({ ...policy, mode: "exact" })).toEqual(gistSearch({ ...base, mode: "exact" }));
  });

  it.each<MemoryRetrievalPolicy>([
    { strategy: "aggregate" }, { strategy: "relational" }, { legInterleave: true },
    { joinCompletion: true }, { lexicalAssociation: true }, { replyPromotion: true },
    { boundedQueryVariants: "fast" }, { boundedQueryVariants: "quality" },
    { selectionRerank: "deterministic-v1" }, { selectionRerank: "learned-v1" },
    { answerTimeSelection: true }, { answerFromRecalledEvidence: true },
    { conversationFactValidity: "current" }, { gistRescue: true }
  ])("does not blend unsupported placement configuration %j", (extra) => {
    const policy = { ...base, ...extra };
    expect(gistSearch({ ...policy, gistBlend: true })).toEqual(gistSearch(policy));
  });
});
