import { describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  InMemoryMemoryStore, buildContextPack, renderContextPack, conversationSource, CONVERSATION_RAW_VERSION,
  type ConversationFactWriter, type MemoryRecord, type MemorySearchResult
} from "@omega/core";
import {
  buildLocomoDatasets, evalItemIdOf, evalSourceIdsOf, ingestCorpus, MemoryContentCache,
  type LongMemEvalRawQuestion
} from "@omega/core/harness-os-memory-eval";
import {
  A9_IDS, A9_ID_SHA256, A9_STRATA, assertMatchedAnswerInputs, buildSelectedAnswerInput,
  buildSelectedAnswerRequest, cachedLocalEmbedder, createDevProductHooks, fixedScreen, idsSha256,
  isolateLongMemEvalDev, locomoRuntime, lookupRequest, replayHistoricalScreen, runDevDatasets,
  snapshotActualResults, sourceMetrics, aggregateRetrieval, loadPinnedLongMemEvalDev, memoryDevMain,
  longMemEvalCoverageMetrics, aggregateLongMemEval,
  type DevArm, type DevDataset, type LocalEmbedderAdapter, type RequestEntry
} from "./memory-dev-loop.js";

const stamp = "2026-01-01T00:00:00.000Z";
function record(id: string, content = `raw ${id}`): MemoryRecord {
  return { id, scope: "workspace", workspaceId: "w", content, tags: [], importance: 0.5,
    createdAt: stamp, updatedAt: stamp, metadata: { evalItemId: id, source: {
      conversationId: "c", sessionId: "s", turnIndex: Number(id.slice(1)) || 0, turnId: id
    } } };
}
function result(r: MemoryRecord): MemorySearchResult { return { record: r, score: 1 }; }
const arm: DevArm = {
  id: "synthetic-raw", ingest: "raw", rendering: "historical-selected", renderedTokenBudget: 1000,
  instruction: "Use only selected memories.", typedResolutionBeforeRefusal: false, citedRecheck: false,
  retrieval: { mode: "keyword", strategy: "off" }
};
const local: LocalEmbedderAdapter = {
  local: true, namespace: "synthetic-v1-d2", embedder: { id: "synthetic", embed: async () => [1, 0] }
};

describe("actual returned content, not completed rankings", () => {
  it("keeps three returned records out of twenty and does not expand fact sources into raw text", () => {
    const raw = Array.from({ length: 20 }, (_, i) => record(`r${i}`));
    const fact: MemoryRecord = { ...record("f", "Ari moved to Cedar in May."), metadata: { fact: {
      version: 1, sourceRecordIds: ["r0", "r1"], sourceTurnIds: ["r0", "r1"]
    } } };
    const snapshot = snapshotActualResults([result(fact), result(raw[2]!), result(raw[3]!)], raw);
    expect(snapshot.rankedRecordIds).toEqual(["f", "r2", "r3"]);
    expect(snapshot.sourceIds).toEqual(["r0", "r1", "r2", "r3"]);
    expect(snapshot.records).toHaveLength(3);
    const input = buildSelectedAnswerInput("q", "Where did Ari move?", snapshot, arm);
    const request = buildSelectedAnswerRequest(input, { model: "synthetic-model", temperature: 0, max_tokens: 100 });
    expect(request.body).toContain("Ari moved to Cedar in May.");
    expect(request.body).not.toContain("raw r0");
    expect(request.body).not.toContain("raw r19");
    expect(input.records).toHaveLength(3);
  });

  it("keeps the legacy raw accessor but refuses unknown, mismatched and cross-scope fact references", () => {
    const raw = [record("r0"), record("r1")];
    const fact = (ids: string[], turns: string[]): MemoryRecord => ({ ...record("f"), metadata: {
      evalItemId: "not-a-representative-gold", fact: { sourceRecordIds: ids, sourceTurnIds: turns }
    } });
    expect(evalItemIdOf(raw[0]!)).toBe("r0");
    expect(evalSourceIdsOf(fact(["r0", "r1"], ["r0", "r1"]), raw)).toEqual(["r0", "r1"]);
    expect(() => evalSourceIdsOf(fact(["missing"], ["r0"]), raw)).toThrow(/source/i);
    expect(() => evalSourceIdsOf(fact(["r0"], ["r1"]), raw)).toThrow(/source/i);
    expect(() => evalSourceIdsOf(fact(["r0"], ["r0"]), [{ ...raw[0]!, workspaceId: "other" }])).toThrow(/source/i);
    expect(() => evalSourceIdsOf({ ...record("f"), metadata: { fact: {} } }, raw)).toThrow(/source/i);
  });

  it("uses product-packed bytes and budget as the actual request, and refuses unreturned additions", () => {
    const raw = [record("r0"), record("r1")];
    const snapshot = snapshotActualResults(raw.map(result), raw);
    const compactArm = { ...arm, rendering: "product-compact" as const, renderedTokenBudget: 8 };
    const packed = { recordIds: ["r0"], renderedContext: "COMPACT raw r0", renderedTokens: 4 };
    const input = buildSelectedAnswerInput("q", "where?", snapshot, compactArm, packed);
    expect(input.records.map((r) => r.id)).toEqual(["r0"]);
    expect(input.sourceIds).toEqual(["r0"]);
    expect(buildSelectedAnswerRequest(input, { model: "synthetic-model" }).body).toContain(packed.renderedContext);
    expect(() => buildSelectedAnswerInput("q", "where?", snapshot, compactArm)).toThrow(/pack/i);
    expect(() => buildSelectedAnswerInput("q", "where?", snapshot, compactArm, { ...packed, recordIds: ["absent"] })).toThrow(/returned/i);
    expect(() => buildSelectedAnswerInput("q", "where?", snapshot, compactArm, { ...packed, renderedTokens: 9 })).toThrow(/budget/i);
    expect(() => assertMatchedAnswerInputs(input, { ...input, instruction: "New policy" })).not.toThrow();
    expect(() => assertMatchedAnswerInputs(input, { ...input, citedRecheck: true })).toThrow(/separate arm/i);
    expect(() => assertMatchedAnswerInputs(input, { ...input, renderedContext: "different" })).toThrow(/separate arm/i);
  });
});

describe("source-order ingestion is explicit", () => {
  it("leaves raw control untouched and adds source order only when supplied", async () => {
    const items = [{ id: "r0", text: "Ari moved.", sessionId: "s", speaker: "user" }];
    const raw = new InMemoryMemoryStore({ embedder: null, selector: null });
    const product = new InMemoryMemoryStore({ embedder: null, selector: null });
    await ingestCorpus(raw, items, { scope: "workspace", workspaceId: "w", runId: "r" });
    await ingestCorpus(product, items, { scope: "workspace", workspaceId: "w", runId: "p",
      sourceOrder: { conversationId: "c", participants: [{ id: "user", name: "Ari" }],
        positions: [{ turnId: "r0", sessionId: "s", turnIndex: 4, speaker: "user", role: "user" }] }
    });
    expect((await raw.list())[0]?.metadata?.source).toBeUndefined();
    const stored = (await product.list())[0]!;
    expect(stored.metadata?.source).toEqual({
      version: CONVERSATION_RAW_VERSION, conversationId: "c", sessionId: "s", turnId: "r0", turnIndex: 4,
      speaker: "user", role: "user", start: 0, end: items[0]!.text.length,
      participants: [{ id: "user", name: "Ari" }]
    });
    expect(conversationSource(stored)?.content).toBe(items[0]!.text);
    expect(evalItemIdOf(stored)).toBe("r0");
    expect(stored.tags).toEqual([]);
  });
});

describe("fixed A9 screen and complete denominators", () => {
  it("pins all160 IDs, includes44 open-domain in frozen weights, and never resamples missing rows", () => {
    expect(A9_IDS).toHaveLength(160);
    expect(new Set(A9_IDS).size).toBe(160);
    expect(idsSha256(A9_IDS)).toBe(A9_ID_SHA256);
    expect(A9_ID_SHA256).toBe("b8bffcbb646d4b85a49977372a649914959842f2bb97636b05f5ddb09cd4ba54");
    expect(A9_STRATA.reduce((n, s) => n + s.populationN, 0)).toBe(798);
    expect(A9_STRATA.reduce((n, s) => n + s.subsetN, 0)).toBe(160);
    expect(A9_STRATA.filter((s) => s.category === "open-domain").reduce((n, s) => n + s.subsetN, 0)).toBe(44);
    const screen = fixedScreen([{ questionId: A9_IDS[0]! }]);
    expect(screen.rows).toHaveLength(1);
    expect(screen.missingIds).toHaveLength(159);
    expect(() => fixedScreen([{ questionId: A9_IDS[0]! }, { questionId: A9_IDS[0]! }])).toThrow(/duplicate/i);
    const replay = replayHistoricalScreen([], "baseline", "candidate");
    expect(replay.weightedDelta).toBeNull();
    expect(replay.missingIds).toHaveLength(160);
  });
});

describe("cache-only requests and local role-aware vectors", () => {
  it("never calls a provider on a novel request, and binds versions, body and replicate", () => {
    const cache = new MemoryContentCache<RequestEntry>();
    const snapshot = snapshotActualResults([result(record("r0"))], [record("r0")]);
    const input = buildSelectedAnswerInput("q", "where?", snapshot, arm);
    const request = buildSelectedAnswerRequest(input, { model: "synthetic-model", temperature: 0 });
    const miss = lookupRequest(cache, request);
    expect(miss.status).toBe("missing");
    expect(miss.providerCalls).toBe(0);
    cache.set(miss.key, { request, transport: "success", parsed: "Cedar" });
    expect(lookupRequest(cache, request).status).toBe("hit");
    expect(lookupRequest(cache, { ...request, parserVersion: "new" }).status).toBe("missing");
    expect(lookupRequest(cache, { ...request, body: `${request.body} ` }).status).toBe("missing");
    expect(lookupRequest(cache, { ...request, stage: "judge", replicate: 1 }).status).toBe("missing");
    expect(lookupRequest(cache, { ...request, stage: "judge", replicate: 2 }).key)
      .not.toBe(lookupRequest(cache, { ...request, stage: "judge", replicate: 1 }).key);
  });

  it("separates doc/query namespaces even for identical text", async () => {
    const calls: string[] = [];
    const cache = new MemoryContentCache<readonly number[]>();
    const embedder = cachedLocalEmbedder({ ...local, embedder: { id: "synthetic",
      embed: async () => { calls.push("doc"); return [1, 0]; },
      embedQuery: async () => { calls.push("query"); return [0, 1]; }
    } }, cache);
    expect(await embedder.embed("same")).toEqual([1, 0]);
    expect(await embedder.embedQuery!("same")).toEqual([0, 1]);
    await embedder.embed("same");
    await embedder.embedQuery!("same");
    expect(calls).toEqual(["doc", "query"]);
    expect(cache.size).toBe(2);
  });
});

describe("explicitly supplied LongMemEval development inputs", () => {
  it("uses one user-only haystack per question, hides answer labels from runtime, and retains abstention", async () => {
    const isolated = isolateLongMemEvalDev([
      { question_id: "a", question: "Cedar?", answer: "Cedar", question_type: "single-session-user",
        haystack_session_ids: ["answer_s"], haystack_sessions: [[
          { role: "assistant", content: "DO NOT INDEX" },
          { role: "user", content: "Cedar", has_answer: true }
        ]] },
      { question_id: "b_abs", question: "Cedar?", answer: "unknown", question_type: "single-session-user",
        haystack_session_ids: ["other"], haystack_sessions: [[{ role: "user", content: "Birch" }]] }
    ]);
    expect(isolated).toHaveLength(2);
    expect(isolated[0]?.runtimeCorpus.map((r) => r.text)).toEqual(["Cedar"]);
    expect(isolated[1]?.runtimeCorpus.map((r) => r.text)).toEqual(["Birch"]);
    expect(JSON.stringify(isolated.map((d) => d.runtimeCorpus))).not.toContain("answer");
    expect(isolated[0]?.scoringIdByRuntimeId.get("turn-0")).toBe("answer_s_2");
    const seen: string[][] = [];
    const out = await runDevDatasets(isolated, { ...arm, ingest: "source-ordered" }, local,
      new MemoryContentCache<readonly number[]>(), {
        observeIngest: (records) => { seen.push(records.map((r) => r.content)); }
      });
    expect(seen).toEqual([["Cedar"], ["Birch"]]);
    expect(out.rows).toHaveLength(2);
    expect(out.rows.find((r) => r.questionId === "b_abs")?.retrievalExcludedReason).toMatch(/abstention/);
    expect(out.rows.find((r) => r.questionId === "b_abs")?.answerInput).toBeDefined();
    expect(out.denominator.available).toBe(2);
    expect(out.providerCalls).toBe(0);
  });

  it("requires an explicit local fact writer but binds the shipped compact packer without an external hook", async () => {
    await expect(runDevDatasets([], { ...arm, ingest: "facts" }, local,
      new MemoryContentCache<readonly number[]>())).rejects.toThrow(/M01/);
    const compact = await runDevDatasets([], { ...arm, rendering: "product-compact" }, local,
      new MemoryContentCache<readonly number[]>());
    expect(compact.denominator.available).toBe(0);
    expect(compact.overall.actualTop10.goldAny.rate).toBeNull();
    expect(createDevProductHooks().pack).toBeTypeOf("function");
    expect(() => createDevProductHooks({ local: true, namespace: "", factWriter: async () => ({ facts: [] }) }))
      .toThrow(/local fact/i);
  });
});

function productDataset() {
  return locomoRuntime(buildLocomoDatasets([{ sample_id: "synthetic", conversation: {
    session_1: [
      { dia_id: "D1:1", speaker: "Ari", text: "I moved to a new city." },
      { dia_id: "D1:2", speaker: "Ari", text: "Cedar." }
    ],
    session_2: [{ dia_id: "D2:1", speaker: "Bo", text: "I prefer tea." }]
  }, qa: [{ question: "Where did Ari move?", answer: "Cedar", category: 1, evidence: ["D1:1", "D1:2"] }] },
  ], { source: "synthetic-only" })[0]!);
}
function supportedWriter(windows: string[][]): ConversationFactWriter {
  return async (input) => {
    windows.push(input.sources.map((s) => s.turnId));
    expect(input.sources.every((s) => s.role === "user" && s.start === 0 && s.end === s.content.length)).toBe(true);
    expect(JSON.stringify(input)).not.toContain("Where did Ari move?");
    if (input.sources.at(-1)?.turnId !== "D1:2") return { facts: [] };
    const proposal = { subject: "Ari", subjectId: "Ari", relation: "moved to", object: "Cedar",
      content: "Ari moved to Cedar.", kind: "semantic", assertionStatus: "asserted", negated: false, event: true,
      supports: input.sources.map((s) => ({ recordId: s.recordId, start: s.start, end: s.end, quote: s.content })) };
    return { facts: [proposal, { ...proposal, content: "Ari moved to a fabricated city.",
      supports: [{ recordId: "nonexistent", start: 0, end: 3, quote: "Ari" }] }] };
  };
}

describe("concrete M01 and M02 product bindings", () => {
  it("persists only admitted facts, preserves raw records, and packs one fact with two source IDs", async () => {
    const dataset = productDataset();
    const store = new InMemoryMemoryStore({ embedder: null, selector: null });
    await ingestCorpus(store, dataset.runtimeCorpus, { scope: "workspace", workspaceId: "w", runId: "p",
      sourceOrder: dataset.sourceOrder });
    const raw = structuredClone(await store.list());
    const windows: string[][] = [];
    const hooks = createDevProductHooks({ local: true, namespace: "synthetic-fact-v1", factWriter: supportedWriter(windows) });
    // Reverse supplied records to prove source order, not list/creation order, drives the windows.
    await hooks.augmentFacts!(store, [...raw].reverse());
    const all = await store.list();
    expect(all.filter((r) => r.metadata?.fact === undefined)).toEqual(raw);
    const facts = all.filter((r) => r.metadata?.fact !== undefined);
    expect(facts).toHaveLength(1);
    expect(facts[0]?.metadata?.fact).toMatchObject({ version: "conversation-fact/v1", sourceTurnIds: ["D1:1", "D1:2"] });
    expect(evalItemIdOf(facts[0]!)).toBeUndefined();
    expect(evalSourceIdsOf(facts[0]!, raw)).toEqual(["D1:1", "D1:2"]);
    expect(windows).toEqual([["D1:1"], ["D1:1", "D1:2"], ["D2:1"]]);
    const selected = facts.map(result);
    const compact = hooks.pack!(selected, 1000);
    const expected = buildContextPack(selected, { answerFromRecalledEvidence: true, maxEntries: 10, tokenBudget: 1000, strictBudget: true });
    expect(compact.renderedContext).toBe(renderContextPack(expected));
    expect(compact.renderedTokens).toBe(expected.totalEstimatedTokens);
    expect(compact.renderedTokens).toBe(Math.ceil(compact.renderedContext.length / 4));
    const input = buildSelectedAnswerInput("q", "where?", snapshotActualResults(selected, raw),
      { ...arm, ingest: "facts", rendering: "product-compact" }, compact);
    expect(input.records).toHaveLength(1);
    expect(input.sourceIds).toEqual(["D1:1", "D1:2"]);
    const body = JSON.parse(buildSelectedAnswerRequest(input, { model: "synthetic" }).body);
    expect(body.messages[1].content).toBe(`${compact.renderedContext}\n\nQuestion: where?\n\nAnswer:`);
    expect(body.messages[1].content).toContain("Ari moved to Cedar.");
    expect(body.messages[1].content).not.toContain("I moved to a new city.");
  });

  it("uses those bindings through the retrieval candidate path, not just a trace-only pack", async () => {
    const windows: string[][] = [];
    const out = await runDevDatasets([productDataset()], { ...arm, ingest: "facts", rendering: "product-compact" }, local,
      new MemoryContentCache<readonly number[]>(), createDevProductHooks({ local: true,
        namespace: "synthetic-fact-v1", factWriter: supportedWriter(windows) }));
    expect(out.denominator.missing).toBe(0);
    expect(windows).toHaveLength(3);
    const row = out.rows[0]!;
    expect(row.actualTop10?.records.some((r) => r.metadata?.fact !== undefined)).toBe(true);
    expect(row.answerInput?.renderedContext).toContain("Ari moved to Cedar.");
    expect(row.answerInput?.renderedTokens).toBeLessThanOrEqual(arm.renderedTokenBudget);
    expect(row.top10Metrics?.sourceAll).toBe(true);
    expect(out.providerCalls).toBe(0);
  });

  it("refuses malformed participant/role metadata before any writes, and exposes failed local proposals as missing", async () => {
    const dataset = productDataset();
    const store = new InMemoryMemoryStore({ embedder: null, selector: null });
    await expect(ingestCorpus(store, dataset.runtimeCorpus, { scope: "workspace", workspaceId: "w", runId: "p",
      sourceOrder: { ...dataset.sourceOrder, participants: [{ id: "other", name: "Other" }] } })).rejects.toThrow(/source/i);
    expect(await store.list()).toEqual([]);
    const out = await runDevDatasets([dataset], { ...arm, ingest: "facts" }, local,
      new MemoryContentCache<readonly number[]>(), createDevProductHooks({ local: true, namespace: "missing-local-response",
        factWriter: async () => { throw new Error("missing local fact response"); } }));
    expect(out.denominator.missing).toBe(1);
    expect(out.rows[0]?.reason).toMatch(/missing local fact response/);
    expect(out.rows[0]?.answerInput).toBeUndefined();
  });
});

describe("retrieval ranks and category aggregates", () => {
  it("does not renumber observed ranks when the real packer skips an oversized earlier result", () => {
    const dataset = productDataset();
    const raw = [record("D1:1", "x".repeat(2000)), record("D1:2", "Cedar")];
    const actual = snapshotActualResults(raw.map(result), raw);
    const compactArm = { ...arm, rendering: "product-compact" as const, renderedTokenBudget: 100 };
    const packed = createDevProductHooks().pack!(raw.map(result), 100);
    expect(packed.recordIds).toEqual(["D1:2"]);
    const input = buildSelectedAnswerInput("q", "Cedar?", actual, compactArm, packed);
    const actualMetrics = sourceMetrics(actual, dataset, ["D1:2"]);
    const packedMetrics = sourceMetrics(input, dataset, ["D1:2"], actual.records);
    expect(actualMetrics.firstGoldRecordRank).toBe(2);
    expect(packedMetrics.firstGoldRecordRank).toBe(2);
    expect(packedMetrics.reciprocalRank).toBe(0.5);
    expect(packedMetrics.sourceAll).toBe(true);
    expect(sourceMetrics(actual, dataset, ["D1:1"]).sourceAny).toBe(true);
    expect(sourceMetrics(input, dataset, ["D1:1"], actual.records).sourceAny).toBe(false);
    const aggregates = aggregateRetrieval([{ questionId: "q", category: "multi-hop", status: "ok",
      top10Metrics: sourceMetrics(actual, dataset, ["D1:1"]), poolMetrics: sourceMetrics(actual, dataset, ["D1:1"]),
      selectedMetrics: sourceMetrics(input, dataset, ["D1:1"], actual.records) }]);
    expect(aggregates.overall.actualTop10.goldAny.rate).toBe(1);
    expect(aggregates.overall.packedContext.goldAny.rate).toBe(0);
  });

  it("retains missing and excluded rows across two categories with explicit scored denominators", async () => {
    const datasets = isolateLongMemEvalDev(["a", "b_abs", "c", "d_abs"].map((question_id, i) => ({
      question_id, question: "Cedar?", answer: "Cedar", question_type: i === 0 ? "single-session-user" : "multi-session",
      // Upstream evidence IDs must contain 'answer'; has_answer alone cannot label session s.
      haystack_session_ids: ["answer_s"], haystack_sessions: [[{ role: "user", content: "Cedar", has_answer: true }]]
    })));
    const broken = datasets.map((d, i) => i < 2 ? d : { ...d, sourceOrder: { ...d.sourceOrder, conversationId: "" } });
    const out = await runDevDatasets(broken, { ...arm, ingest: "source-ordered" }, local, new MemoryContentCache<readonly number[]>());
    expect(out.denominator).toEqual({ available: 4, returned: 2, missing: 2, retrievalScored: 1,
      retrievalExcluded: 2, retrievalMissing: 1 });
    expect(out.rows.find((r) => r.questionId === "d_abs")?.retrievalExcludedReason).toMatch(/abstention/);
    expect(out.overall.denominator).toEqual(out.denominator);
    expect(out.overall.actualTop10.goldAny).toEqual({ count: 1, denominator: 1, rate: 1 });
    expect(out.overall.actualPool50.goldAll).toEqual({ count: 1, denominator: 1, rate: 1 });
    const single = out.byCategory.find((g) => g.category === "single-session-user")!;
    const multi = out.byCategory.find((g) => g.category === "multi-session")!;
    expect(single.denominator.available).toBe(1);
    expect(multi.denominator).toEqual({ available: 3, returned: 1, missing: 2, retrievalScored: 0,
      retrievalExcluded: 2, retrievalMissing: 1 });
    expect(multi.actualTop10.goldAll).toEqual({ count: 0, denominator: 0, rate: null });
    expect(multi.packedContext.goldAny.rate).toBeNull();
    expect(out.byCategory.reduce((n, g) => n + g.denominator.available, 0)).toBe(4);
  });
});

function longEntry(overrides: Partial<LongMemEvalRawQuestion> = {}): LongMemEvalRawQuestion {
  return { question_id: "example-a", question_type: "multi-session", question: "Which towns were named?",
    answer: "Cedar and Birch", answer_session_ids: ["answer_a", "answer_b"],
    haystack_session_ids: ["answer_a", "answer_b", "noise"], haystack_sessions: [
      [{ role: "user", content: "Cedar", has_answer: true },
        { role: "assistant", content: "ASSISTANT MUST STAY OUT", has_answer: true },
        { role: "user", content: "Tea", has_answer: false }],
      [{ role: "user", content: "Birch", has_answer: true }],
      [{ role: "user", content: "Rain", has_answer: false }]
    ], ...overrides };
}
function rawLong(dataset: DevDataset): MemoryRecord[] {
  return dataset.runtimeCorpus.map((item) => record(item.id, item.text));
}
const digest = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");
const axes = ["annotatedUserTurns", "goldSessions", "legacySessionExpandedTurns"] as const;
const types = ["knowledge-update", "temporal-reasoning", "multi-session", "single-session-user",
  "single-session-assistant", "single-session-preference", "abstention"];
const miss = { any: false, all: false, firstGoldRank: null, reciprocalRank: 0 };
async function withTemp(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "longmem-dev-"));
  try { await body(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
/**
 * Under vitest the CLI's `import()` goes through the test runner's module loader, not Node's. That loader
 * failed on an adapter in the OS temp dir ("Cannot find module '/tmp/longmem-dev-XXXXXX/local.mjs'"), outside
 * this package. A plain `node` run of the CLI imports it natively. Only the adapter module that gets
 * imported lives here; the other inputs and outputs stay in the OS temp dir.
 */
const BENCH_PACKAGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
async function withImportableDir(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(BENCH_PACKAGE, "longmem-dev-adapter-"));
  try { await body(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

describe("externally pinned LongMemEval input and CLI", () => {
  it("checks exact bytes before parsing, and refuses malformed expected digests before reading", async () => {
    await withTemp(async (dir) => {
      const file = path.join(dir, "input.json");
      const bytes = "invalid JSON with private-looking authored text";
      await writeFile(file, bytes);
      await expect(loadPinnedLongMemEvalDev(file, "0".repeat(64))).rejects.toThrow(/digest mismatch/i);
      await expect(loadPinnedLongMemEvalDev(file, digest(bytes))).rejects.toThrow(/JSON array/i);
      await expect(loadPinnedLongMemEvalDev(path.join(dir, "absent"), "bad")).rejects.toThrow(/64.*hex/i);
      try { await loadPinnedLongMemEvalDev(file, digest(bytes)); }
      catch (error) { expect(String(error)).not.toContain("private-looking"); }
    });
  });

  it("loads one explicit JSON array, including abstentions, and binds the full population", async () => {
    await withTemp(async (dir) => {
      const file = path.join(dir, "input-without-extension");
      const entries = [longEntry(), longEntry({ question_id: "b_abs" })];
      const bytes = Buffer.from(JSON.stringify(entries));
      await writeFile(file, bytes);
      const loaded = await loadPinnedLongMemEvalDev(file, digest(bytes).toUpperCase());
      expect(loaded.datasets).toHaveLength(2);
      expect(loaded.input).toEqual({ benchmark: "longmemeval-s", population: "DEV", sourcePath: file,
        expectedSha256: digest(bytes), sha256: digest(bytes), bytes: bytes.length, questionCount: 2,
        questionIdsSha256: idsSha256(["example-a", "b_abs"]), referenceFileMatch: false,
        protocol: "longmemeval-user-turn-dev-v1" });
      await writeFile(file, Buffer.concat([bytes, Buffer.from("\n")]));
      await expect(loadPinnedLongMemEvalDev(file, digest(bytes))).rejects.toThrow(/digest mismatch/i);
      for (const value of [{}, [], [longEntry(), longEntry()], [longEntry({ answer_session_ids: ["absent"] })]]) {
        const invalid = JSON.stringify(value);
        await writeFile(file, invalid);
        await expect(loadPinnedLongMemEvalDev(file, digest(invalid))).rejects.toThrow(/array|population|entry|duplicate/i);
      }
      const jsonl = `${JSON.stringify(longEntry())}\n${JSON.stringify(longEntry({ question_id: "b" }))}`;
      await writeFile(file, jsonl);
      await expect(loadPinnedLongMemEvalDev(file, digest(jsonl))).rejects.toThrow(/JSON array/i);
      expect(() => isolateLongMemEvalDev([longEntry(), longEntry()])).toThrow(/duplicate/i);
    });
  });

  it("validates exclusive flags and pins before adapters, cache or output; preserves the LoCoMo default", async () => {
    await withTemp(async (dir) => {
      const file = path.join(dir, "input.json");
      const adapter = path.join(dir, "must-not-import.mjs");
      const sentinel = path.join(dir, "imported");
      const armFile = path.join(dir, "arm.json");
      const out = path.join(dir, "out");
      const cache = path.join(dir, "cache");
      await writeFile(file, "not JSON");
      await writeFile(armFile, JSON.stringify(arm));
      await writeFile(adapter, `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(sentinel)}, 'imported');\nthrow new Error('ADAPTER IMPORTED');`);
      const shared = ["--embedder-adapter", adapter, "--arm", armFile, "--cache-dir", cache, "--out", out];
      const input = ["--dataset-file", file, "--dataset-sha256", digest("not JSON")];
      const cases: readonly [readonly string[], RegExp][] = [
        [["--benchmark", "unknown"], /benchmark/i],
        [["--benchmark", "longmemeval-s", "--benchmark", "longmemeval-s"], /argument/i],
        [["--benchmark", "longmemeval-s", ...input, "--questions", file], /questions|exclusive/i],
        [["--benchmark", "longmemeval-s", ...input, "--corpus", file], /corpus|exclusive/i],
        [["--benchmark", "locomo", ...input], /dataset|exclusive/i],
        [[...input], /dataset|exclusive/i],
        [["--benchmark", "longmemeval-s", "--dataset-file", file], /dataset-sha256/],
        [["--benchmark", "longmemeval-s", ...input, "--cutoffs", "5,50"], /top10\/pool50/],
        [["--benchmark", "longmemeval-s", ...input, "--dataset-root", dir], /argument/i],
        [["--benchmark", "longmemeval-s", ...input, "--unused"], /argument/i],
        [["--benchmark", "longmemeval-s", "--dataset-file", file, "--dataset-sha256", "0".repeat(64)], /digest mismatch/i],
        [["--benchmark", "longmemeval-s", ...input], /JSON array/i],
        [["--questions", file, "--corpus", file], /Pinned complete DEV798/]
      ];
      for (const [args, error] of cases) {
        await expect(memoryDevMain(["retrieval", ...args, ...shared])).rejects.toThrow(error);
        for (const absent of [sentinel, out, cache]) await expect(stat(absent)).rejects.toMatchObject({ code: "ENOENT" });
      }
      // Even a valid dataset must not import adapters until all flags/arm restrictions are checked.
      const bytes = JSON.stringify([longEntry()]);
      await writeFile(file, bytes);
      const validInput = ["--benchmark", "longmemeval-s", "--dataset-file", file, "--dataset-sha256", digest(bytes)];
      await expect(memoryDevMain(["retrieval", ...validInput, "--embedder-adapter", adapter,
        "--arm", armFile, "--cache-dir", cache])).rejects.toThrow(/--out/);
      await expect(memoryDevMain(["retrieval", ...validInput, ...shared, "--product-adapter", adapter]))
        .rejects.toThrow(/facts/);
      await writeFile(armFile, JSON.stringify({ ...arm, retrieval: { answerTimeSelection: true } }));
      await expect(memoryDevMain(["retrieval", ...validInput, ...shared])).rejects.toThrow(/Paid selection/);
      await expect(stat(sentinel)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("runs the CLI with a synthetic local embedder and emits an immutable create-only report", async () => {
    await withTemp(async (dir) => withImportableDir(async (adapterDir) => {
      const file = path.join(dir, "input.json");
      const adapter = path.join(adapterDir, "local.mjs");
      const armFile = path.join(dir, "arm.json");
      const out = path.join(dir, "out");
      const bytes = JSON.stringify([longEntry(), longEntry({ question_id: "second_abs" })]);
      await writeFile(file, bytes);
      await writeFile(adapter, "export default { local: true, namespace: 'test-local-d2-v1', embedder: { id: 'test-local', embed: async () => [1, 0] } };\n");
      await writeFile(armFile, JSON.stringify({ ...arm, ingest: "source-ordered" }));
      const args = ["retrieval", "--benchmark", "longmemeval-s", "--dataset-file", file,
        "--dataset-sha256", digest(bytes), "--embedder-adapter", adapter, "--arm", armFile,
        "--cache-dir", path.join(dir, "cache"), "--out", out];
      await memoryDevMain(args);
      const reportFile = path.join(out, "retrieval.json");
      const reportBytes = await readFile(reportFile, "utf8");
      const report = JSON.parse(reportBytes) as Awaited<ReturnType<typeof runDevDatasets>> & {
        input: Awaited<ReturnType<typeof loadPinnedLongMemEvalDev>>["input"]
      };
      expect(report.schema).toBe("omega-memory/dev-loop/v2");
      expect(report.input).toMatchObject({ sha256: digest(bytes), questionCount: 2, referenceFileMatch: false });
      expect(report.rows).toHaveLength(2);
      expect(report.denominator.missing).toBe(0);
      expect(report.longMemEval?.schema).toBe("omega-memory/longmemeval-dev-metrics/v1");
      expect(report.providerCalls).toBe(0);
      expect(report.newCandidateJ).toBeNull();
      for (const row of report.rows) {
        expect(row.answerInput?.records.length).toBeLessThanOrEqual(10);
        expect(row.answerInput?.renderedTokens).toBeLessThanOrEqual(arm.renderedTokenBudget);
        expect(row.answerInput?.records.every((r) => ["Cedar", "Tea", "Birch", "Rain"].includes(r.content))).toBe(true);
        expect(row.answerInput?.renderedContext).not.toContain("ASSISTANT MUST STAY OUT");
      }
      expect((await stat(reportFile)).mode & 0o222).toBe(0);
      await expect(memoryDevMain(args)).rejects.toThrow();
      expect(await readFile(reportFile, "utf8")).toBe(reportBytes);
    }));
  });
});

describe("LongMemEval actual-record evidence axes", () => {
  it("separates annotated turns, gold sessions and legacy expansion at actual ranks", () => {
    const dataset = isolateLongMemEvalDev([longEntry()])[0]!;
    expect(dataset.runtimeCorpus.map((r) => r.id)).toEqual(["turn-0", "turn-1", "turn-2", "turn-3"]);
    expect(dataset.sourceOrder.positions.map((p) => p.turnIndex)).toEqual([0, 2, 0, 0]);
    const raw = rawLong(dataset);
    const top = snapshotActualResults([raw[3]!, raw[0]!, raw[1]!].map(result), raw);
    const pool = snapshotActualResults([raw[3]!, raw[0]!, raw[1]!, raw[2]!].map(result), raw);
    const topMetrics = longMemEvalCoverageMetrics(top, dataset);
    const poolMetrics = longMemEvalCoverageMetrics(pool, dataset);
    for (const axis of axes) {
      expect(topMetrics[axis]).toEqual({ any: true, all: false, firstGoldRank: 2, reciprocalRank: 0.5 });
      expect(poolMetrics[axis]).toEqual({ any: true, all: axis !== "legacySessionExpandedTurns",
        firstGoldRank: 2, reciprocalRank: 0.5 });
    }
    const distractor = longMemEvalCoverageMetrics(snapshotActualResults([result(raw[1]!)], raw), dataset);
    expect(distractor.annotatedUserTurns).toEqual(miss);
    expect(distractor.goldSessions.firstGoldRank).toBe(1);
    expect(dataset.longMemEval?.unretrievableExpandedGoldTurnCount).toBe(1);
  });

  it("does not deduplicate sessions or renumber a one-record provenance union", () => {
    const dataset = isolateLongMemEvalDev([longEntry({
      haystack_sessions: [...longEntry().haystack_sessions!.slice(0, 2),
        [{ role: "user", content: "Rain" }, { role: "user", content: "Wind" }]]
    })])[0]!;
    const raw = rawLong(dataset);
    const snapshot = snapshotActualResults([raw[3]!, raw[4]!, raw[0]!].map(result), raw);
    expect(longMemEvalCoverageMetrics(snapshot, dataset).goldSessions.firstGoldRank).toBe(3);
    const fact: MemoryRecord = { ...record("fact", "Cedar and Birch"), metadata: { fact: {
      sourceRecordIds: ["turn-0", "turn-2"], sourceTurnIds: ["turn-0", "turn-2"]
    } } };
    const one = snapshotActualResults([result(fact)], raw);
    expect(one.records).toHaveLength(1);
    expect(longMemEvalCoverageMetrics(one, dataset).goldSessions)
      .toEqual({ any: true, all: true, firstGoldRank: 1, reciprocalRank: 1 });
    const unknown = { ...fact, metadata: { fact: { sourceRecordIds: ["absent"], sourceTurnIds: ["turn-0"] } } };
    expect(() => snapshotActualResults([result(unknown)], raw)).toThrow(/source/);
    expect(() => snapshotActualResults([result({ ...fact, workspaceId: "other" })], raw)).toThrow(/source/);
  });

  it("reports a rank-eleven pool hit but never pads a short return", () => {
    const dataset = isolateLongMemEvalDev([longEntry({ haystack_session_ids: ["noise", "answer_a"],
      answer_session_ids: ["answer_a"], haystack_sessions: [
        Array.from({ length: 10 }, (_, i) => ({ role: "user", content: `Rain ${i}` })),
        [{ role: "user", content: "Cedar", has_answer: true }]
      ] })])[0]!;
    const raw = rawLong(dataset);
    const top = longMemEvalCoverageMetrics(snapshotActualResults(raw.slice(0, 10).map(result), raw), dataset);
    const pool = longMemEvalCoverageMetrics(snapshotActualResults(raw.map(result), raw), dataset);
    for (const axis of axes) {
      expect(top[axis]).toEqual(miss);
      expect(pool[axis]).toEqual({ any: true, all: true, firstGoldRank: 11, reciprocalRank: 1 / 11 });
      expect(longMemEvalCoverageMetrics(snapshotActualResults([result(raw[0]!)], raw), dataset)[axis]).toEqual(miss);
    }
  });

  it("uses independent real search boundaries instead of assuming prefix-consistent cutoffs", async () => {
    const dataset = isolateLongMemEvalDev([longEntry()])[0]!;
    const search = vi.spyOn(InMemoryMemoryStore.prototype, "search").mockImplementation(async function (this: InMemoryMemoryStore, query) {
      expect(query.scopes).toEqual(["workspace"]);
      expect(query.workspaceId).toBe("memory-dev-0");
      const records = await this.list("workspace");
      const id = query.limit === 10 ? "turn-0" : "turn-3";
      return records.filter((r) => evalItemIdOf(r) === id).map(result);
    });
    try {
      const out = await runDevDatasets([dataset], { ...arm, rendering: "product-compact" }, local,
        new MemoryContentCache<readonly number[]>(), { pack: () => ({ recordIds: [], renderedContext: "", renderedTokens: 0 }) });
      expect(search.mock.calls.map(([q]) => q.limit)).toEqual([10, 50]);
      expect(out.denominator.missing).toBe(0);
      const row = out.rows[0]!;
      for (const axis of axes) {
        expect(row.longMemEval?.axes[axis].top10?.any).toBe(true);
        expect(row.longMemEval?.axes[axis].pool50).toEqual(miss);
      }
      expect(row.top10Metrics?.firstGoldRecordRank).toBe(1);
      expect(row.selectedMetrics?.firstGoldRecordRank).toBeNull();
      expect(out.longMemEval?.overall.axes.annotatedUserTurns.top10.mrr).toEqual({ sum: 1, denominator: 1, mean: 1 });
      expect(out.longMemEval?.overall.axes.annotatedUserTurns.pool50.mrr).toEqual({ sum: 0, denominator: 1, mean: 0 });
    } finally { search.mockRestore(); }
  });
});

describe("LongMemEval isolation, hints and denominators", () => {
  it("keeps identical source IDs in fresh question stores and matching workspace searches", async () => {
    const datasets = isolateLongMemEvalDev(["Cedar", "Birch"].map((content, i) => longEntry({
      question_id: `same-source-${i}`, question: content, answer_session_ids: ["answer_a"],
      haystack_session_ids: ["answer_a"], haystack_sessions: [[{ role: "user", content, has_answer: true }]]
    })));
    const seen: MemoryRecord[][] = [];
    const search = vi.spyOn(InMemoryMemoryStore.prototype, "search");
    try {
      const out = await runDevDatasets(datasets, { ...arm, ingest: "source-ordered" }, local,
        new MemoryContentCache<readonly number[]>(), { observeIngest: (records) => { seen.push([...records]); } });
      expect(seen.map((rs) => rs.map((r) => r.content))).toEqual([["Cedar"], ["Birch"]]);
      expect(search.mock.calls.map(([q]) => [q.scopes, q.workspaceId])).toEqual([
        [["workspace"], "memory-dev-0"], [["workspace"], "memory-dev-0"],
        [["workspace"], "memory-dev-1"], [["workspace"], "memory-dev-1"]
      ]);
      expect(() => snapshotActualResults(seen[1]!.map(result), seen[0]!)).toThrow(/source/);
      for (const [i, row] of out.rows.entries()) {
        expect(row.status).toBe("ok");
        expect(row.actualTop10?.records.map((r) => r.content)).toEqual([i === 0 ? "Cedar" : "Birch"]);
        expect(row.actualPool50?.records.map((r) => r.content)).toEqual([i === 0 ? "Cedar" : "Birch"]);
        expect(row.answerInput?.renderedContext).not.toContain(i === 0 ? "Birch" : "Cedar");
        expect(row.longMemEval).toMatchObject({ goldTurnCount: 1, goldSessionCount: 1 });
      }
    } finally { search.mockRestore(); }
  });

  it("indexes only users for assistant questions and keeps dates and scoring hints off runtime inputs", async () => {
    const entry = longEntry({ question_type: "single-session-assistant", question: "Where was tea?",
      question_date: "2026/02/03", answer: "PRIVATE GOLD ANSWER", haystack_dates: ["2026/01/02"],
      answer_session_ids: ["answer_a"], haystack_session_ids: ["answer_a"],
      haystack_sessions: [[{ role: "assistant", content: "DISTINCT ASSISTANT SENTENCE", has_answer: true },
        { role: "user", content: "Tea in Cedar", has_answer: false }]] });
    const dataset = isolateLongMemEvalDev([entry])[0]!;
    const relabelled = isolateLongMemEvalDev([{ ...entry, question_id: "other", answer: "OTHER GOLD",
      answer_session_ids: [], haystack_session_ids: ["changed_label"],
      haystack_sessions: [[{ role: "assistant", content: "DISTINCT ASSISTANT SENTENCE" },
        { role: "user", content: "Tea in Cedar", has_answer: true }]] }])[0]!;
    expect(dataset.runtimeCorpus).toEqual(relabelled.runtimeCorpus);
    expect(dataset.sourceOrder).toEqual(relabelled.sourceOrder);
    expect(dataset.scoring.questions[0]?.referenceDate).toBe("2026/02/03");
    expect(dataset.runtimeCorpus[0]?.timestamp).toBe("2026/01/02");
    expect(dataset.sourceOrder.positions[0]?.turnIndex).toBe(1);
    const documents: string[] = [];
    const queries: string[] = [];
    const sources: string[] = [];
    const stored: string[] = [];
    const embedder: LocalEmbedderAdapter = { ...local, embedder: { id: "hint-check",
      embed: async (text) => { documents.push(text); return [1, 0]; },
      embedQuery: async (text) => { queries.push(text); return [1, 0]; }
    } };
    const hooks = createDevProductHooks({ local: true, namespace: "empty-synthetic-proposals", factWriter: async (input) => {
      sources.push(JSON.stringify(input.sources)); return { facts: [] };
    } });
    const out = await runDevDatasets([dataset], { ...arm, ingest: "facts", retrieval: { mode: "hybrid", strategy: "off" } },
      embedder, new MemoryContentCache<readonly number[]>(), { ...hooks,
        observeIngest: (records) => { stored.push(JSON.stringify(records)); } });
    expect(out.denominator.missing).toBe(0);
    expect(documents).toEqual(["Tea in Cedar"]);
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.every((q) => q === entry.question)).toBe(true);
    expect(sources.length).toBeGreaterThan(0);
    for (const text of [...documents, ...queries, ...sources, ...stored]) {
      for (const hint of ["DISTINCT ASSISTANT SENTENCE", "PRIVATE GOLD ANSWER", "has_answer", "answer_session_ids", "answer_a", "2026/02/03"])
        expect(text).not.toContain(hint);
    }
    expect(out.rows[0]?.longMemEval).toMatchObject({ questionType: "single-session-assistant", goldTurnCount: 0,
      axes: { annotatedUserTurns: { excludedReason: "empty-gold" }, goldSessions: { top10: { any: true, all: true } } } });
  });

  it("retains abstentions only in their reporting bucket with no invented accuracy", async () => {
    const out = await runDevDatasets(isolateLongMemEvalDev([longEntry({ question_id: "q_abs" })]), arm, local,
      new MemoryContentCache<readonly number[]>());
    expect(out.rows[0]?.status).toBe("ok");
    expect(out.rows[0]?.answerInput).toBeDefined();
    expect(out.rows[0]?.longMemEval?.questionType).toBe("multi-session");
    const metrics = out.longMemEval!;
    for (const axis of ["annotatedUserTurns", "goldSessions"] as const) {
      expect(out.rows[0]?.longMemEval?.axes[axis]).toMatchObject({ excludedReason: "abstention" });
      expect(out.rows[0]?.longMemEval?.axes[axis].top10).toBeUndefined();
      expect(metrics.overall.axes[axis].top10.goldAny).toEqual({ count: 0, denominator: 0, rate: null });
    }
    expect(metrics.overall.axes.legacySessionExpandedTurns.denominator.scored).toBe(1);
    expect(metrics.byQuestionType.find((g) => g.questionType === "abstention")?.denominator.available).toBe(1);
    expect(metrics.byQuestionType.find((g) => g.questionType === "multi-session")?.denominator.available).toBe(0);
    expect(out.providerCalls).toBe(0);
    expect(out.newCandidateJ).toBeNull();
    expect(JSON.stringify(metrics)).not.toContain("abstentionAccuracy");
  });

  it("reconciles all type buckets, independent exclusions, missing rows and empty legacy gold", async () => {
    const entries = types.slice(0, 6).map((question_type, i) => longEntry({ question_id: `typed-${i}`, question_type }));
    entries.push(longEntry({ question_id: "q_abs" }), longEntry({ question_id: "unknown", question_type: "new-type" }),
      longEntry({ question_id: "no-turn-gold", question: "Tea", haystack_session_ids: ["answer_a"], answer_session_ids: ["answer_a"],
        haystack_sessions: [[{ role: "user", content: "Tea", has_answer: false }]] }),
      longEntry({ question_id: "empty-sessions", answer_session_ids: [] }), longEntry({ question_id: "failed" }),
      longEntry({ question_id: "failed_abs" }));
    const datasets = isolateLongMemEvalDev(entries).map((d, i) => i >= 10 ? {
      ...d, sourceOrder: { ...d.sourceOrder, conversationId: "" }
    } : d);
    const out = await runDevDatasets(datasets, { ...arm, ingest: "source-ordered" }, local, new MemoryContentCache<readonly number[]>());
    expect(out.rows).toHaveLength(12);
    const metrics = out.longMemEval!;
    expect(metrics).toEqual(aggregateLongMemEval(out.rows));
    expect(metrics.byQuestionType.map((g) => g.questionType)).toEqual([...types, "new-type"]);
    expect(metrics.overall.denominator).toEqual({ available: 12, returned: 10, missing: 2 });
    expect(metrics.overall.axes.annotatedUserTurns.denominator).toEqual({ available: 12, scored: 8, excluded: 3, missingEligible: 1 });
    expect(metrics.overall.axes.goldSessions.denominator).toEqual({ available: 12, scored: 8, excluded: 3, missingEligible: 1 });
    const noTurns = out.rows.find((r) => r.questionId === "no-turn-gold")!.longMemEval!;
    expect(noTurns.axes.annotatedUserTurns.top10).toBeUndefined();
    expect(noTurns.axes.goldSessions.top10?.all).toBe(true);
    const empty = out.rows.find((r) => r.questionId === "empty-sessions")!.longMemEval!;
    expect(empty.axes.goldSessions.excludedReason).toBe("empty-gold");
    expect(empty.axes.legacySessionExpandedTurns.top10).toEqual(miss);
    for (const group of [metrics.overall, ...metrics.byQuestionType]) {
      expect(group.denominator.returned + group.denominator.missing).toBe(group.denominator.available);
      for (const axis of axes) {
        const d = group.axes[axis].denominator;
        expect(d.scored + d.excluded + d.missingEligible).toBe(d.available);
      }
    }
    for (const key of ["available", "returned", "missing"] as const)
      expect(metrics.byQuestionType.reduce((n, g) => n + g.denominator[key], 0)).toBe(metrics.overall.denominator[key]);
    for (const row of out.rows.filter((r) => r.status === "missing")) {
      expect(row.longMemEval?.goldTurnCount).toBe(2);
      for (const axis of axes) expect(row.longMemEval?.axes[axis].top10).toBeUndefined();
    }
    const subset = aggregateLongMemEval(out.rows.filter((r) => r.questionId === "no-turn-gold"));
    expect(subset.overall.axes.annotatedUserTurns.denominator.scored).toBe(0);
    expect(subset.overall.axes.goldSessions.denominator.scored).toBe(1);
    expect(subset.byQuestionType[0]?.axes.goldSessions.top10.mrr.mean).toBeNull();
  });

  it("keeps more-than-k and assistant-only impossibility visible and eligible", async () => {
    const entry = longEntry({ question_id: "many", haystack_session_ids: ["answer_a", "assistant_only"],
      answer_session_ids: ["answer_a", "assistant_only"], haystack_sessions: [
        Array.from({ length: 11 }, (_, i) => ({ role: "user", content: `Cedar town ${i}`, has_answer: true })),
        [{ role: "assistant", content: "ASSISTANT ONLY", has_answer: true }]
      ] });
    const search = vi.spyOn(InMemoryMemoryStore.prototype, "search").mockImplementation(async function (this: InMemoryMemoryStore, query) {
      return (await this.list("workspace")).slice(0, query.limit).map(result);
    });
    try {
      const out = await runDevDatasets(isolateLongMemEvalDev([entry]), arm, local, new MemoryContentCache<readonly number[]>());
      expect(out.rows[0]?.longMemEval?.axes.annotatedUserTurns).toMatchObject({ goldCount: 11, top10: { all: false }, pool50: { all: true } });
      expect(out.rows[0]?.longMemEval?.axes.goldSessions.pool50?.all).toBe(false);
      expect(out.rows[0]?.longMemEval?.axes.legacySessionExpandedTurns.pool50?.all).toBe(false);
      expect(out.longMemEval?.overall.labelDiagnostics).toMatchObject({
        goldCountsOver10: { annotatedUserTurns: 1, legacySessionExpandedTurns: 1 },
        goldCountsOver50: { annotatedUserTurns: 0 }, unretrievableExpandedGold: { rows: 1, units: 1 },
        goldSessionsWithoutUsers: { rows: 1, units: 1 }
      });
      expect(out.longMemEval?.overall.axes.annotatedUserTurns.denominator.scored).toBe(1);
    } finally { search.mockRestore(); }
  });

  it("retains gold sets beyond pool50 instead of shrinking structural denominators", async () => {
    const entry = longEntry({ question_id: "fifty-one", question: "Cedar", answer_session_ids: Array.from({ length: 51 }, (_, i) => `answer_${i}`),
      haystack_session_ids: Array.from({ length: 51 }, (_, i) => `answer_${i}`),
      haystack_sessions: Array.from({ length: 51 }, (_, i) => [{ role: "user", content: `Cedar ${i}`, has_answer: true }]) });
    const search = vi.spyOn(InMemoryMemoryStore.prototype, "search").mockImplementation(async function (this: InMemoryMemoryStore, query) {
      return (await this.list("workspace")).slice(0, query.limit).map(result);
    });
    try {
      const out = await runDevDatasets(isolateLongMemEvalDev([entry]), arm, local, new MemoryContentCache<readonly number[]>());
      expect(out.rows[0]?.actualPool50?.records).toHaveLength(50);
      for (const axis of axes) {
        expect(out.rows[0]?.longMemEval?.axes[axis]).toMatchObject({ goldCount: 51, top10: { all: false }, pool50: { all: false } });
        expect(out.longMemEval?.overall.labelDiagnostics.goldCountsOver10[axis]).toBe(1);
        expect(out.longMemEval?.overall.labelDiagnostics.goldCountsOver50[axis]).toBe(1);
        expect(out.longMemEval?.overall.axes[axis].denominator.scored).toBe(1);
      }
    } finally { search.mockRestore(); }
  });

  it("makes unknown or cross-workspace actual fact supports missing, never numerator credit", async () => {
    for (const crossWorkspace of [false, true]) {
      const search = vi.spyOn(InMemoryMemoryStore.prototype, "search").mockImplementation(async function (this: InMemoryMemoryStore) {
        const raw = (await this.list("workspace"))[0]!;
        return [result({ ...raw, id: "invalid-fact", workspaceId: crossWorkspace ? "other-workspace" : raw.workspaceId!,
          metadata: { fact: { sourceRecordIds: [crossWorkspace ? raw.id : "missing-record"], sourceTurnIds: ["turn-0"] } } })];
      });
      try {
        const out = await runDevDatasets(isolateLongMemEvalDev([longEntry()]), { ...arm, ingest: "source-ordered" }, local,
          new MemoryContentCache<readonly number[]>());
        expect(out.rows[0]?.status).toBe("missing");
        expect(out.rows[0]?.reason).toMatch(/source/);
        expect(out.rows[0]?.longMemEval?.goldSessionCount).toBe(2);
        expect(out.rows[0]?.longMemEval?.axes.goldSessions.top10).toBeUndefined();
        expect(out.longMemEval?.overall.axes.goldSessions.denominator).toEqual({ available: 1, scored: 0, excluded: 0, missingEligible: 1 });
        expect(out.longMemEval?.overall.axes.goldSessions.top10.mrr).toEqual({ sum: 0, denominator: 0, mean: null });
      } finally { search.mockRestore(); }
    }
    const put = vi.spyOn(InMemoryMemoryStore.prototype, "put").mockRejectedValue(new Error("synthetic write refused"));
    try {
      const out = await runDevDatasets(isolateLongMemEvalDev([longEntry()]), arm, local, new MemoryContentCache<readonly number[]>());
      expect(out.rows[0]?.status).toBe("missing");
      expect(out.rows[0]?.reason).toMatch(/synthetic write refused/);
      expect(out.rows[0]?.longMemEval?.goldTurnCount).toBe(2);
      expect(out.rows[0]?.longMemEval?.axes.annotatedUserTurns.top10).toBeUndefined();
    } finally { put.mockRestore(); }
  });

  it("shares only role-aware vectors and retains failure metadata without enabling paid selection", async () => {
    const { answer_session_ids: _labels, ...fallback } = longEntry({ question: "Cedar", haystack_session_ids: ["answer_a"],
      haystack_sessions: [[{ role: "user", content: "Cedar", has_answer: true }]] });
    const datasets = isolateLongMemEvalDev([fallback, { ...fallback, question_id: "second" }]);
    const calls: string[] = [];
    const adapter: LocalEmbedderAdapter = { ...local, embedder: { id: "shared-vectors",
      embed: async () => { calls.push("document"); return [1, 0]; },
      embedQuery: async () => { calls.push("query"); return [1, 0]; }
    } };
    const out = await runDevDatasets(datasets, { ...arm, retrieval: { mode: "hybrid", strategy: "off" } }, adapter,
      new MemoryContentCache<readonly number[]>());
    expect(out.denominator.missing).toBe(0);
    expect(calls.sort()).toEqual(["document", "query"]);
    expect(out.rows[0]?.actualTop10?.records[0]?.workspaceId).not.toBe(out.rows[1]?.actualTop10?.records[0]?.workspaceId);
    expect(out.longMemEval?.overall.labelDiagnostics.fallbackSessionLabelRows).toBe(2);
    const observe = vi.fn();
    await expect(runDevDatasets(datasets, { ...arm, retrieval: { answerTimeSelection: true } }, local,
      new MemoryContentCache<readonly number[]>(), { observeIngest: observe })).rejects.toThrow(/Paid selection/);
    expect(observe).not.toHaveBeenCalled();
    const broken = await runDevDatasets(datasets.slice(0, 1), arm, { ...local, embedder: { id: "broken",
      embed: async () => { throw new Error("synthetic embedding missing"); }
    } }, new MemoryContentCache<readonly number[]>());
    expect(broken.rows[0]?.status).toBe("missing");
    expect(broken.rows[0]?.longMemEval?.goldTurnCount).toBe(1);
    expect(broken.rows[0]?.longMemEval?.axes.goldSessions.top10).toBeUndefined();
    const refused = await runDevDatasets(isolateLongMemEvalDev([longEntry({
      haystack_session_ids: ["answer_a"], answer_session_ids: ["answer_a"],
      haystack_sessions: [[{ role: "user", content: "", has_answer: true }]]
    })]), { ...arm, ingest: "source-ordered" }, local, new MemoryContentCache<readonly number[]>());
    expect(refused.rows[0]?.status).toBe("missing");
    expect(refused.rows[0]?.longMemEval?.goldTurnCount).toBe(1);
    const proposals = await runDevDatasets(datasets.slice(0, 1), { ...arm, ingest: "facts" }, local,
      new MemoryContentCache<readonly number[]>(), createDevProductHooks({ local: true, namespace: "missing-proposal",
        factWriter: async () => { throw new Error("synthetic proposal missing"); } }));
    expect(proposals.rows[0]?.status).toBe("missing");
    expect(proposals.rows[0]?.longMemEval?.axes.goldSessions.top10).toBeUndefined();
  });
});
