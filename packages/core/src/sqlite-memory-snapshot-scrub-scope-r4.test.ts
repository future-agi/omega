import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { verifiablyDeleteMemory } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// Erasure r4, P3: the snapshot scrub of an erase is scoped to the erased record. (a) A snapshot row that covers the erased record has its OWN
// id, fingerprint and operation chain rewritten, and the erased id's references; another record's content text (a caller's "memv_..." words)
// and caller metadata keys ("operationChain", an object with its own memv_ id) stay. (b) A snapshot row whose metadata is the caller's
// { redacted: true, ...Sha256 } is left alone by an erase that it does not cover; only a row that covers an erased id loses its digests.
// Synthetic names (Ana, Bo); deterministic fixtures, no live provider.

const AT = "2026-10-01T00:00:00.000Z";
const ANA_TEXT = "Ana keeps ERASURE_CANARY_R4_SCOPE_1";
const BO_METADATA = { operationChain: "caller-data", profile: { id: "memv_cafe", fingerprint: "caller-fp-cafe", label: "Bo's own object" }, hashes: ["memb_12ab"] };
const BO_TEXT = "Bo says: see memv_0badc0de and memb_12ab";

type Db = { prepare(sql: string): { run(...values: unknown[]): unknown; all(...values: unknown[]): unknown[] } };
const dbOf = (store: SqliteMemoryStore): Db => (store as unknown as { db: Db }).db;

describe("an erase rewrites only the erased record's share of a snapshot row (erasure r4, P3a)", () => {
  it("keeps Bo's text and caller metadata in a snapshot.create row (its metadata option) that covers Ana, and drops Ana's ref and the row's own fingerprint", { timeout: 60_000 }, async () => {
    await withStore(async (store) => {
      await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: BO_TEXT, tags: ["bo"], importance: 0.5 });
      const ana = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: ANA_TEXT, tags: ["ERASURE_CANARY_R4_SCOPE_2"], importance: 0.5 });
      const made = await store.snapshot({ metadata: { ...BO_METADATA, note: BO_TEXT } });
      const row0 = (await store.listOperations()).find((op) => op.kind === "snapshot.create")!;
      expect(JSON.stringify(row0), "the row covers Ana").toContain(ana.id);
      expect(JSON.stringify(row0)).toContain(made.fingerprint);

      await verifiablyDeleteMemory(store, ana.id);

      const row = (await store.listOperations()).find((op) => op.id === row0.id)!;
      const text = JSON.stringify(row);
      expect(text).not.toContain(made.fingerprint); // the row's own id and fingerprint are gone
      expect(text).not.toContain(made.id);
      expect(text).not.toContain("ERASURE_CANARY_R4_SCOPE_2");
      expect((row.after as { records: Array<Record<string, unknown>> }).records.find((record) => record["id"] === ana.id)).toEqual({ id: ana.id, redacted: true });
      expect(row.metadata).toMatchObject({ ...BO_METADATA, note: BO_TEXT }); // another record's text and the caller's keys are not rewritten
    });
  });

  it("keeps a caller's own operationChain key, memv_ object and memv_ words in a raw snapshot.* row that lists Ana, while the row's own fingerprint and chain go", { timeout: 60_000 }, async () => {
    await withStore(async (store) => {
      const ana = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: ANA_TEXT, tags: ["ERASURE_CANARY_R4_SCOPE_2"], importance: 0.5 });
      const bo = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: BO_TEXT, tags: ["bo"], importance: 0.5 });
      const after = {
        id: "memv_ab12cd34", fingerprint: "ab12cd34", operationChain: { version: 2, hashes: ["a".repeat(64)], head: "a".repeat(64) },
        records: [{ id: ana.id, fingerprint: "0badf00d", tags: ["ERASURE_CANARY_R4_SCOPE_2"] }, { id: bo.id, content: BO_TEXT, metadata: BO_METADATA }]
      };
      insertRaw(store, { id: "raw-snap-covers-ana", kind: "snapshot.create", before: null, after, metadata: { caller: { operationChain: "caller-meta-data" } } });

      await verifiablyDeleteMemory(store, ana.id);

      const row = (await store.listOperations()).find((op) => op.id === "raw-snap-covers-ana")!;
      const text = JSON.stringify(row);
      expect(text).not.toContain("ab12cd34");
      expect(text).not.toContain("0badf00d");
      expect(text).not.toContain("a".repeat(64));
      expect(text).not.toContain("ERASURE_CANARY_R4_SCOPE_2");
      const boRef = (row.after as { records: Array<Record<string, unknown>> }).records.find((record) => record["id"] === bo.id)!;
      expect(boRef["content"]).toBe(BO_TEXT);
      expect(boRef["metadata"]).toEqual(BO_METADATA);
      expect((row.metadata as { caller?: unknown }).caller).toEqual({ operationChain: "caller-meta-data" });
    });
  });
});

describe("an erase strips digests only from a snapshot row that covers an erased id (erasure r4, P3b)", () => {
  const CALLER = { redacted: true, payloadSha256: "caller-keeps-this", beforeSha256: "caller-also-keeps-this", note: "caller's own metadata" };

  it("a snapshot made with the caller's { redacted: true, payloadSha256 } metadata, covering no erased id, is kept byte for byte by an unrelated erase", { timeout: 60_000 }, async () => {
    await withStore(async (store) => {
      await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "Bo keeps a plain note", tags: ["bo"], importance: 0.5 });
      await store.snapshot({ label: "before-ana", metadata: CALLER });
      const ana = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: ANA_TEXT, tags: [], importance: 0.5 });
      const row = (await store.listOperations()).find((op) => op.kind === "snapshot.create" && op.metadata?.["payloadSha256"] === "caller-keeps-this")!;
      expect(row, "the caller's snapshot row").toBeDefined();
      expect(JSON.stringify(row)).not.toContain(ana.id); // it does not cover Ana
      const kept = metadataColumn(store, row.id);

      await verifiablyDeleteMemory(store, ana.id);

      expect(metadataColumn(store, row.id)).toBe(kept);
      expect((await store.listOperations()).find((op) => op.id === row.id)!.metadata).toMatchObject(CALLER);
    });
  });

  it("a raw snapshot row with the caller's { redacted: true, ...Sha256 } metadata and no erased id is kept byte for byte", { timeout: 60_000 }, async () => {
    await withStore(async (store) => {
      const bo = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "Bo keeps a plain note", tags: ["bo"], importance: 0.5 });
      const ana = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: ANA_TEXT, tags: [], importance: 0.5 });
      insertRaw(store, { id: "raw-snap-caller-redacted", kind: "snapshot.restore", before: null, after: { records: [{ id: bo.id, tags: ["bo"] }] }, metadata: CALLER });
      const kept = metadataColumn(store, "raw-snap-caller-redacted");

      await verifiablyDeleteMemory(store, ana.id);

      expect(metadataColumn(store, "raw-snap-caller-redacted")).toBe(kept);
    });
  });

  it("control: a digest-only snapshot row that lists Ana's id loses its digests and keeps its marker and list", { timeout: 60_000 }, async () => {
    await withStore(async (store) => {
      const ana = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: ANA_TEXT, tags: [], importance: 0.5 });
      insertRaw(store, { id: "raw-snap-digest-only", kind: "snapshot.restore", before: null, after: null,
        metadata: { redacted: true, beforeSha256: "d".repeat(64), afterSha256: "e".repeat(64), payloadSha256: "f".repeat(64), erasedRecordIds: [ana.id] } });
      insertRaw(store, { id: "raw-snap-digest-ref", kind: "snapshot.create", before: null, after: { records: [{ id: ana.id, fingerprint: "0badf00d", tags: [] }] },
        metadata: { redacted: true, metadataSha256: "9".repeat(64) } });

      await verifiablyDeleteMemory(store, ana.id);

      const ops = await store.listOperations();
      const listed = ops.find((op) => op.id === "raw-snap-digest-only")!;
      expect(JSON.stringify(listed)).not.toMatch(/[0-9a-f]{64}/);
      expect(listed.metadata).toMatchObject({ redacted: true, erasedRecordIds: [ana.id] });
      const ref = ops.find((op) => op.id === "raw-snap-digest-ref")!;
      expect(JSON.stringify(ref)).not.toMatch(/[0-9a-f]{64}/);
      expect(JSON.stringify(ref)).not.toContain("0badf00d");
      expect(ref.metadata).toMatchObject({ redacted: true });
    });
  });
});

async function withStore(run: (store: SqliteMemoryStore) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-snap-scope-r4-"));
  try {
    const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
    try {
      await run(store);
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}


function insertRaw(store: SqliteMemoryStore, row: { id: string; kind: string; before: unknown; after: unknown; metadata: unknown }): void {
  dbOf(store).prepare("INSERT INTO omega_memory_operations (id, kind, created_at, actor_agent_id, actor_user_id, memory_id, block_id, link_id, before_json, after_json, metadata_json) VALUES (?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?, ?)")
    .run(row.id, row.kind, AT, row.before === null ? null : JSON.stringify(row.before), row.after === null ? null : JSON.stringify(row.after), JSON.stringify(row.metadata));
}

const metadataColumn = (store: SqliteMemoryStore, id: string): string | undefined =>
  (dbOf(store).prepare("SELECT metadata_json FROM omega_memory_operations WHERE id = ?").all(id)[0] as { metadata_json?: string } | undefined)?.metadata_json;
