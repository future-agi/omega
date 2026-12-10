import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "./memory.js";
import { ingestChunkedDocument } from "../ingest/pipeline.js";
import { memoryGistTextOf } from "../memory-gist.js";
import { MEMORY_SUPERSEDES_METADATA_KEY, memorySupersedesIds } from "../memory-supersession.js";
import type { MemoryEmbedder } from "../embedding.js";
import type { MemorySelectionRequest, MemorySelector } from "../memory-selection.js";
import type { MemoryChunk, MemoryDocument } from "../ingest/types.js";
import type { JsonObject, MemoryQuery, MemoryRecord } from "../types.js";

// Synthetic lifecycle tests, not candidate discovery or model-quality evidence.
type Store = InMemoryMemoryStore | FileMemoryStore;
type Input = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const dirs: string[] = [];
const binding = { scope: "workspace" as const, workspaceId: "g1b-workspace", ownerId: "g1b-owner",
  orgId: "g1b-org", agentId: "g1b-agent", sessionId: "g1b-session" };
const GENERATION = "11111111-1111-4111-8111-111111111111";
const NEXT_GENERATION = "22222222-2222-4222-8222-222222222222";
const GIST = "SUPPORTED_CONTEXT reservation correction";
const SOURCE = "synthetic://g1b-conversation";
const DOC = "g1b-conversation";
const NOW = "2030-01-03T00:00:00.000Z";
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const json = (value: unknown) => value as JsonObject;

function query(gistRescue = true): MemoryQuery {
  return { ...binding, scopes: ["workspace"], text: "ledger", now: NOW, limit: 20,
    retrieval: { mode: "hybrid", strategy: "off", gistRescue, gistCutoff: 2, gistAnchors: 1, gistMargin: true } };
}
function barrier() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { entered, release, async hold() { enter(); await released; } };
}
function embeddings() {
  const documents: string[] = [];
  let hold: { gate: ReturnType<typeof barrier>; gist: boolean } | undefined;
  const vector = (text: string) => text.includes("SUPPORTED_CONTEXT") ? [1, 0] : [0, 1];
  const embedder: MemoryEmbedder = {
    embed(text, kind) { return kind === "query" ? [1, 0] : vector(text); },
    async embedMany(texts, kind) {
      const vectors = texts.map((text) => ({ vector: kind === "query" ? [1, 0] : vector(text) }));
      if (kind === "document") {
        documents.push(...texts);
        if (hold !== undefined && texts.some((text) => text.includes("SUPPORTED_CONTEXT")) === hold.gist) {
          const current = hold;
          hold = undefined;
          await current.gate.hold();
        }
      }
      return vectors;
    }
  };
  return { embedder, documents, pause(gist: boolean) {
    if (hold !== undefined) throw new Error("barrier already armed");
    const gate = barrier(); hold = { gate, gist }; return gate;
  } };
}
async function entered(gate: ReturnType<typeof barrier>, pending: Promise<unknown>) {
  await Promise.race([gate.entered, pending.then(() => { throw new Error("search completed before barrier"); })]);
}
async function setup(backend: string, selector: MemorySelector | null = null) {
  const held = embeddings();
  const options = { embedder: held.embedder, selector, lexical: false } as const;
  if (backend === "memory") {
    const reader = new InMemoryMemoryStore(options);
    return { reader, writer: reader as Store, held, file: undefined };
  }
  const directory = await mkdtemp(join(tmpdir(), "memory-context-sidecar-g1b-"));
  dirs.push(directory);
  const file = join(directory, "memory.json");
  return { reader: new FileMemoryStore(file, options),
    writer: new FileMemoryStore(file, { embedder: null, selector: null, lexical: false }), held, file };
}
function caches(store: Store) {
  return store as unknown as { embeddingIndex: Map<string, number[]>; gistEmbeddingIndex: Map<string, number[]> };
}
function rawInput(content: string, importance = 0.5): Input {
  return { ...binding, kind: "semantic", content, importance, tags: ["visible"],
    metadata: { entities: ["raw-entity"], retained: "raw-provenance" } };
}
function provenance(chunkId: string, content: string): JsonObject {
  return { documentId: DOC, sourceUri: SOURCE, chunkId, contentHash: `original-${chunkId}`,
    ingestedAt: NOW, contextGeneration: GENERATION, screenedContentSha256: sha(content) };
}
function supportRef(chunkId: string, content: string): JsonObject {
  return { chunkId, originalContentHash: `original-${chunkId}`, screenedContentSha256: sha(content), start: 0, end: content.length };
}
function structuralInputs() {
  const support = rawInput("Mina: Friday source evidence", 0);
  const target = rawInput("ledger raw target", 0.1);
  return {
    support: { ...support, metadata: { ...support.metadata, ingest: provenance("source", support.content) } },
    target: { ...target, metadata: { ...target.metadata, ingest: provenance("target", target.content), gist: GIST,
      contextSidecar: { version: 1, documentId: DOC, sourceUri: SOURCE, chunkId: "target",
        originalContentHash: "original-target", screenedContentSha256: sha(target.content), generation: GENERATION,
        coordinateSpace: "screened-utf16", binding: { ...binding },
        supports: [supportRef("source", support.content), supportRef("target", target.content)] } } }
  };
}
async function seed(store: Store, importance: { anchor?: number; target?: number } = {}) {
  const inputs = structuralInputs();
  const anchor = await store.put(rawInput("ledger anchor", importance.anchor ?? 1));
  await store.put(rawInput("ledger distractor", 0.8));
  await store.put(rawInput("ledger spare alpha", 0.6));
  await store.put(rawInput("ledger spare beta", 0.4));
  const support = await store.put(inputs.support);
  const target = await store.put({ ...inputs.target, importance: importance.target ?? inputs.target.importance });
  return { anchor, support, target, inputs };
}
function expectRaw(record: MemoryRecord | undefined, target: MemoryRecord) {
  expect(record).toBeDefined();
  expect(record).toMatchObject({ id: target.id, content: target.content, tags: target.tags,
    metadata: { entities: target.metadata!.entities, retained: "raw-provenance", ingest: target.metadata!.ingest } });
  expect(record!.metadata?.gist).toBeUndefined();
  expect(record!.metadata?.contextSidecar).toBeUndefined();
}
async function expectRawSearch(store: Store, target: MemoryRecord, given = query()) {
  const rows = await store.search(given);
  expectRaw(rows.find((row) => row.record.id === target.id)?.record, target);
  return rows;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe.each(["memory", "file"])("live context sidecar (%s)", (backend) => {
  it("valid v1 gist reranks only already-admitted raw records and remains request-local", async () => {
    const { reader, held } = await setup(backend);
    const { target, anchor } = await seed(reader);
    const raw = await reader.search(query(false));
    expect(raw.findIndex((row) => row.record.id === target.id)).toBeGreaterThanOrEqual(2);
    held.documents.length = 0;
    const rescued = await reader.search(query());
    expect(rescued[0]?.record.id).toBe(anchor.id);
    expect(rescued[1]?.record.id).toBe(target.id);
    expect(rescued.map((row) => row.record.id).sort()).toEqual(raw.map((row) => row.record.id).sort());
    expect(rescued[1]?.record).toMatchObject({ content: target.content, tags: target.tags, metadata: { gist: GIST } });
    expect(held.documents).toContain(GIST);
    expect(memoryGistTextOf(target)).toBe(memoryGistTextOf({ content: target.content, tags: target.tags }));
    expect(caches(reader).gistEmbeddingIndex.has(target.id)).toBe(false);
    expect(caches(reader).embeddingIndex.has(target.id)).toBe(true);
  });

  it("warm cache then support deletion preserves target bytes but suppresses aggregate enrichment", async () => {
    const { reader, writer, held } = await setup(backend);
    const { target, support } = await seed(reader);
    expect((await reader.search(query()))[1]?.record.id).toBe(target.id);
    const rawVector = caches(reader).embeddingIndex.get(target.id);
    expect(await writer.delete(support.id)).toBe(true);
    held.documents.length = 0;
    const raw = await expectRawSearch(reader, target);
    expect(raw[1]?.record.id).not.toBe(target.id);
    expect(held.documents).not.toContain(GIST);
    expect(caches(reader).gistEmbeddingIndex.has(target.id)).toBe(false);
    expect(caches(reader).embeddingIndex.get(target.id)).toEqual(rawVector);
    expect((await writer.list()).find((record) => record.id === target.id)).toEqual(target);
  });

  it.each(["support-content", "target-content", "generation", "original-hash", "digest-claim", "duplicate", "replacement"] as const)(
    "rejects stale or contradictory support identity: %s", async (mode) => {
      const { reader, writer, held } = await setup(backend);
      const { target, support, inputs } = await seed(reader);
      let expected = target;
      if (mode === "duplicate") await writer.put(inputs.support);
      else if (mode === "replacement") {
        await writer.delete(support.id);
        const replacement = await writer.put({ ...inputs.support, metadata: { ...inputs.support.metadata,
          ingest: { ...json(inputs.support.metadata.ingest), contextGeneration: NEXT_GENERATION } } });
        expect(replacement.id).not.toBe(support.id);
      } else if (mode === "target-content") {
        expect(await writer.delete(target.id)).toBe(true);
        expected = await writer.put({ ...inputs.target, content: `${target.content} changed` });
        expect(expected.id).not.toBe(target.id);
      } else if (mode === "support-content") {
        expect(await writer.delete(support.id)).toBe(true);
        const replacement = await writer.put({ ...inputs.support, content: `${support.content} changed` });
        expect(replacement.id).not.toBe(support.id);
      } else {
        const ingest = json(support.metadata!.ingest);
        await writer.applyConsolidationWrite({ ...support,
          metadata: { ...support.metadata, ingest: { ...ingest,
            ...(mode === "generation" ? { contextGeneration: NEXT_GENERATION } : {}),
            ...(mode === "original-hash" ? { contentHash: "changed-original" } : {}),
            ...(mode === "digest-claim" ? { screenedContentSha256: sha("false claim") } : {}) } } });
      }
      await expectRawSearch(reader, expected);
      expect(held.documents).not.toContain(GIST);
    });

  it("rejects duplicate target locators even when only the neighbor is cited", async () => {
    const { reader, writer, held } = await setup(backend);
    const { target, support, inputs } = await seed(reader);
    const sidecar = { ...json(target.metadata!.contextSidecar), supports: [supportRef("source", support.content)] };
    const stored = await writer.applyConsolidationWrite({ ...target,
      metadata: { ...target.metadata, contextSidecar: sidecar } });
    expect((await reader.search(query()))[1]?.record.id).toBe(stored.id);
    const duplicate = await writer.put({ ...inputs.target,
      metadata: { ...inputs.target.metadata, contextSidecar: sidecar } });
    expect(duplicate.id).not.toBe(stored.id);
    const raw = await reader.search(query(false));
    held.documents.length = 0;
    const rows = await expectRawSearch(reader, stored);
    expectRaw(rows.find((row) => row.record.id === duplicate.id)?.record, duplicate);
    expect(rows.map((row) => row.record.id)).toEqual(raw.map((row) => row.record.id));
    expect(held.documents).not.toContain(GIST);
  });

  it.each([
    ["target", "chunkId"], ["target", "originalContentHash"],
    ["support", "chunkId"], ["support", "originalContentHash"]
  ] as const)("rejects a %s missing %s even when both locator and ingest omit it", async (subject, field) => {
    const { reader, writer, held } = await setup(backend);
    const { target, support } = await seed(reader);
    // Neighbor-only support prevents self-citation from masking a malformed target locator.
    const reference = supportRef("source", support.content);
    const sidecar: JsonObject = { ...json(target.metadata!.contextSidecar), supports: [reference] };
    const targetIngest = { ...json(target.metadata!.ingest) };
    const sourceIngest = { ...json(support.metadata!.ingest) };
    const ingestField = field === "chunkId" ? "chunkId" : "contentHash";
    if (subject === "target") {
      delete sidecar[field];
      delete targetIngest[ingestField];
    } else {
      delete reference[field];
      delete sourceIngest[ingestField];
      await writer.applyConsolidationWrite({ ...support,
        metadata: { ...support.metadata, ingest: sourceIngest } });
    }
    const stored = await writer.applyConsolidationWrite({ ...target,
      metadata: { ...target.metadata, ingest: targetIngest, contextSidecar: sidecar } });
    const raw = await reader.search(query(false));
    held.documents.length = 0;
    const rows = await expectRawSearch(reader, stored);
    expect(rows.map((row) => row.record.id)).toEqual(raw.map((row) => row.record.id));
    expect(held.documents).not.toContain(GIST);
    expect((await writer.list()).find((record) => record.id === stored.id)).toEqual(stored);
  });

  it.each(["ownerId", "orgId", "workspaceId", "agentId", "sessionId"] as const)(
    "does not borrow an identical locator from another %s", async (field) => {
      const { reader, writer, held } = await setup(backend);
      const { target, support, inputs } = await seed(reader);
      await writer.delete(support.id);
      await writer.put({ ...inputs.support, [field]: `other-${field}` });
      await expectRawSearch(reader, target);
      expect(held.documents).not.toContain(GIST);
    });

  it.each(["legacy", "unknown-version", "missing-digest", "bad-span", "wrong-source", "wrong-document"] as const)(
    "projects unsupported metadata away without mutating stored raw evidence: %s", async (mode) => {
      const { reader, writer } = await setup(backend);
      const { target } = await seed(reader);
      const sidecar = { ...json(target.metadata!.contextSidecar) };
      if (mode === "legacy") { delete sidecar.version; delete sidecar.screenedContentSha256; }
      if (mode === "unknown-version") sidecar.version = 2;
      if (mode === "missing-digest") delete sidecar.screenedContentSha256;
      if (mode === "bad-span") sidecar.supports = [{ ...supportRef("source", "Mina: Friday source evidence"), end: 9999 }];
      if (mode === "wrong-source") sidecar.sourceUri = "synthetic://other";
      if (mode === "wrong-document") sidecar.documentId = "other-document";
      const stored = await writer.applyConsolidationWrite({ ...target, metadata: { ...target.metadata, contextSidecar: sidecar } });
      for (const given of [query(), query(false), { ...query(), retrieval: { mode: "exact" as const, gistRescue: true } },
        { ...query(), retrieval: { mode: "hybrid" as const, strategy: "off" as const } }]) {
        await expectRawSearch(reader, stored, given);
      }
      expect((await writer.list()).find((record) => record.id === target.id)).toEqual(stored);
    });

  it.each(["tag", "kind", "ttl"] as const)("requires supports to pass the same query admission: %s", async (mode) => {
    const { reader, writer, held } = await setup(backend);
    const { target, support } = await seed(reader);
    let given = query();
    if (mode === "tag") {
      await writer.applyConsolidationWrite({ ...support, tags: ["hidden"] });
      given = { ...given, tags: ["visible"] };
    } else if (mode === "kind") {
      await writer.applyConsolidationWrite({ ...support, kind: "working" });
      given = { ...given, kinds: ["semantic"] };
    } else {
      await writer.applyConsolidationWrite({ ...support, metadata: { ...support.metadata, expiresAt: "2030-01-04T00:00:00.000Z" } });
      expect((await reader.search(given))[1]?.record.id).toBe(target.id);
      // No write/epoch change between warm and expired queries.
      given = { ...given, now: "2030-01-05T00:00:00.000Z" };
    }
    held.documents.length = 0;
    await expectRawSearch(reader, target, given);
    expect(held.documents).not.toContain(GIST);
  });

  it.each(["current", "asOf"] as const)("support supersession follows query time: %s", async (mode) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    try {
      const { reader, writer, held } = await setup(backend);
      const { target, support } = await seed(reader);
      expect((await reader.search(query()))[1]?.record.id).toBe(target.id);
      vi.setSystemTime(new Date("2030-01-02T00:00:00.000Z"));
      const input = rawInput("ledger newer source evidence", 0);
      const newer = await writer.put({ ...input, metadata: { ...input.metadata,
        [MEMORY_SUPERSEDES_METADATA_KEY]: [support.id] } });
      expect(Date.parse(newer.createdAt)).toBeGreaterThan(Date.parse(support.createdAt));
      expect(memorySupersedesIds(newer)).toEqual([support.id]);
      expect(memorySupersedesIds(newer)).not.toContain(target.id);
      // Neither record has a temporal envelope. asOf bypasses link supersession;
      // it does not exclude the replacing record using an earlier replay instant.
      const given: MemoryQuery = mode === "asOf"
        ? { ...query(), asOf: { validTime: NOW, transactionTime: NOW } } : query();
      const raw = await reader.search({ ...given, retrieval: { ...given.retrieval, gistRescue: false } });
      expect(raw.findIndex((row) => row.record.id === target.id)).toBeGreaterThanOrEqual(2);
      held.documents.length = 0;
      const result = await reader.search(given);
      expect(result.some((row) => row.record.id === newer.id)).toBe(true);
      expect(result.map((row) => row.record.id).sort()).toEqual(raw.map((row) => row.record.id).sort());
      if (mode === "current") {
        expect(result.some((row) => row.record.id === support.id)).toBe(false);
        expectRaw(result.find((row) => row.record.id === target.id)?.record, target);
        expect(result.map((row) => row.record.id)).toEqual(raw.map((row) => row.record.id));
        expect(held.documents).not.toContain(GIST);
      } else {
        expect(result[1]?.record.id).toBe(target.id);
        expect(result[1]?.record).toEqual(target);
        expect(result[1]?.record.metadata?.gist).toBe(GIST);
        expect(result[1]?.record.metadata?.contextSidecar).toEqual(target.metadata!.contextSidecar);
      }
      const stored = await writer.list();
      expect(stored.find((record) => record.id === support.id)).toEqual(support);
      expect(stored.find((record) => record.id === target.id)).toEqual(target);
    } finally {
      vi.useRealTimers();
    }
  });

  it("control: plain authored gist is still cached and defaults/exact retain raw ordering", async () => {
    const { reader } = await setup(backend);
    const { target } = await seed(reader);
    const metadata = { ...target.metadata };
    delete metadata.contextSidecar;
    const authored = await reader.applyConsolidationWrite({ ...target, metadata });
    expect(memoryGistTextOf(authored)).toBe(GIST);
    const off = await reader.search(query(false));
    const defaults = await reader.search({ ...query(), retrieval: { mode: "hybrid", strategy: "off" } });
    expect(defaults.map((row) => row.record.id)).toEqual(off.map((row) => row.record.id));
    expect((await reader.search(query()))[1]?.record.id).toBe(target.id);
    expect(caches(reader).gistEmbeddingIndex.has(target.id)).toBe(true);
    const exact = { ...query(), retrieval: { mode: "exact" as const, gistRescue: true } };
    expect((await reader.search(exact)).map((row) => row.record.id)).toEqual(
      (await reader.search({ ...exact, retrieval: { ...exact.retrieval, gistRescue: false } })).map((row) => row.record.id));
  });

  it.each([false, true])("support-only deletion across an embedding await (inside gist=%s)", async (insideGist) => {
    const seen: MemorySelectionRequest[] = [];
    const selector: MemorySelector = { async select(request) { seen.push(request); return { text: "[m1] [m2]" }; } };
    const { reader, writer, held } = await setup(backend, selector);
    const { target, support } = await seed(reader);
    if (insideGist) await reader.search(query(false));
    const set = vi.spyOn(caches(reader).gistEmbeddingIndex, "set");
    const gate = held.pause(insideGist);
    const pending = reader.search({ ...query(), limit: 2,
      retrieval: { ...query().retrieval, answerTimeSelection: true, selectionPool: 20 } });
    try {
      await entered(gate, pending);
      expect(seen).toHaveLength(0);
      expect(await writer.delete(support.id)).toBe(true);
    } finally { gate.release(); }
    const result = await pending;
    expect(seen.length).toBeLessThanOrEqual(1);
    if (!insideGist) expect(held.documents).not.toContain(GIST);
    expect(set.mock.calls.some(([id]) => id === target.id)).toBe(false);
    for (const row of result) if (row.record.id === target.id) expectRaw(row.record, target);
    await expectRawSearch(reader, target);
    expect((await writer.list()).find((record) => record.id === target.id)).toEqual(target);
  });

  it("fences the whole influenced selection when a support disappears during selector completion", async () => {
    let writer!: Store;
    let support!: MemoryRecord;
    const seen: MemorySelectionRequest[] = [];
    const selector: MemorySelector = { async select(request) {
      seen.push(request);
      expect(await writer.delete(support.id)).toBe(true);
      return { text: "[m1] [m2]" };
    } };
    const fixture = await setup(backend, selector);
    writer = fixture.writer;
    const seeded = await seed(fixture.reader);
    support = seeded.support;
    const result = await fixture.reader.search({ ...query(), limit: 2,
      retrieval: { ...query().retrieval, answerTimeSelection: true, selectionPool: 20 } });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.candidates[1]?.ref).toBe(seeded.target.id);
    expect(result).toEqual([]);
    await expectRawSearch(fixture.reader, seeded.target);
    expect((await writer.list()).find((record) => record.id === seeded.target.id)).toEqual(seeded.target);
  });

  it("real producer provenance remains valid after serialization and fails after a supporting abstainer is removed", async () => {
    const { reader, writer, file, held } = await setup(backend);
    const texts = ["Mina: Friday source evidence", "ledger raw target"];
    const document: MemoryDocument = { id: DOC, text: texts.join("\n"), binding, tags: ["visible"],
      provenance: { sourceUri: SOURCE, channel: "synthetic", actor: "synthetic-author" } };
    const chunks: MemoryChunk[] = texts.map((text, index) => ({ id: `${DOC}#${index}`, documentId: DOC,
      index, total: texts.length, text, headingPath: [], charStart: index === 0 ? 0 : texts[0]!.length + 1,
      charEnd: (index === 0 ? 0 : texts[0]!.length + 1) + text.length, tokenEstimate: Math.ceil(text.length / 4),
      contentHash: `original-${index}`, binding, provenance: document.provenance, tags: ["visible"],
      format: "prose", boundary: "prose", rendered: false }));
    await ingestChunkedDocument(document, chunks, { store: reader, writeGate: false,
      contextSidecar(input) {
        if (!input.targetChunkId.endsWith("#1")) return undefined;
        return { narrative: GIST, keys: [], supports: input.chunks.map((chunk) => ({
          chunkId: chunk.chunkId, start: 0, end: chunk.text.length })) };
      } }, { format: "prose", formatEvidence: "declared", formatReason: "synthetic prechunked fixture" });
    const records = await reader.list();
    const target = records.find((record) => record.content === texts[1])!;
    const support = records.find((record) => record.content === texts[0])!;
    expect(target).toBeDefined(); expect(support).toBeDefined();
    expect(support.metadata?.gist).toBeUndefined();
    expect(json(support.metadata!.ingest).contextGeneration).toBe(json(target.metadata!.contextSidecar).generation);
    const reopened = file === undefined ? reader : new FileMemoryStore(file, { embedder: held.embedder, selector: null, lexical: false });
    expect((await reopened.search(query())).find((row) => row.record.id === target.id)?.record.metadata?.gist).toBe(GIST);
    expect(held.documents).toContain(GIST);
    await writer.delete(support.id);
    const after = file === undefined ? reader : new FileMemoryStore(file, { embedder: held.embedder, selector: null, lexical: false });
    const rows = await after.search(query());
    const raw = rows.find((row) => row.record.id === target.id)?.record;
    expect(raw).toMatchObject({ id: target.id, content: target.content, tags: target.tags,
      metadata: { entities: target.metadata!.entities, ingest: target.metadata!.ingest } });
    expect(raw?.metadata?.gist).toBeUndefined();
    expect(raw?.metadata?.contextSidecar).toBeUndefined();
    expect((await writer.list()).find((record) => record.id === target.id)).toEqual(target);
  });
});

describe.each(["memory", "file"])("context sidecar comparison and legacy cache (%s)", (backend) => {
  it("fences a consulted head-floor dependency even when no sidecar target was rescued", async () => {
    let writer!: Store;
    let support!: MemoryRecord;
    const seen: MemorySelectionRequest[] = [];
    const selector: MemorySelector = { async select(request) {
      seen.push(request);
      expect(await writer.delete(support.id)).toBe(true);
      return { text: "[m1] [m2]" };
    } };
    const fixture = await setup(backend, selector);
    writer = fixture.writer;
    const seeded = await seed(fixture.reader, { anchor: 0.9, target: 1 });
    support = seeded.support;
    const target = seeded.target;
    const tail = await writer.put({ ...rawInput("ledger authored tail", 0.05), metadata: { gist: GIST } });
    const given = { ...query(), retrieval: { ...query().retrieval, gistCutoff: 1 } };
    const raw = await fixture.reader.search({ ...given, retrieval: { ...given.retrieval, gistRescue: false } });
    expect(raw[0]?.record.id).toBe(target.id);
    const compared = await fixture.reader.search(given);
    expect(compared.map((row) => row.record.id)).toEqual(raw.map((row) => row.record.id));
    expect(compared.findIndex((row) => row.record.id === tail.id)).toBeGreaterThan(1);
    const result = await fixture.reader.search({ ...given, limit: 2,
      retrieval: { ...given.retrieval, answerTimeSelection: true, selectionPool: 20 } });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.candidates[0]?.ref).toBe(target.id);
    expect(result).toEqual([]);
    await expectRawSearch(fixture.reader, target);
  });

  it.each(["pre-warmed", "empty"] as const)(
    "invalid sidecar bypasses %s ID-only gist cache reads and raw-fallback writes", async (state) => {
      const { reader, writer, held } = await setup(backend);
      const { target, support } = await seed(reader);
      expect(await writer.delete(support.id)).toBe(true);
      // Adopt the file writer's deletion before installing the legacy cache fixture/spies.
      const raw = await expectRawSearch(reader, target, query(false));
      const rawVector = caches(reader).embeddingIndex.get(target.id);
      const cache = caches(reader).gistEmbeddingIndex;
      if (state === "pre-warmed") cache.set(target.id, [1, 0]);
      else expect(cache.has(target.id)).toBe(false);
      const get = vi.spyOn(cache, "get");
      const set = vi.spyOn(cache, "set");
      held.documents.length = 0;
      const rows = await expectRawSearch(reader, target);
      expect(get.mock.calls.some(([id]) => id === target.id)).toBe(false);
      expect(set.mock.calls.some(([id]) => id === target.id)).toBe(false);
      expect(cache.has(target.id)).toBe(false);
      expect(rows.map((row) => row.record.id)).toEqual(raw.map((row) => row.record.id));
      expect(held.documents).not.toContain(GIST);
      expect(caches(reader).embeddingIndex.get(target.id)).toEqual(rawVector);
    });

  it("ignores and removes an old ID-only sidecar cache entry without caching its raw fallback", async () => {
    const { reader, writer, held } = await setup(backend);
    const { target, support } = await seed(reader);
    await reader.search(query(false));
    await writer.delete(support.id);
    // Simulate a legacy entry, not a new cache API: the existing race suite inspects these same maps.
    caches(reader).gistEmbeddingIndex.set(target.id, [1, 0]);
    const set = vi.spyOn(caches(reader).gistEmbeddingIndex, "set");
    held.documents.length = 0;
    const rows = await expectRawSearch(reader, target);
    expect(rows[1]?.record.id).not.toBe(target.id);
    expect(held.documents).not.toContain(GIST);
    expect(caches(reader).gistEmbeddingIndex.has(target.id)).toBe(false);
    expect(set.mock.calls.some(([id]) => id === target.id)).toBe(false);
    expect(caches(reader).embeddingIndex.has(target.id)).toBe(true);
  });
});

describe("context sidecar own-data provenance (memory)", () => {
  it.each([
    ["sidecar", "inherited"], ["sidecar", "accessor"],
    ["support", "inherited"], ["support", "accessor"]
  ] as const)("rejects %s %s fields without invoking getters", async (subject, shape) => {
    const { reader, held } = await setup("memory");
    const { target } = await seed(reader);
    expect((await reader.search(query()))[1]?.record.id).toBe(target.id);
    // Mutate the live in-memory metadata only after put: JSON persistence cannot
    // represent prototypes/accessors and must not normalize away this read-time fixture.
    const sidecar = json(target.metadata!.contextSidecar);
    const object = subject === "sidecar" ? sidecar : (sidecar.supports as JsonObject[])[0]!;
    const field = subject === "sidecar" ? "version" : "chunkId";
    const value = object[field];
    const getter = vi.fn(() => value);
    delete object[field];
    if (shape === "inherited") Object.setPrototypeOf(object, { [field]: value });
    else Object.defineProperty(object, field, { enumerable: true, configurable: true, get: getter });
    expect(getter).not.toHaveBeenCalled();
    held.documents.length = 0;
    const rows = await reader.search(query());
    expect(getter).not.toHaveBeenCalled();
    expectRaw(rows.find((row) => row.record.id === target.id)?.record, target);
    expect(rows[1]?.record.id).not.toBe(target.id);
    expect(held.documents).not.toContain(GIST);
  });
});
