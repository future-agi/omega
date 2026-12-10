/**
 * `applyConsolidationWrite`: the id-preserving write a consolidation apply makes.
 *
 * The CLI's rest-cycle port used to export and restore a whole snapshot for every record it changed.
 * Each restore logged a `snapshot.restore` entry carrying every record's content and no `memoryId`, so
 * the file grew with records x writes and `verifiablyDeleteMemory` could not redact those copies.
 * These tests pin the narrow write that replaced it: one entry per write, keyed by `memoryId`.
 */

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import { FileMemoryStore, InMemoryMemoryStore } from "./stores/memory.js";
import { createBitemporalEnvelope } from "./temporal/index.js";
import type { MemoryRecord } from "./types.js";

let tmp: string;
let file: string;

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "omega-consolidation-write-"));
  file = path.join(tmp, "memory.json");
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

function note(content: string): Omit<MemoryRecord, "id" | "createdAt" | "updatedAt"> {
  return { content, scope: "workspace", workspaceId: "acme", kind: "working", importance: 0.3, tags: [] };
}

async function occurrences(marker: string): Promise<number> {
  return (await readFile(file, "utf8")).split(marker).length - 1;
}

describe("FileMemoryStore.applyConsolidationWrite", () => {
  it("re-writes kind, tags and metadata in place, keeping id and createdAt, as one record.consolidate entry", async () => {
    const store = new FileMemoryStore(file);
    const saved = await store.put(note("Release branch cut."));
    const written = await store.applyConsolidationWrite({
      ...saved,
      kind: "episodic",
      tags: ["replayed"],
      metadata: { _provenance: { fromKind: "working" } }
    });
    expect(written.id).toBe(saved.id);
    expect(written.createdAt).toBe(saved.createdAt);
    expect(written).toMatchObject({ kind: "episodic", tags: ["replayed"], content: "Release branch cut." });

    const reloaded = new FileMemoryStore(file);
    expect((await reloaded.list()).map((record) => [record.id, record.kind])).toEqual([[saved.id, "episodic"]]);
    const operations = await reloaded.listOperations();
    expect(operations.map((operation) => operation.kind)).toEqual(["record.put", "record.consolidate"]);
    expect(operations[1]).toMatchObject({ memoryId: saved.id, before: { kind: "working" }, after: { kind: "episodic" } });
  });

  it("inserts an unknown id under that id, logged as record.put", async () => {
    const store = new FileMemoryStore(file);
    const written = await store.applyConsolidationWrite({ id: "mem_durable_plan_given", ...note("Changelog drafted.") });
    expect(written.id).toBe("mem_durable_plan_given");
    const operations = await new FileMemoryStore(file).listOperations();
    expect(operations).toHaveLength(1);
    expect(operations[0]).toMatchObject({ kind: "record.put", memoryId: "mem_durable_plan_given" });
  });

  it.each([
    ["content", { content: "Rewritten." }],
    ["scope", { scope: "user" as const, ownerId: "ada" }],
    ["workspaceId", { workspaceId: "globex" }],
    ["importance", { importance: 0.9 }]
  ])("refuses a write that changes %s and leaves the store untouched", async (field, change) => {
    const store = new FileMemoryStore(file);
    const saved = await store.put(note("QA sign-off pending."));
    const before = await readFile(file, "utf8");
    await expect(store.applyConsolidationWrite({ ...saved, ...change })).rejects.toThrow(
      new RegExp(`Refusing a consolidation write to memory ${saved.id}: it changes .*${field}`)
    );
    expect(await readFile(file, "utf8")).toBe(before);
    expect((await store.list())[0]).toEqual(saved);
  });

  it("refuses a write that changes the bi-temporal envelope (that is applyTemporalEnvelope's job)", async () => {
    const store = new FileMemoryStore(file);
    const saved = await store.put(note("Prices are in USD."));
    const envelope = createBitemporalEnvelope({
      validFrom: "2026-01-01T00:00:00.000Z",
      validTo: "2026-07-01T00:00:00.000Z",
      recordedAt: "2026-01-01T00:00:00.000Z",
      coverage: "asserted"
    });
    await expect(
      store.applyConsolidationWrite({ ...saved, metadata: { omegaTemporal: JSON.parse(JSON.stringify(envelope)) } })
    ).rejects.toThrow(/metadata\.omegaTemporal/);
  });

  it("refuses a record the read path would reject, before the store is touched", async () => {
    const store = new FileMemoryStore(file);
    const saved = await store.put(note("Benchmarks run nightly."));
    const before = await readFile(file, "utf8");
    await expect(store.applyConsolidationWrite({ ...saved, metadata: { bad: Number.NaN } })).rejects.toThrow(/Refusing to store a memory record/);
    expect(await readFile(file, "utf8")).toBe(before);
  });

  it("grows the file by one record copy per write, not by the whole store", { timeout: 30_000 }, async () => { // 220 writes, each fsyncing the file and its directory: past 5 s under a loaded suite.
    const store = new FileMemoryStore(file);
    const records: MemoryRecord[] = [];
    for (let index = 0; index < 200; index += 1) {
      records.push(await store.put(note(`Working note ${index}: ${"x".repeat(400)}`)));
    }
    const sizeBefore = (await readFile(file, "utf8")).length;
    for (const record of records.slice(0, 20)) {
      await store.applyConsolidationWrite({ ...record, kind: "episodic" });
    }
    const sizeAfter = (await readFile(file, "utf8")).length;
    expect(sizeAfter / sizeBefore).toBeLessThan(1.25);
    const kinds = (await new FileMemoryStore(file).listOperations()).map((operation) => operation.kind);
    expect(kinds.filter((kind) => kind === "record.consolidate")).toHaveLength(20);
    expect(kinds).not.toContain("snapshot.restore");
  });

  it("verifiable erasure reaches the consolidated record and leaves no copy of any erased record", async () => {
    const store = new FileMemoryStore(file);
    const untouched = await store.put(note("Alice PRIVATE-MARKER-A"));
    const consolidated = await store.put(note("Bob PRIVATE-MARKER-B"));
    await store.applyConsolidationWrite({ ...consolidated, kind: "episodic", tags: ["archived"] });

    const erasedA = await verifiablyDeleteMemory(store, untouched.id);
    expect(erasedA.verified).toBe(true);
    expect(await occurrences("PRIVATE-MARKER-A")).toBe(0);

    const erasedB = await verifiablyDeleteMemory(store, consolidated.id);
    expect(erasedB.verified).toBe(true);
    expect(await occurrences("PRIVATE-MARKER-B")).toBe(0);
  });
});

describe("InMemoryMemoryStore.applyConsolidationWrite", () => {
  it("has the file store's contract", async () => {
    const store = new InMemoryMemoryStore();
    const saved = await store.put(note("Release branch cut."));
    const written = await store.applyConsolidationWrite({ ...saved, kind: "episodic" });
    expect(written).toMatchObject({ id: saved.id, createdAt: saved.createdAt, kind: "episodic" });
    await expect(store.applyConsolidationWrite({ ...saved, content: "Rewritten." })).rejects.toThrow(/changes content/);
    const inserted = await store.applyConsolidationWrite({ id: "mem_plan", ...note("New.") });
    expect(inserted.id).toBe("mem_plan");
    expect((await store.listOperations()).map((operation) => operation.kind)).toEqual(["record.put", "record.consolidate", "record.put"]);
  });
});
