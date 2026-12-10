import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, searchMemoryRecords } from "./memory.js";
import type { MemorySelector } from "../memory-selection.js";
import type { JsonObject, MemoryQuery, MemoryRecord, MemoryRetrievalPolicy } from "../types.js";

// Synthetic count-only draft. These assertions have not been executed.
type Store = InMemoryMemoryStore | FileMemoryStore;
type Input = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const dirs: string[] = [];
const binding = { scope: "workspace" as const, workspaceId: "keys-workspace", ownerId: "keys-owner",
  orgId: "keys-org", agentId: "keys-agent", sessionId: "keys-session" };
const NOW = "2030-01-03T00:00:00.000Z";
const GENERATION = "33333333-3333-4333-8333-333333333333";
const SOURCE = "synthetic://context-keys";
const DOC = "context-keys";
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const json = (value: unknown) => value as JsonObject;
const options = { embedder: null, lexical: false } as const;
function query(policy: MemoryRetrievalPolicy = {}): MemoryQuery {
  return { ...binding, scopes: ["workspace"], text: "quasar", now: NOW, limit: 20,
    retrieval: { mode: "hybrid", strategy: "off", gistRescue: false, rankFusion: false,
      rankResolution: false, joinCompletion: false, lexicalAssociation: false,
      importanceWeight: 0, recencyWeight: 0, decayWeight: 0, minScore: 1.5, ...policy } };
}
function raw(content: string): Input {
  return { ...binding, kind: "semantic", content, tags: ["visible"], importance: 0.4 };
}
function provenance(chunkId: string, content: string): JsonObject {
  return { documentId: DOC, sourceUri: SOURCE, chunkId, contentHash: `original-${chunkId}`,
    ingestedAt: NOW, contextGeneration: GENERATION, screenedContentSha256: sha(content) };
}
function inputs() {
  const support = raw("neighbor evidence");
  const target = raw("opaque target");
  return {
    support: { ...support, metadata: { ingest: provenance("source", support.content) } },
    target: { ...target, metadata: { ingest: provenance("target", target.content), gist: "quasar quasar",
      contextSidecar: { version: 1, documentId: DOC, sourceUri: SOURCE, chunkId: "target",
        originalContentHash: "original-target", screenedContentSha256: sha(target.content), generation: GENERATION,
        coordinateSpace: "screened-utf16", binding: { ...binding },
        supports: [{ chunkId: "source", originalContentHash: "original-source",
          screenedContentSha256: sha(support.content), start: 0, end: support.content.length }] } } }
  };
}
async function setup(backend: string, selector: MemorySelector | null = null) {
  if (backend === "memory") {
    const reader = new InMemoryMemoryStore({ ...options, selector });
    return { reader, writer: reader as Store, file: undefined };
  }
  const directory = await mkdtemp(join(tmpdir(), "memory-context-keys-g1b2-"));
  dirs.push(directory);
  const file = join(directory, "memory.json");
  return { reader: new FileMemoryStore(file, { ...options, selector }),
    writer: new FileMemoryStore(file, { ...options, selector: null }), file };
}
async function seed(store: Store) {
  const given = inputs();
  const anchor = await store.put(raw("quasar anchor"));
  const support = await store.put(given.support);
  const target = await store.put(given.target);
  return { anchor, support, target, given };
}
function directRecords(): MemoryRecord[] {
  const given = inputs();
  return [given.support, given.target].map((input, index) => ({ ...input,
    id: `synthetic-record-${index}`, createdAt: NOW, updatedAt: NOW }));
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe.each(["memory", "file"])("context keys (%s)", (backend) => {
  it("discovers a raw-absent target before cutoff without gist rescue or embeddings", async () => {
    const { reader } = await setup(backend);
    const { target } = await seed(reader);
    expect((await reader.search(query())).some((row) => row.record.id === target.id)).toBe(false);
    const rows = await reader.search(query({ contextKeys: true }));
    const hit = rows.find((row) => row.record.id === target.id);
    expect(hit).toBeDefined();
    expect(hit?.record).toEqual(target);
    expect(hit?.score).toBe(2);
    expect(hit?.reason).toBe("Matched validated context-sidecar query terms.");
    expect(hit?.signals).toMatchObject({ mode: "contextKeys", contextKeyScore: 2,
      contextKeyOverlap: 1, contextKeyQueryTerms: 1, contextKeySupportCount: 1 });
    expect(rows.filter((row) => row.record.id === target.id)).toHaveLength(1);
    expect((await reader.search({ ...query({ contextKeys: true }), limit: 1 }))).toHaveLength(1);
  });

  it.each(["digest", "removed"] as const)("withdraws key score after %s support invalidation", async (mode) => {
    const { reader, writer } = await setup(backend);
    const { target, support, anchor } = await seed(reader);
    expect((await reader.search(query({ contextKeys: true }))).some((row) => row.record.id === target.id)).toBe(true);
    if (mode === "removed") expect(await writer.delete(support.id)).toBe(true);
    else await writer.applyConsolidationWrite({ ...support, metadata: { ...support.metadata,
      ingest: { ...json(support.metadata!.ingest), screenedContentSha256: sha("wrong digest") } } });
    const rows = await reader.search(query({ contextKeys: true }));
    expect(rows.some((row) => row.record.id === target.id)).toBe(false);
    expect(rows.some((row) => row.record.id === anchor.id)).toBe(true);
    const rawHit = (await reader.search({ ...query({ contextKeys: true }), text: "opaque" }))
      .find((row) => row.record.id === target.id);
    expect(rawHit).toBeDefined();
    expect(rawHit?.signals?.contextKeyScore).toBeUndefined();
    expect(rawHit?.record.metadata?.gist).toBeUndefined();
    expect(rawHit?.record.metadata?.contextSidecar).toBeUndefined();
    expect((await writer.list()).find((record) => record.id === target.id)).toEqual(target);
  });

  it("isolates identical support locators in another tenant", async () => {
    const { reader, writer } = await setup(backend);
    const { target, support, given } = await seed(reader);
    const before = await reader.search(query({ contextKeys: true }));
    expect(before.find((row) => row.record.id === target.id)?.signals?.contextKeyScore).toBe(2);
    await writer.put({ ...given.support, orgId: "other-org" });
    expect(JSON.stringify(await reader.search(query({ contextKeys: true })))).toBe(JSON.stringify(before));
    expect(await writer.delete(support.id)).toBe(true);
    expect((await reader.search(query({ contextKeys: true }))).some((row) => row.record.id === target.id)).toBe(false);
  });

  it.each([false, "rrf", "linear"] as const)("keeps the strict additive cutoff with fusion=%s", async (rankFusion) => {
    const { reader } = await setup(backend);
    const { target } = await seed(reader);
    const below = query({ contextKeys: true, rankFusion, minScore: 2 - 0.000001 });
    const hit = (await reader.search(below)).find((row) => row.record.id === target.id);
    expect(hit).toBeDefined();
    expect(hit?.signals?.contextKeyScore).toBe(2);
    if (rankFusion === false) expect(hit?.score).toBe(2);
    else {
      expect(hit?.signals?.additiveScore).toBe(2);
      expect(json(hit?.signals?.fusion).legs).toEqual([
        expect.objectContaining({ leg: "contextKeys", rawScore: 2 })
      ]);
    }
    expect((await reader.search(query({ contextKeys: true, rankFusion, minScore: 2 })))
      .some((row) => row.record.id === target.id)).toBe(false);
  });

  it("fences discovery dependencies during selection even when the target is not selected", async () => {
    let writer!: Store;
    let support!: MemoryRecord;
    let target!: MemoryRecord;
    let calls = 0;
    const selector: MemorySelector = { async select(request) {
      calls += 1;
      expect(request.candidates.some((candidate) => candidate.ref === target.id)).toBe(true);
      expect(request.candidates.some((candidate) => candidate.ref === support.id)).toBe(false);
      expect(await writer.delete(support.id)).toBe(true);
      return { text: "[m1]" };
    } };
    const fixture = await setup(backend, selector);
    writer = fixture.writer;
    ({ support, target } = await seed(fixture.reader));
    expect((await fixture.reader.search(query({ contextKeys: true }))).some((row) => row.record.id === target.id)).toBe(true);
    const rows = await fixture.reader.search({ ...query({ contextKeys: true, answerTimeSelection: true, selectionPool: 20 }), limit: 1 });
    expect(calls).toBe(1);
    expect(rows).toEqual([]);
    expect((await writer.list()).find((record) => record.id === target.id)).toEqual(target);
  });

  it("keeps unchanged discovery live through selection and file reopen", async () => {
    let target!: MemoryRecord;
    let calls = 0;
    const selector: MemorySelector = { async select(request) {
      calls += 1;
      const index = request.candidates.findIndex((candidate) => candidate.ref === target.id);
      expect(index).toBeGreaterThanOrEqual(0);
      return { text: `[m${index + 1}]` };
    } };
    const { reader, file } = await setup(backend, selector);
    ({ target } = await seed(reader));
    expect((await reader.search(query({ contextKeys: true }))).some((row) => row.record.id === target.id)).toBe(true);
    const rows = await reader.search({ ...query({ contextKeys: true, answerTimeSelection: true, selectionPool: 20 }), limit: 1 });
    expect(calls).toBe(1);
    expect(rows.map((row) => row.record.id)).toEqual([target.id]);
    const reopened = file === undefined ? reader : new FileMemoryStore(file, { ...options, selector: null });
    expect((await reopened.search(query({ contextKeys: true }))).find((row) => row.record.id === target.id)?.score).toBe(2);
  });

  it("CONTROL preserves serialized default-off and exact results for valid and invalid sidecars", async () => {
    const { reader, writer } = await setup(backend);
    const { support, target } = await seed(reader);
    for (const valid of [true, false]) {
      if (!valid) expect(await writer.delete(support.id)).toBe(true);
      const given = { ...query(), text: "opaque" };
      const off = await reader.search({ ...given, retrieval: { ...given.retrieval, contextKeys: false } });
      expect(off.some((row) => row.record.id === target.id)).toBe(true);
      expect(JSON.stringify(await reader.search(given))).toBe(JSON.stringify(off));
      const exact = { ...given, retrieval: { ...given.retrieval, mode: "exact" as const } };
      expect(JSON.stringify(await reader.search({ ...exact, retrieval: { ...exact.retrieval, contextKeys: true } })))
        .toBe(JSON.stringify(await reader.search({ ...exact, retrieval: { ...exact.retrieval, contextKeys: false } })));
      expect(off.every((row) => row.signals?.contextKeyScore === undefined)).toBe(true);
    }
  });
});

describe("context keys direct scorer", () => {
  it.each([false, true])("uses bounded deduplicated coverage with termSpecificity=%s", (termSpecificity) => {
    const records = directRecords();
    const given = { ...query({ contextKeys: true, termSpecificity, minScore: 0.5 }), text: "quasar QUASAR missing" };
    const hit = searchMemoryRecords(records, given)[0];
    expect(hit?.record.id).toBe(records[1]!.id);
    expect(hit?.score).toBe(1);
    expect(hit?.signals).toMatchObject({ contextKeyScore: 1, contextKeyOverlap: 1, contextKeyQueryTerms: 2 });
    expect(searchMemoryRecords(records, { ...given, retrieval: { ...given.retrieval, contextKeys: false } })).toEqual([]);
    expect(searchMemoryRecords([records[1]!], given)).toEqual([]);
    expect(searchMemoryRecords(records, { ...given, text: "" })).toEqual([]);
  });

  it("adds readmission decay once and never repeats it for a raw-positive target", () => {
    const records = directRecords();
    const given = query({ contextKeys: true, importanceWeight: 1 });
    const hit = searchMemoryRecords(records, given)[0];
    expect(hit?.score).toBeCloseTo(2.4);
    expect(hit?.signals?.contextKeyReadmissionDecay).toBeCloseTo(0.4);
    const mixed = { ...given, text: "opaque quasar" };
    const rawHit = searchMemoryRecords(records, { ...mixed, retrieval: { ...mixed.retrieval, contextKeys: false } })[0];
    const combined = searchMemoryRecords(records, mixed)[0];
    expect(combined?.score).toBeCloseTo(rawHit!.score + 1);
    expect(combined?.signals?.contextKeyReadmissionDecay).toBeUndefined();
    expect(combined?.signals?.mode).toBe("hybrid");
  });

  it("rejects unvalidated authored gist and malformed gist without losing a valid control", () => {
    const records = directRecords();
    const given = query({ contextKeys: true });
    expect(searchMemoryRecords(records, given)[0]?.signals?.contextKeyScore).toBe(2);
    const target = records[1]!;
    for (const metadata of [
      { ingest: target.metadata!.ingest!, gist: "quasar" },
      { ...target.metadata, gist: 42 },
      { ...target.metadata, gist: "" },
      { ...target.metadata, contextSidecar: {} }
    ]) expect(searchMemoryRecords([records[0]!, { ...target, metadata }], given)).toEqual([]);
  });
});
