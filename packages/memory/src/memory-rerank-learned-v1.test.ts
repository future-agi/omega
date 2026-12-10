import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { applyMemorySelectionRerank, rerankMemoryCandidates } from "./memory-selection-rerank.js";
import { memoryEmbeddingSignals } from "./embedding.js";
import { memoryLearnedV1Features, memoryLearnedV1PoolFeatures, memoryLearnedV1Input, rerankMemoryCandidatesLearnedV1,
  MEMORY_LEARNED_V1_FEATURES, MEMORY_LEARNED_V1_UNAVAILABLE, type MemoryLearnedV1Input } from "./memory-rerank-learned-v1.js";
import { resolveMemorySelectionRerank } from "./stores/memory-store-guards.js";
import { InMemoryMemoryStore, searchMemoryRecords } from "./stores/memory.js";
import { planMemoryQueryVariants } from "./strategy/query-variants.js";
import type { JsonObject, MemorySearchResult } from "./types.js";

interface ParityRow { questionId: string; candidateId: string; question: string; input: MemoryLearnedV1Input;
  raw: number[]; normalized: number[]; score: number; originalE7ARaw: number[] }
interface ProducerRow { questionId: string; candidateId: string; question: string; originalRank: number;
  result: MemorySearchResult; raw: number[]; normalized: number[]; score: number }
interface QueryTypeControl { question: string; kind: string; inputs: MemoryLearnedV1Input[]; e2: number[][] }
interface Parity { featureOrder: string[]; questionIds: string[]; rows: ParityRow[]; integerOrBooleanIndices: number[];
  producerRows: ProducerRow[]; queryTypeControls: QueryTypeControl[] }
const fixtureBytes = readFileSync(new URL("./testdata/memory-rerank-learned-v1-parity.json", import.meta.url));
const fixture = JSON.parse(fixtureBytes.toString("utf8")) as Parity;
const NOW = "2026-11-09T00:00:00.000Z";
function row(id: string, text: string, speaker = "Oren", score = 1): MemorySearchResult {
  return { record: { id, scope: "workspace", workspaceId: "w", content: text, tags: [], importance: .5,
    createdAt: NOW, updatedAt: NOW, metadata: { source: { speaker, timestamp: "2024-03-20T00:00:00.000Z", sessionId: "session", turnIndex: 0 } } },
    score, reason: "unchanged", signals: { original: id } };
}
const ids = (rows: readonly MemorySearchResult[]) => rows.map((item) => item.record.id);
function feature(input: MemoryLearnedV1Input, question: string) {
  const actual = memoryLearnedV1Features(input, question);
  expect(actual).toBeDefined();
  return actual!;
}

describe("learned-v1 independently generated DEV parity", () => {
  it("binds the fixture and model bytes, feature order and nonvacuous population", () => {
    expect(createHash("sha256").update(fixtureBytes).digest("hex")).toBe("1e319e40909cb71e73da501242c16ccad7809a97dbc794a26a53eba33fcbc63c");
    const weights = readFileSync(new URL("./data/memory-rerank-learned-v1.json", import.meta.url));
    expect(createHash("sha256").update(weights).digest("hex")).toBe("23a6a10a4a04ccb10e089df54efc8f8295bd8b7ecd2fc6ecd3e4523196330720");
    expect(fixture.rows).toHaveLength(250);
    expect(new Set(fixture.rows.map((entry) => entry.questionId)).size).toBe(5);
    expect(fixture.featureOrder).toEqual(MEMORY_LEARNED_V1_FEATURES);
    expect(fixture.featureOrder).toHaveLength(51);
  });
  function check(actual: NonNullable<ReturnType<typeof memoryLearnedV1Features>>, entry: ParityRow | ProducerRow) {
    expect(actual.raw).toHaveLength(51);
    expect(actual.normalized).toHaveLength(51);
    for (let i = 0; i < 51; i += 1) {
      const label = `${entry.questionId}/${entry.candidateId}/${fixture.featureOrder[i]}`;
      if (fixture.integerOrBooleanIndices.includes(i)) expect(actual.raw[i], label).toBe(entry.raw[i]);
      else expect(Math.abs(actual.raw[i]! - entry.raw[i]!), label).toBeLessThanOrEqual(1e-9);
      expect(Math.abs(actual.normalized[i]! - entry.normalized[i]!), label).toBeLessThanOrEqual(1e-9);
      if (Object.hasOwn(MEMORY_LEARNED_V1_UNAVAILABLE, fixture.featureOrder[i]!)) expect(actual.raw[i], label).toBe(0);
    }
    expect(Math.abs(actual.score - entry.score)).toBeLessThanOrEqual(1e-9);
  }
  it("matches all 12750 regenerated pool features, normalized values and 250 scores", () => {
    for (const qid of fixture.questionIds) {
      const rows = fixture.rows.filter((entry) => entry.questionId === qid);
      const actual = memoryLearnedV1PoolFeatures(rows.map((entry) => entry.input), rows[0]!.question);
      expect(actual).toHaveLength(50);
      rows.forEach((entry, i) => check(actual![i]!, entry));
    }
    // Range and session laws are deliberately pool-relative, not the old top100/corpus numbering.
    for (const index of [5, 11, 17, 31]) expect(fixture.rows.some((entry) => entry.raw[index] !== entry.originalE7ARaw[index])).toBe(true);
    for (const index of [5, 11, 17, 31, 32, 33, 34, 36, 46, 48, 50]) expect(fixture.rows.some((entry) => entry.raw[index]! > 0)).toBe(true);
  });
  it("matches all 250 captured-emission rows through the shipped adapter with an explicit precision budget", () => {
    expect(fixture.producerRows).toHaveLength(250);
    for (const qid of fixture.questionIds) {
      const rows = fixture.producerRows.filter((entry) => entry.questionId === qid);
      const inputs = rows.map((entry) => memoryLearnedV1Input(entry.result, entry.originalRank));
      expect(inputs.every((input) => input !== undefined)).toBe(true);
      const actual = memoryLearnedV1PoolFeatures(inputs as MemoryLearnedV1Input[], rows[0]!.question);
      expect(actual).toHaveLength(50);
      rows.forEach((entry, i) => check(actual![i]!, entry));
    }
    // 1e-9 applies to golden vectors FROM emitted scalars, not rounded-vs-unrounded research values.
    expect(fixture.producerRows.some((entry, i) => Math.abs(entry.raw[37]! - fixture.rows[i]!.raw[37]!) > 1e-9)).toBe(true);
  });
  it("replays actual dense producer rounding before the adapter, not a hand-authored signal substitute", () => {
    for (let i = 0; i < fixture.rows.length; i += 1) {
      const entry = fixture.rows[i]!, producer = fixture.producerRows[i]!;
      const dense = (entry.input.components as { dense: { cosine: number; weighted: number; weight: number } }).dense;
      const emitted = memoryEmbeddingSignals(dense.cosine, dense.weighted, { queryEmbedding: [], recordEmbeddings: new Map(), weight: dense.weight });
      expect(emitted.embeddingScore).toBe(producer.result.signals?.embeddingScore);
      expect(emitted.embeddingCosine).toBe(producer.result.signals?.embeddingCosine);
      const input = memoryLearnedV1Input({ ...producer.result, signals: { ...producer.result.signals, ...emitted } }, producer.originalRank)!;
      expect(feature(input, producer.question).raw[37]).toBe(producer.raw[37]);
    }
  });
  it("matches Python positive/negative query-type branches, precedence and name exclusions", () => {
    expect(new Set(fixture.queryTypeControls.map((control) => control.kind))).toEqual(new Set(["when", "how-many", "where", "who", "why", "would", "other"]));
    for (const control of fixture.queryTypeControls) {
      const actual = memoryLearnedV1PoolFeatures(control.inputs, control.question)!;
      expect(actual).toHaveLength(control.inputs.length);
      actual.forEach((entry, i) => {
        for (let j = 0; j < 5; j += 1) expect(Math.abs(entry.raw[46 + j]! - control.e2[i]![j]!), `${control.question}/${i}/${j}`).toBeLessThanOrEqual(1e-9);
      });
    }
    expect(feature({ text: "Ada: yesterday" }, "When did Ada leave?").raw[50]).toBe(0);
    expect(feature({ text: "Ada: March 2024" }, "When did Ada leave?").raw[50]).toBe(1);
  });
  it("distinguishes raw zero fallback from normalized zero; never fabricates missing pool statistics", () => {
    const a = feature({ text: "Mira: clocks", speaker: "Mira", sessionId: "D999", ordinal: 500 }, "Mira clocks");
    const b = feature({ text: "Mira: clocks", speaker: "Mira", sessionId: "opaque", ordinal: 0 }, "Mira clocks");
    expect(a).toEqual(b);
    expect(a.raw[31]).toBe(0);
    expect(a.normalized[31]).not.toBe(0);
    expect(Object.keys(MEMORY_LEARNED_V1_UNAVAILABLE)).toEqual(["componentResidual"]);
  });
  it("retains Unicode casefold/codepoint length and literal numeric/date overlap", () => {
    const actual = feature({ text: "Mira: STRASSE 2024 March ²", speaker: "Mira" }, "Mira Straße 2024 March ²");
    expect(actual.raw[22]).toBe(1);
    expect(actual.raw[23]).toBe(1);
    expect(actual.raw[24]).toBe(1);
    expect(actual.raw[26]).toBe(1);
    expect(actual.raw[27]).toBeCloseTo(Math.log1p(Array.from("Mira: STRASSE 2024 March ²").length) / 10, 12);
    expect(actual.raw[28]).toBe(1);
  });
  it("uses source-day anchoring, not write time, and disables missing-date temporal inference", () => {
    const input = { text: "Mira: clocks yesterday", speaker: "Mira", sessionDate: "20 March 2024" };
    expect(feature(input, "19 March 2024").raw[49]).toBe(.5);
    expect(feature(input, "yesterday").raw[49]).toBe(1);
    expect(feature({ ...input, sessionDate: undefined }, "yesterday").raw[49]).toBe(0);
    expect(feature({ text: "Mira: The 'copper clocks' are here", speaker: "Mira" }, "Where are the 'copper clocks'?").raw[47]).toBe(1);
  });
});

describe("admitted pool statistics", () => {
  const input = (sessionId: string, sessionDate: string, ordinal: number, rank: number, score: number, conversationId = "c"): MemoryLearnedV1Input => ({
    text: "Ada: copper clocks", speaker: "Ada", conversationId, sessionId, sessionDate, ordinal,
    legs: { fused: { rank, score }, lexical: { rank, score }, dense: { rank, score: score / 10 } }
  });
  it("uses pool score ranges, chronological sessions, source adjacency and recent interaction", () => {
    const inputs = [input("z", "1 March 2024", 4, 1, 10), input("z", "1 March 2024", 5, 2, 20),
      input("a", "3 March 2024", 6, 3, 30), input("a", "3 March 2024", 7, 11, 40)];
    const actual = memoryLearnedV1PoolFeatures(inputs, "Ada latest clocks")!;
    expect(actual.map((entry) => entry.raw[31])).toEqual([.5, .5, 1, 1]);
    expect(actual.map((entry) => entry.raw[32])).toEqual([0, 0, 1, 1]);
    expect(actual.map((entry) => entry.raw[33])).toEqual([.5, .5, 0, .5]);
    expect(actual.map((entry) => entry.raw[34])).toEqual([.2, .2, .1, .1]);
    expect(actual.map((entry) => entry.raw[35])).toEqual([0, 0, 1, 1]);
    for (const index of [5, 11, 17]) {
      actual.forEach((entry, i) => expect(entry.raw[index]).toBeCloseTo(i / 3, 12));
    }
    const singleton = feature(inputs[0]!, "Ada latest clocks");
    expect(singleton.raw[31]).toBe(1);
    expect(singleton.raw[32]).toBe(0);
    expect(singleton.raw[34]).toBe(.1); // The reference counts self.
    expect(singleton.raw[17]).toBe(0);
  });
  it("does not join equal session IDs from different source conversations or invent ordinal neighbors", () => {
    const inputs = [input("same", "1 March 2024", 4, 1, 2, "c1"), input("same", "2 March 2024", 5, 2, 2, "c2"),
      input("same", "1 March 2024", 9, 3, 2, "c1")];
    const actual = memoryLearnedV1PoolFeatures(inputs, "clocks")!;
    expect(actual.map((entry) => entry.raw[33])).toEqual([0, 0, 0]);
    expect(actual.map((entry) => entry.raw[34])).toEqual([.2, .1, .2]);
    for (const entry of actual) for (const i of [5, 11, 17]) expect(entry.raw[i]).toBe(0);
    const unqualified = inputs.map((entry) => ({ ...entry, conversationId: undefined }));
    expect(memoryLearnedV1PoolFeatures(unqualified, "clocks")!.every((entry) => [31, 33, 34].every((i) => entry.raw[i] === 0))).toBe(true);
    const conflicting = [inputs[0]!, { ...inputs[0]!, sessionDate: "3 March 2024" }];
    expect(memoryLearnedV1PoolFeatures(conflicting, "clocks")!.map((entry) => entry.raw[31])).toEqual([0, 0]);
  });
  it("uses immutable per-query context, distinguishes absent from missing legs, and refuses overflow", () => {
    const inputs = [input("a", "1 March 2024", 1, 1, 3), input("b", "2 March 2024", 2, 2, 9)];
    const before = JSON.stringify(inputs), actual = memoryLearnedV1PoolFeatures(inputs, "clocks")!;
    expect(memoryLearnedV1PoolFeatures([...inputs].reverse(), "clocks")).toEqual([...actual].reverse());
    expect(memoryLearnedV1PoolFeatures([input("x", "1 March 2024", 1, 1, 1)], "other")).toBeDefined();
    expect(memoryLearnedV1PoolFeatures(inputs, "clocks")).toEqual(actual);
    expect(JSON.stringify(inputs)).toBe(before);
    const missing = { ...inputs[0]!, legs: { fused: { rank: 1, score: 3 } } };
    const absent = { ...inputs[1]!, legs: { fused: { rank: 2, score: 9 }, lexical: null, dense: null } };
    const mixed = memoryLearnedV1PoolFeatures([missing, absent], "clocks")!;
    expect(mixed[0]!.raw.slice(0, 6)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(mixed[1]!.raw.slice(0, 6)).toEqual([0, 0, 1, 0, 1, 0]);
    expect(memoryLearnedV1PoolFeatures([input("a", "1 March 2024", 1, 1, -Number.MAX_VALUE), input("b", "2 March 2024", 2, 2, Number.MAX_VALUE)], "clocks")).toBeUndefined();
    expect(memoryLearnedV1PoolFeatures(Array.from({ length: 101 }, () => inputs[0]!), "clocks")).toBeUndefined();
  });
  it("removes all pool speaker names before BM25 and the who branch", () => {
    const inputs = [{ text: "Ada: Bea repair clocks", speaker: "Ada" }, { text: "Bea: repair clocks", speaker: "Bea" }];
    const actual = memoryLearnedV1PoolFeatures(inputs, "Who did Ada repair clocks with?")!;
    expect(actual.map((entry) => entry.raw[50])).toEqual([0, 0]);
    expect(actual[0]!.raw[46]).toBe(actual[1]!.raw[46]);
    const changed = memoryLearnedV1PoolFeatures([{ ...inputs[0]!, text: "Ada: Carla repair clocks" }, inputs[1]!], "Who did Ada repair clocks with?")!;
    expect(changed[0]!.raw[50]).toBe(1);
  });
});

describe("bounded product adapter", () => {
  it("maps actual fusion/score explanation keys without reading extra fields", () => {
    const original = row("a", "Mira: clocks", "Mira");
    const input = memoryLearnedV1Input({ ...original, signals: { mode: "hybrid", embeddingScore: 60, graphScore: 3,
      embeddingReadmissionDecay: .2, entityOverlap: 2, keywordOverlap: 4, importance: .7, recency: .8,
      fusion: { legs: [{ leg: "lexical", rank: 2, rawScore: 4 }, { leg: "embedding", rank: 3, rawScore: .5 }] } } }, 7)!;
    const actual = feature(input, "Mira clocks");
    expect(actual.raw.slice(0, 6)).toEqual([1, 1, 2 / 101, .5, Math.log(3) / Math.log(102), 0]);
    expect(actual.raw[8]).toBe(3 / 101);
    expect(actual.raw[14]).toBe(7 / 101);
    expect(actual.raw[37]).toBe(.5);
    expect(actual.raw[38]).toBeCloseTo(Math.log1p(3) / 10, 12);
    expect(actual.raw[39]).toBeCloseTo(Math.log1p(.2) / 10, 12);
    expect(actual.raw.slice(41, 46)).toEqual([.2, .4, 0, .7, .8]);
    expect(input.sessionDate).toBe("20 march 2024");
  });
  it("ignores unknown/accessor metadata, other records, labels and write timestamps", () => {
    const fail = vi.fn(() => { throw new Error("unrelated field read"); });
    const metadata = Object.defineProperties({ source: { speaker: "Mira", timestamp: "2024-03-20T00:00:00.000Z", turnIndex: 9, sessionId: "opaque" } }, {
      store: { get: fail, enumerable: true }, answer: { get: fail, enumerable: true }, tenant: { get: fail, enumerable: true }
    });
    const first = row("a", "Mira: clocks yesterday", "Mira");
    const candidate = { ...first, record: Object.defineProperties({ ...first.record, metadata }, {
      createdAt: { get: fail }, updatedAt: { get: fail }, tags: { get: fail }, ownerId: { get: fail }
    }) };
    const input = memoryLearnedV1Input(candidate, 1)!;
    const before = feature(input, "Mira yesterday");
    const unrelated = row("other", "unseen tenant text");
    expect(feature(memoryLearnedV1Input(candidate, 1)!, "Mira yesterday")).toEqual(before);
    expect(unrelated.record.id).toBe("other");
    expect(fail).not.toHaveBeenCalled();
    const getterSource = Object.defineProperty({}, "speaker", { get: fail, enumerable: true });
    expect(memoryLearnedV1Input({ ...first, record: { ...first.record, metadata: { source: getterSource } as JsonObject } }, 1)?.speaker).toBeUndefined();
    expect(fail).not.toHaveBeenCalled();
  });
  it("converts source offsets to UTC days without falling back to write time", () => {
    const original = row("a", "Ada: yesterday", "Ada");
    const source = { speaker: "Ada", conversationId: "c", sessionId: "opaque", turnIndex: 0, timestamp: "2024-03-20T23:30:00-02:00" };
    const adapted = memoryLearnedV1Input({ ...original, record: { ...original.record, metadata: { source } } }, 1)!;
    expect(adapted.sessionDate).toBe("21 march 2024");
    expect(adapted.conversationId).toBe("c");
    expect(feature(adapted, "20 March 2024").raw[49]).toBe(.5);
    const missing = memoryLearnedV1Input({ ...original, record: { ...original.record, metadata: { source: { ...source, timestamp: "unknown" } } } }, 1)!;
    expect(missing.sessionDate).toBeUndefined();
    expect(feature(missing, "yesterday").raw[49]).toBe(0);
  });
  it("exposes unrounded lexical producer values only for the own learned opt-in", () => {
    const records = [row("a", "copper clocks").record, row("b", "clocks").record];
    const retrieval = { mode: "hybrid" as const, termSpecificity: false, rankResolution: false,
      keywordWeight: 1.23456789, entityWeight: 0, importanceWeight: 0, recencyWeight: 0, decayWeight: 0, tagWeight: 0, exactPhraseWeight: 0 };
    const query = { text: "copper clocks", scopes: ["workspace" as const], workspaceId: "w", limit: 100, now: NOW, retrieval };
    const off = searchMemoryRecords(records, query);
    expect(JSON.stringify(searchMemoryRecords(records, { ...query, retrieval: { ...retrieval, selectionRerank: "off" } }))).toBe(JSON.stringify(off));
    const learned = searchMemoryRecords(records, { ...query, retrieval: { ...retrieval, selectionRerank: "learned-v1", selectionRerankPool: 1 } });
    const first = learned.find((entry) => entry.record.id === "a")!;
    const expected = 2 * retrieval.keywordWeight;
    expect(first.signals?.learnedV1LexicalBase).toBe(expected);
    expect(first.signals?.learnedV1LexicalBase).not.toBe(Number(expected.toFixed(6)));
    expect(off.every((entry) => !Object.hasOwn(entry.signals ?? {}, "learnedV1LexicalBase"))).toBe(true);
    expect(feature(memoryLearnedV1Input(first, 1)!, query.text).raw[36]).toBe(Math.log1p(expected) / 10);
    const deterministic = searchMemoryRecords(records, { ...query, retrieval: { ...retrieval, selectionRerank: "deterministic-v1" } });
    expect(deterministic.every((entry) => !Object.hasOwn(entry.signals ?? {}, "learnedV1LexicalBase"))).toBe(true);
  });
  it("adapts fusion ranks and rounded leg scores emitted by the actual store producer", () => {
    const records = [row("a", "copper clocks").record, row("b", "clocks").record];
    const rows = searchMemoryRecords(records, { text: "copper clocks", scopes: ["workspace"], workspaceId: "w", limit: 100, now: NOW,
      retrieval: { mode: "hybrid", rankFusion: true, termSpecificity: false, rankResolution: false, keywordWeight: 1.23456789,
        entityWeight: 0, importanceWeight: 0, recencyWeight: 0, decayWeight: 0, tagWeight: 0, exactPhraseWeight: 0, selectionRerank: "learned-v1", selectionRerankPool: 1 } });
    const inputs = rows.map((entry, i) => memoryLearnedV1Input(entry, i + 1)!);
    expect(inputs.map((entry) => entry.legs?.lexical?.score)).toEqual([2.469136, 1.234568]);
    expect(inputs.map((entry) => entry.legs?.dense)).toEqual([null, null]);
    const actual = memoryLearnedV1PoolFeatures(inputs, "copper clocks")!;
    expect(actual.map((entry) => entry.raw[5])).toEqual([1, 0]);
    expect(actual.map((entry) => entry.raw[8])).toEqual([1, 1]);
  });
  it("does not infer source speakers or dates from IDs, insertion/write time or opaque session IDs", () => {
    const original = row("D999:123", "Mira: clocks yesterday", "Mira");
    const input = memoryLearnedV1Input({ ...original, record: { ...original.record, metadata: {} } }, 1)!;
    expect(input.speaker).toBeUndefined();
    expect(input.sessionDate).toBeUndefined();
    expect(feature(input, "Mira yesterday").raw[49]).toBe(0);
  });
  it("distinguishes unavailable leg diagnostics from known missing top100 membership", () => {
    const original = row("a", "clocks");
    const unknown = feature(memoryLearnedV1Input(original, 1)!, "clocks");
    const absent = feature(memoryLearnedV1Input({ ...original, signals: { fusion: { legs: [] } } }, 1)!, "clocks");
    expect(unknown.raw.slice(0, 6)).toEqual([0, 0, 0, 0, 0, 0]);
    expect(absent.raw.slice(0, 6)).toEqual([0, 0, 1, 0, 1, 0]);
  });
  it("does not let optional keyword/exact diagnostics change the feature vector", () => {
    const original = row("a", "clocks");
    const base = feature(memoryLearnedV1Input(original, 1)!, "clocks");
    for (const mode of ["exact", "keyword"]) {
      const diagnostic = { ...original, signals: { mode, importance: 50, recency: 1, exactPhraseMatch: true, keywordOverlap: 9 } };
      expect(feature(memoryLearnedV1Input(diagnostic, 1)!, "clocks")).toEqual(base);
    }
  });
});

describe("learned-v1 dispatch and bounded selection", () => {
  it("keeps absent/off and the existing deterministic branch unchanged", () => {
    const rows = [row("a", "Oren: clocks"), row("b", "Mira: clocks", "Mira")];
    expect(applyMemorySelectionRerank(rows, undefined, "clocks")).toBe(rows);
    expect(applyMemorySelectionRerank(rows, { selectionRerank: "off", selectionRerankPool: NaN }, "clocks")).toBe(rows);
    expect(applyMemorySelectionRerank(rows, Object.create({ selectionRerank: "learned-v1" }), "clocks")).toBe(rows);
    expect(applyMemorySelectionRerank(rows, { selectionRerank: "deterministic-v1" }, "Mira clocks")).toEqual(rerankMemoryCandidates(rows, "Mira clocks"));
    const poison = new Proxy([] as MemorySearchResult[], { get: () => { throw new Error("disabled rows read"); } });
    expect(applyMemorySelectionRerank(poison, {}, "clocks")).toBe(poison);
    expect(applyMemorySelectionRerank(poison, { selectionRerank: "off" }, "clocks")).toBe(poison);
  });
  it("reorders a synthetic prefix deterministically, retaining scores, tail and metadata", () => {
    const rows = [row("a", "Oren: plain."), row("b", "Oren: plain."), row("target", "Mira: copper clocks repair manual and detailed instructions for maintaining copper clocks.", "Mira"), row("tail", "Mira: copper", "Mira")];
    const before = JSON.stringify(rows);
    const result = applyMemorySelectionRerank(rows, { selectionRerank: "learned-v1", selectionRerankPool: 3 }, "Mira copper clocks");
    expect(ids(result).slice(0, 3)).not.toEqual(ids(rows).slice(0, 3));
    expect(result[0]!.record.id).toBe("target");
    expect(result[3]).toBe(rows[3]);
    expect(result).toEqual(applyMemorySelectionRerank(rows, { selectionRerank: "learned-v1", selectionRerankPool: 3 }, "Mira copper clocks"));
    for (const item of result.slice(0, 3)) {
      const original = rows.find((r) => r.record.id === item.record.id)!;
      expect(item.record).toBe(original.record);
      expect(item.score).toBe(original.score);
      expect(item.reason).toBe(original.reason);
      expect(item.signals?.selectionRerank).toMatchObject({ version: "learned-v1", originalRank: rows.indexOf(original) + 1 });
    }
    expect(JSON.stringify(rows)).toBe(before);
  });
  it("preserves complete dialogue groups and never reads a tail candidate", () => {
    const group = { anchorId: "a", recordIds: ["a", "b"] };
    const rows = [{ ...row("a", "Oren: plain"), dialogueGroup: group }, { ...row("b", "Mira: copper clocks", "Mira"), dialogueGroup: group }, row("c", "Oren: plain")];
    const result = rerankMemoryCandidatesLearnedV1(rows, "Mira copper clocks", 3);
    expect(ids(result).join(",")).toContain("a,b");
    const tail = Object.defineProperty({} as MemorySearchResult, "record", { get() { throw new Error("tail read"); } });
    expect(rerankMemoryCandidatesLearnedV1([...rows, tail], "Mira copper clocks", 3)[3]).toBe(tail);
    // Incomplete prefix group remains untouched in the tail instead of splitting a unit.
    expect(rerankMemoryCandidatesLearnedV1(rows, "Mira copper clocks", 1)).toBe(rows);
  });
  it("uses the default pool50 and stands down for invalid or oversized inputs", () => {
    const rows = Array.from({ length: 51 }, (_, i) => row(String(i), "Oren: plain"));
    expect(rerankMemoryCandidatesLearnedV1(rows, "Mira clocks")[50]).toBe(rows[50]);
    for (const pool of [0, 1, -1, 101, NaN, Infinity, 1.5]) expect(rerankMemoryCandidatesLearnedV1(rows, "clocks", pool)).toBe(rows);
    expect(rerankMemoryCandidatesLearnedV1(rows, "x".repeat(4097))).toBe(rows);
    const oversized = [row("a", "x".repeat(32769)), row("b", "clocks")];
    expect(rerankMemoryCandidatesLearnedV1(oversized, "clocks")).toBe(oversized);
    const invalid = [row("a", "clocks", "Mira", NaN), row("b", "clocks")];
    expect(rerankMemoryCandidatesLearnedV1(invalid, "clocks")).toBe(invalid);
  });
  it("caps optional query-variant pools at the learned prefix just like the fixed mode", () => {
    for (const selectionRerank of ["deterministic-v1", "learned-v1"] as const) {
      expect(planMemoryQueryVariants("How many museums did Ada visit?", { boundedQueryVariants: "quality", selectionRerank, selectionRerankPool: 31 })?.poolSize).toBe(31);
      expect(planMemoryQueryVariants("How many museums did Ada visit?", { boundedQueryVariants: "quality", selectionRerank })?.poolSize).toBe(50);
    }
  });
  it("validates learned-v1 through the shared guard and rejects stacking and accessors", () => {
    expect(resolveMemorySelectionRerank({ selectionRerank: "learned-v1" })).toBe(50);
    expect(resolveMemorySelectionRerank({ selectionRerank: "learned-v1", selectionRerankPool: 100 })).toBe(100);
    for (const pool of [0, 101, 1.5, NaN, Infinity]) expect(() => resolveMemorySelectionRerank({ selectionRerank: "learned-v1", selectionRerankPool: pool })).toThrow();
    expect(() => resolveMemorySelectionRerank({ selectionRerank: "learned-v1", answerTimeSelection: true })).toThrow(/cannot compose/);
    const getter = vi.fn(() => "learned-v1");
    expect(() => resolveMemorySelectionRerank(Object.defineProperty({}, "selectionRerank", { get: getter }))).toThrow(/own data/);
    expect(getter).not.toHaveBeenCalled();
  });
  it("is reachable through the real store and performs no selector call", async () => {
    const select = vi.fn(async () => ({ text: "[]" }));
    const store = new InMemoryMemoryStore({ embedder: null, lexical: false, graph: false, selector: { select } });
    for (let i = 0; i < 12; i += 1) await store.put({ scope: "workspace", workspaceId: "w", content: `${i === 8 ? "Mira" : "Oren"}: copper clocks`, tags: [], importance: .5 });
    const query = { text: "Mira copper clocks", scopes: ["workspace" as const], workspaceId: "w", limit: 100, now: NOW };
    const full = await store.search(query);
    const off = await store.search({ ...query, retrieval: { selectionRerank: "off" } });
    expect(JSON.stringify(off)).toBe(JSON.stringify(full));
    // pool1 captures the new opt-in producer explanation without permuting the rows.
    const explained = await store.search({ ...query, retrieval: { selectionRerank: "learned-v1", selectionRerankPool: 1 } });
    const learned = await store.search({ ...query, limit: 10, retrieval: { selectionRerank: "learned-v1" } });
    expect(learned).toEqual(rerankMemoryCandidatesLearnedV1(explained, query.text).slice(0, 10));
    expect(learned[0]?.signals?.selectionRerank).toMatchObject({ version: "learned-v1" });
    expect(select).not.toHaveBeenCalled();
  });
});
