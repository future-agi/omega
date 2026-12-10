import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildConversationFactValidity, conversationFactValidityJson } from "../extract/conversation-facts.js";
import { explainMemoryRecall, formatMemoryRecallExplanation } from "../memory-explain.js";
import { createBitemporalEnvelope, withBitemporalEnvelope } from "../temporal/envelope.js";
import type { JsonObject, MemoryQuery, MemoryRecord, MemoryRetrievalPolicy, MemorySearchResult } from "../types.js";
import { buildContextPack, FileMemoryStore, InMemoryMemoryStore, renderContextPack, searchMemoryRecords, summarizeContextPack } from "./memory.js";

// Deterministic fixtures only: no provider, embedder, selector or live benchmark.
const clock = vi.hoisted(() => ({ ids: 0, now: "2026-11-01T12:00:00.000Z" }));
vi.mock("../internal/id.js", () => ({
  createId: (prefix: string) => `${prefix}_supersession_${++clock.ids}`,
  nowIso: () => clock.now
}));
const OLD = "2021-01-01T00:00:00.000Z", NEW = "2024-01-01T00:00:00.000Z";
// Intersection keeps RED type-compatible before the public option is implemented.
type Policy = MemoryRetrievalPolicy & { readonly supersessionDemotion?: boolean };
// keywordStem: false — these cases pin whole-word recall ("When moved?" must not reach "is moving to Berlin" except through the bounded variant).
const policy: Policy = { mode: "keyword", strategy: "off", includeDiagnostics: true, rankFusion: false, keywordStem: false,
  replyPromotion: false, joinCompletion: false, lexicalAssociation: false, answerTimeSelection: false };
const query = (retrieval: Policy = policy): MemoryQuery => ({
  text: "Paris Berlin Rome Oslo", scopes: ["user"], ownerId: "owner", agentId: "agent", now: clock.now, limit: 20, retrieval
});

function fact(id: string, subject: string, object: string, validFrom: string, importance = 0.5): MemoryRecord {
  const subjectId = JSON.stringify(["conversation", "participant", subject]);
  const source: JsonObject = { conversationId: "conversation", timestamp: validFrom };
  const data: JsonObject = { version: "conversation-fact/v1", subjectId, subject, relation: "state:residence.city", object,
    event: false, negated: false, assertionStatus: "asserted", participants: [{ id: subject, name: subject }] };
  const validity = buildConversationFactValidity("semantic", data, source)!;
  return { id, scope: "user", ownerId: "owner", agentId: "agent", kind: "semantic",
    content: subject === "I" ? (object === "Paris" ? "I live in Paris." : `I moved to ${object}.`) : `${subject} lives in ${object}.`,
    tags: [], importance, createdAt: clock.now, updatedAt: clock.now,
    metadata: withBitemporalEnvelope({ source, fact: { ...data, validity: conversationFactValidityJson(validity) } },
      createBitemporalEnvelope({ validFrom, recordedAt: clock.now, coverage: "asserted" })) };
}
const pair = () => [fact("old", "I", "Paris", OLD, 0.9), fact("new", "I", "Berlin", NEW)];
const ids = (rows: ReturnType<typeof searchMemoryRecords>) => rows.map((row) => row.record.id);
const options = { embedder: null, selector: null, graph: false, lexical: null, writeGate: false } as const;
const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

for (const mode of ["keyword", "hybrid"] as const) describe(`${mode}: supersessionDemotion`, () => {
  const off = { ...policy, mode };
  const on = { ...off, supersessionDemotion: true };
  it("ON_NEWER_FACT_OUTRANKS_SUPERSEDED", () => {
    const records = pair(), bytes = JSON.stringify(records);
    const baseline = searchMemoryRecords(records, query(off));
    expect(ids(baseline)).toEqual(["old", "new"]);
    const enabled = searchMemoryRecords(records, query(on));
    expect(ids(enabled)).toEqual(["new", "old"]);
    expect(enabled.find((r) => r.record.id === "old")!.score).toBe(baseline[0]!.score * 0.5);
    expect(enabled.find((r) => r.record.id === "new")).toEqual(baseline[1]);
    expect(ids(searchMemoryRecords(records, { ...query(on), limit: 1 }))).toEqual(["new"]);
    expect(JSON.stringify(records)).toBe(bytes);
    // One record cannot supersede itself, even if the caller repeats its candidate.
    expect(searchMemoryRecords([records[0]!], query(on))).toEqual(searchMemoryRecords([records[0]!], query(off)));
  });

  it("ON_HELD_OUT_PAIR", () => {
    const records = [fact("alice-old", "Alice", "Paris", OLD), fact("bob-new", "Bob", "Oslo", NEW),
      fact("alice-new", "Alice", "Berlin", NEW), fact("bob-old", "Bob", "Rome", OLD)];
    const baseline = searchMemoryRecords(records, query(off));
    const enabled = searchMemoryRecords(records, query(on));
    for (const result of enabled) {
      const original = baseline.find((r) => r.record.id === result.record.id)!;
      expect(result.score).toBe(original.score * (result.record.id.endsWith("old") ? 0.5 : 1));
    }
    // Remove each subject's successor: a different subject never supplies the missing replacement.
    const unrelated = [records[0]!, records[1]!];
    expect(searchMemoryRecords(unrelated, query(on))).toEqual(searchMemoryRecords(unrelated, query(off)));
  });

  it("ON_NO_ENVELOPE_UNCHANGED", () => {
    for (const missing of [[0], [1], [0, 1]]) {
      const records = pair();
      for (const index of missing) delete records[index]!.metadata!.omegaTemporal;
      expect(searchMemoryRecords(records, query(on))).toEqual(searchMemoryRecords(records, query(off)));
    }
  });

  it("ON_EQUAL_VALIDFROM_UNCHANGED", () => {
    const records = [fact("old", "I", "Paris", OLD), fact("new", "I", "Berlin", "2021-01-01T01:00:00+01:00")];
    expect(searchMemoryRecords(records, query(on))).toEqual(searchMemoryRecords(records, query(off)));
  });

  it("EXPLAIN_SHOWS_DEMOTION", async () => {
    const store = new InMemoryMemoryStore(options);
    const [older] = await Promise.all(pair().map((record) => store.put(record)));
    for (const rankFusion of [false, "rrf"] as const) {
      const explanation = await explainMemoryRecall(store, query({ ...on, rankFusion }), { now: () => clock.now });
      const demoted = explanation.surfaced.find((r) => r.recordId === older!.id)!;
      expect(demoted.contributions).toContainEqual(expect.objectContaining({ signal: "supersessionDemotion", weight: -0.5 }));
      expect(demoted.arithmeticReconciled).toBe(true);
      expect(formatMemoryRecallExplanation(explanation)).toContain("supersessionDemotion");
      const search = await store.search(query({ ...on, rankFusion }));
      expect(search.find((r) => r.record.id === older!.id)!.signals?.supersessionDemotion).toEqual(
        expect.objectContaining({ factor: 0.5 }));
      expect(search.find((r) => r.record.id !== older!.id)!.signals?.supersessionDemotion).toBeUndefined();
    }
  });
});

for (const backend of ["memory", "file"] as const) it(`${backend}: OFF_BYTE_IDENTICAL`, async () => {
  const file = backend === "file" ? await (async () => {
    const root = path.resolve(import.meta.dirname, "../../../../.omega/supersession-demotion/tests");
    await mkdir(root, { recursive: true });
    const directory = await mkdtemp(path.join(root, "store-")); directories.push(directory);
    return path.join(directory, "memory.json");
  })() : undefined;
  const store = file === undefined ? new InMemoryMemoryStore(options) : new FileMemoryStore(file, options);
  for (const record of pair()) await store.put(record);
  const stored = JSON.stringify(await store.list()), operations = JSON.stringify(await store.listOperations());
  const fileBytes = file === undefined ? undefined : await readFile(file, "utf8");
  async function capture(retrieval: Policy) {
    const rows = await store.search(query(retrieval));
    const pack = buildContextPack(rows, { query: query().text });
    // This is the receipt payload consumed by the agent's recall trace, not a new synthetic event.
    const receipt = summarizeContextPack(pack);
    const explanation = await explainMemoryRecall(store, query(retrieval), { now: () => clock.now });
    return JSON.stringify({ rows, pack, prompt: renderContextPack(pack), receipt, surfaced: explanation.surfaced });
  }
  for (const strategy of ["off", "auto"] as const) {
    const baseline = await capture({ ...policy, strategy });
    for (const mode of ["omitted", "false", "inherited", "accessor", "inherited-accessor", "truthy"]) {
      const retrieval: Policy = { ...policy, strategy };
      const getter = vi.fn(() => { throw new Error("supersessionDemotion accessor must not run"); });
      if (mode === "false") Object.defineProperty(retrieval, "supersessionDemotion", { value: false, enumerable: true });
      if (mode === "inherited") Object.setPrototypeOf(retrieval, { supersessionDemotion: true });
      if (mode === "accessor") Object.defineProperty(retrieval, "supersessionDemotion", { get: getter, enumerable: true });
      if (mode === "inherited-accessor") Object.setPrototypeOf(retrieval, Object.defineProperty({}, "supersessionDemotion", { get: getter }));
      if (mode === "truthy") Object.defineProperty(retrieval, "supersessionDemotion", { value: "true", enumerable: true });
      expect(await capture(retrieval), mode).toBe(baseline);
      expect(getter, mode).not.toHaveBeenCalled();
      expect(JSON.stringify(await store.list())).toBe(stored);
      expect(JSON.stringify(await store.listOperations())).toBe(operations);
      if (file !== undefined) expect(await readFile(file, "utf8")).toBe(fileBytes);
    }
  }
});

it("ON_UNVALIDATED_GRAPH_UNCHANGED: surface relations cannot establish asserted state", () => {
  const records = [
    { ...fact("old", "Alice", "Paris", OLD), content: "Atlas uses Redis.", metadata: undefined },
    { ...fact("new", "Alice", "Berlin", NEW), content: "Atlas uses Postgres.", metadata: undefined },
    { ...fact("other-subject", "Bob", "Rome", NEW), content: "Vega uses Redis.", metadata: undefined },
    { ...fact("other-slot", "Alice", "Oslo", NEW), content: "Atlas owns Redis.", metadata: undefined }
  ].map(({ metadata: _metadata, ...record }, index) => ({ ...record, metadata: withBitemporalEnvelope(undefined,
    createBitemporalEnvelope({ validFrom: index === 0 ? OLD : NEW, recordedAt: clock.now, coverage: "asserted" })) }));
  const q = { ...query(), text: "Atlas Vega" };
  const baseline = searchMemoryRecords(records, q);
  const enabled = searchMemoryRecords(records, { ...q, retrieval: { ...policy, supersessionDemotion: true } as Policy });
  expect(enabled).toEqual(baseline);
  const unrelated = [records[0]!, records[2]!, records[3]!];
  expect(searchMemoryRecords(unrelated, { ...q, retrieval: { ...policy, supersessionDemotion: true } as Policy })).toEqual(searchMemoryRecords(unrelated, q));
});

it.each([
  ["negated", "Atlas does not use Postgres."],
  ["uncertain", "Atlas might use Postgres."]
])("ON_GRAPH_%s_UNCHANGED", (_status, content) => {
  const records = ["Atlas uses Redis.", content!].map((text, index) => ({
    ...fact(index === 0 ? "old" : "new", "Atlas", index === 0 ? "Redis" : "Postgres", index === 0 ? OLD : NEW),
    content: text,
    metadata: withBitemporalEnvelope(undefined,
      createBitemporalEnvelope({ validFrom: index === 0 ? OLD : NEW, recordedAt: clock.now, coverage: "asserted" }))
  }));
  const q = { ...query(), text: "Atlas" };
  const baseline = searchMemoryRecords(records, q);
  expect(baseline).toHaveLength(2);
  expect(searchMemoryRecords(records, { ...q, retrieval: { ...policy, supersessionDemotion: true } })).toEqual(baseline);
});

it.each([
  ["negated", { negated: true, assertionStatus: "negated" }],
  ["uncertain", { assertionStatus: "uncertain" }],
  ["planned", { assertionStatus: "planned" }],
  ["event", { event: true }],
  ["invalid-validity", { validity: {} }]
] as const)("ON_REJECTED_METADATA_%s_CANNOT_FALL_BACK", (_status, patch) => {
  // Both surface texts look affirmative. Rejected structured evidence must not regain authority
  // merely because the graph extractor drops the metadata (or because both endpoints are rejected).
  const records = [fact("old", "Atlas", "Redis", OLD), fact("new", "Atlas", "Postgres", NEW)].map((record) => ({
    ...record, content: `Atlas uses ${record.id === "old" ? "Redis" : "Postgres"}.`,
    metadata: { ...record.metadata, fact: { ...(record.metadata!.fact as JsonObject), ...patch } }
  }));
  const q = { ...query(), text: "Atlas" };
  const baseline = searchMemoryRecords(records, q);
  expect(baseline).toHaveLength(2);
  expect(searchMemoryRecords(records, { ...q, retrieval: { ...policy, supersessionDemotion: true } })).toEqual(baseline);
});

it.each([false, "rrf"] as const)("ON_VARIANT_SUCCESSOR_DEMOTES_ONCE_AFTER_NOMINATION fusion=%s", async (rankFusion) => {
  const store = new InMemoryMemoryStore(options);
  const older = await store.put({ ...fact("old", "Alice", "Paris", OLD), content: "Alice moved to Paris." });
  const newer = await store.put({ ...fact("new", "Alice", "Berlin", NEW), content: "Alice is moving to Berlin." });
  const off: Policy = { ...policy, rankFusion, boundedQueryVariants: "fast" };
  const on: Policy = { ...off, supersessionDemotion: true };
  const q = { ...query(off), text: "When moved?" };
  // Default minScore is deliberately retained: the successor joins only through bounded variants.
  expect(ids(await store.search({ ...q, retrieval: { ...off, boundedQueryVariants: "off" } }))).toEqual([older.id]);
  const baseline = await store.search(q);
  expect(new Set(ids(baseline))).toEqual(new Set([older.id, newer.id]));
  expect(baseline.find((row) => row.record.id === newer.id)!.signals?.boundedVariant).toBeDefined();
  const enabled = await store.search({ ...q, retrieval: on });
  const original = baseline.find((row) => row.record.id === older.id)!;
  const demoted = enabled.find((row) => row.record.id === older.id)!;
  expect(demoted.score).toBe(original.score * 0.5);
  expect(demoted.signals).toEqual({ ...original.signals, supersessionDemotion: { factor: 0.5, originalScore: original.score } });
  expect(enabled.find((row) => row.record.id === newer.id)).toEqual(baseline.find((row) => row.record.id === newer.id));
  const explanation = await explainMemoryRecall(store, { ...q, retrieval: on }, { now: () => clock.now });
  const explained = explanation.surfaced.find((row) => row.recordId === older.id)!;
  expect(explained.contributions.filter((entry) => entry.signal === "supersessionDemotion")).toEqual([
    expect.objectContaining({ signal: "supersessionDemotion", weight: -0.5 })
  ]);
  expect(explained.arithmeticReconciled).toBe(true);
  // OFF variants must still ignore inherited/accessor requests without invoking getters.
  const getter = vi.fn(() => { throw new Error("unexpected getter"); });
  for (const retrieval of [Object.assign(Object.create({ supersessionDemotion: true }), off),
    Object.defineProperty({ ...off }, "supersessionDemotion", { get: getter, enumerable: true }),
    { ...off, supersessionDemotion: false }]) {
    expect(JSON.stringify(await store.search({ ...q, retrieval }))).toBe(JSON.stringify(baseline));
  }
  expect(getter).not.toHaveBeenCalled();
});

describe("OFF-1: precomputed explanation diagnostics", () => {
  it.each(["inherited", "accessor", "inherited-accessor", "originalScore-accessor", "factor-accessor", "originalScore-inherited", "factor-inherited"])(
    "OFF_PRECOMPUTED_%s_IGNORED", async (shape) => {
      const store = new InMemoryMemoryStore(options);
      const base = searchMemoryRecords(pair(), query())[0]!;
      const getter = vi.fn(() => { throw new Error("diagnostic getter must not run"); });
      const diagnostic = { originalScore: base.score, factor: 0.5 };
      const signals = { ...base.signals };
      if (shape === "inherited") Object.setPrototypeOf(signals, { supersessionDemotion: diagnostic });
      else if (shape === "accessor") Object.defineProperty(signals, "supersessionDemotion", { get: getter, enumerable: true });
      else if (shape === "inherited-accessor") Object.setPrototypeOf(signals, Object.defineProperty({}, "supersessionDemotion", { get: getter }));
      else {
        const key = shape.startsWith("originalScore") ? "originalScore" : "factor";
        if (shape.endsWith("accessor")) Object.defineProperty(diagnostic, key, { get: getter, enumerable: true });
        else {
          const value = diagnostic[key];
          Reflect.deleteProperty(diagnostic, key);
          Object.setPrototypeOf(diagnostic, { [key]: value });
        }
        signals.supersessionDemotion = diagnostic;
      }
      const explain = (result: MemorySearchResult) => explainMemoryRecall(store, query(), {
        results: [result], records: [base.record], now: () => clock.now
      });
      const baseline = await explain(base);
      expect(await explain({ ...base, signals })).toEqual(baseline);
      expect(getter).not.toHaveBeenCalled();
    });
});

function interleavedFixture() {
  const records = [
    { ...fact("A", "A", "Paris", OLD, 1), content: "Paris Berlin Rome Oslo", metadata: undefined },
    { ...fact("B", "B", "Paris", OLD, 1), content: "Paris Berlin Rome", metadata: undefined },
    { ...fact("C", "C", "Paris", OLD, 0.2), content: "unmatched embedding only", metadata: undefined },
    ...pair()
  ];
  // The literal scores below pin the legacy arithmetic: the usage-decay term (ki7) is opted out.
  const retrieval: Policy = { ...policy, legInterleave: true, decayWeight: 0 };
  const embedding = { queryEmbedding: [1, 0], recordEmbeddings: new Map([["C", [1, 0]]]), weight: 3.5 };
  return { records, retrieval, embedding };
}

it("ON_INTERLEAVE_PRESERVES_UNRELATED_LIMIT_TWO", () => {
  const { records, retrieval, embedding } = interleavedFixture();
  const full = searchMemoryRecords(records, query(retrieval), embedding);
  expect(ids(full)).toEqual(["A", "C", "B", "old", "new"]);
  expect(full.map((row) => row.score)).toEqual([10, 4.2, 8, 3.9, 3.5]);
  const q = { ...query(retrieval), limit: 2 };
  const baseline = searchMemoryRecords(records, q, embedding);
  expect(ids(baseline)).toEqual(["A", "C"]);
  expect(searchMemoryRecords(records, { ...q, retrieval: { ...retrieval, supersessionDemotion: true } }, embedding)).toEqual(baseline);
});

it("ON_INTERLEAVE_MOVES_ONLY_DEMOTED_PAIR", () => {
  const { records, retrieval, embedding } = interleavedFixture();
  const baseline = searchMemoryRecords(records, query(retrieval), embedding);
  const enabled = searchMemoryRecords(records, query({ ...retrieval, supersessionDemotion: true }), embedding);
  expect(ids(enabled)).toEqual(["A", "C", "B", "new", "old"]);
  expect(enabled.slice(0, 3)).toEqual(baseline.slice(0, 3));
  expect(enabled[3]).toEqual(baseline[4]);
  expect(enabled[4]!.score).toBe(baseline[3]!.score * 0.5);
});

it("ON_INTERLEAVE_DEMOTES_WHOLE_DIALOGUE_GROUPS", () => {
  const { records, retrieval, embedding } = interleavedFixture();
  const grouped: MemoryRecord[] = records.map((record) => {
    if (record.id !== "old" && record.id !== "new") return record;
    return { ...record, content: `It is ${record.id === "old" ? "Paris" : "Berlin"}.`, metadata: { ...record.metadata,
      fact: { ...record.metadata!.fact as JsonObject, sourceRecordIds: [`${record.id}-support`] } } };
  });
  for (const id of ["old", "new"]) grouped.push({ ...records[2]!, id: `${id}-support`, importance: 0,
    content: id === "old" ? "Paris" : "Berlin", metadata: { source: { conversationId: "conversation" } } });
  const off: Policy = { ...retrieval, boundedQueryVariants: "fast" };
  const q = { ...query(off), text: "When Paris Berlin Rome Oslo?" };
  const baseline = searchMemoryRecords(grouped, q, embedding);
  expect(ids(baseline)).toEqual(["A", "C", "B", "old-support", "old", "new-support", "new"]);
  const on = { ...q, retrieval: { ...off, supersessionDemotion: true } };
  const enabled = searchMemoryRecords(grouped, on, embedding);
  expect(ids(enabled)).toEqual(["A", "C", "B", "new-support", "new", "old-support", "old"]);
  expect(enabled.slice(0, 3)).toEqual(baseline.slice(0, 3));
  expect(enabled.find((row) => row.record.id === "old")!.score).toBe(baseline[4]!.score * 0.5);
  for (const id of ["old", "new"]) {
    expect(enabled.find((row) => row.record.id === id)!.dialogueGroup?.recordIds).toEqual([`${id}-support`, id]);
    expect(enabled.find((row) => row.record.id === `${id}-support`)).toEqual(baseline.find((row) => row.record.id === `${id}-support`));
  }
  expect(ids(searchMemoryRecords(grouped, { ...on, limit: 5 }, embedding))).toEqual(["A", "C", "B", "new-support", "new"]);
});

it("ON_VARIANT_NOMINATED_FACTS_KEEP_REQUIRED_SUPPORTS", () => {
  const records = pair().map((record) => ({ ...record,
    content: record.id === "old" ? "It moved to Paris." : "It is moving to Berlin.",
    metadata: { ...record.metadata, fact: { ...record.metadata!.fact as JsonObject, sourceRecordIds: [`${record.id}-support`] } }
  }));
  const supported: MemoryRecord[] = [...records, ...records.map((record) => ({ ...record, id: `${record.id}-support`,
    content: `Alice moved to ${record.id === "old" ? "Paris" : "Berlin"}.`, importance: 0,
    metadata: { source: { conversationId: "conversation" } }
  }))];
  const off: Policy = { ...policy, boundedQueryVariants: "fast" };
  const q = { ...query(off), text: "When moved?" };
  expect(ids(searchMemoryRecords(supported, { ...q, retrieval: policy }))).not.toContain("new");
  const baseline = searchMemoryRecords(supported, q);
  expect(new Set(ids(baseline))).toEqual(new Set(["old", "new", "old-support", "new-support"]));
  expect(baseline.find((row) => row.record.id === "new")!.signals?.boundedVariant).toBeDefined();
  const on = { ...q, retrieval: { ...off, supersessionDemotion: true } };
  const enabled = searchMemoryRecords(supported, on);
  expect(enabled.find((row) => row.record.id === "old")!.score).toBe(baseline.find((row) => row.record.id === "old")!.score * 0.5);
  for (const id of ["old", "new"]) {
    const index = ids(enabled).indexOf(id);
    expect(enabled[index - 1]!.record.id).toBe(`${id}-support`);
    expect(enabled[index]!.dialogueGroup?.recordIds).toEqual([`${id}-support`, id]);
  }
  expect(searchMemoryRecords(supported, { ...on, limit: 1 })).toEqual([]);
});

it("ON_CANDIDATES_ONLY: excludes filtered successors and demotes only once for multiple newer values", () => {
  const records = [...pair(), fact("newest", "I", "Rome", "2025-01-01T00:00:00.000Z")];
  const baseline = searchMemoryRecords(records, query());
  const retrieval: Policy = Object.defineProperty({ ...policy }, "supersessionDemotion", { value: true });
  const enabled = searchMemoryRecords(records, query(retrieval));
  for (const id of ["old", "new"]) expect(enabled.find((r) => r.record.id === id)!.score).toBe(baseline.find((r) => r.record.id === id)!.score * 0.5);
  const filtered = [records[0]!, { ...records[1]!, ownerId: "another-owner" }];
  expect(searchMemoryRecords(filtered, query(retrieval))).toEqual(searchMemoryRecords(filtered, query()));
  const singleton = [records[0]!, { ...records[0]!, updatedAt: OLD }];
  expect(searchMemoryRecords(singleton, query(retrieval))).toEqual(searchMemoryRecords(singleton, query()));
  const restated = [records[0]!, fact("restated", "I", "Paris", NEW)];
  expect(searchMemoryRecords(restated, query(retrieval))).toEqual(searchMemoryRecords(restated, query()));
});
