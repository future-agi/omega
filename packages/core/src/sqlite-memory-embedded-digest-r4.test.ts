import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createMemorySnapshotBundle, verifiablyDeleteMemory, type MemoryBundleOperation, type MemoryRecord } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";
import { restoreEntriesHoldTheBundle } from "./restore-entry-holds-bundle.fixture.js";

// Review r4 P2-2: the snapshot scrub keyed an embedded log entry on its memoryId alone, so a digest-only link.* entry (an earlier release's
// whole-row reduction: `metadata` holds *Sha256 values) and a snapshot.* entry that names an erased id kept their digests inside the
// snapshot.restore entry a restore writes (after.operations of the sealed bundle) and inside an existing snapshot.* row. Fixed: an embedded
// link or snapshot entry that names an erased id (as memoryId, link endpoint, or a version-ref id) keeps only its redaction envelope, no
// *Sha256 key; an entry that names no erased id is left as it is. Deterministic fixtures, synthetic names (Ana, Bo, Cy); no live provider.

const DIGEST_KEYS = ["beforeSha256", "afterSha256", "metadataSha256", "payloadSha256", "actorAgentIdSha256", "actorUserIdSha256"] as const;
const hexOf = (seed: string): string => seed.repeat(64).slice(0, 64);
const ANA_DIGESTS = { redacted: true, beforeSha256: hexOf("a1"), afterSha256: hexOf("a2"), metadataSha256: hexOf("a3"), payloadSha256: hexOf("a4"), actorAgentIdSha256: hexOf("a5"), actorUserIdSha256: hexOf("a6") };
const BO_DIGESTS = { redacted: true, beforeSha256: hexOf("b1"), afterSha256: hexOf("b2"), payloadSha256: hexOf("b3") };
const CANARY = "ERASURE_CANARY_R4_EMBED";
const AT = "2026-10-01T00:00:00.000Z";

type Db = { prepare(sql: string): { run(...values: unknown[]): unknown; all(...values: unknown[]): unknown[] } };
const dbOf = (store: SqliteMemoryStore): Db => (store as unknown as { db: Db }).db;

describe("SQLite restore keeps digests of an erased id out of the embedded link and snapshot entries (r4 P2-2)", () => {
  for (const replaceOperations of [true, false]) {
    it(`replaceOperations ${replaceOperations}: the snapshot.restore entry holds no digest for an embedded link.* or snapshot.* entry naming the erased id`, { timeout: 60_000 }, async () => {
      restoreEntriesHoldTheBundle();
      const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-embed-digest-"));
      try {
        const { store, ana, bo } = await seed(dir);
        try {
          expect((await verifiablyDeleteMemory(store, ana.id)).verified).toBe(true);
          const exported = await store.exportSnapshot();
          const bundle = createMemorySnapshotBundle({ ...exported, erasedIds: [ana.id], operations: [...exported.operations, ...embeddedEntries(ana.id, bo.id, false)] });
          await store.restoreSnapshot(bundle, { replaceOperations, actor: { userId: "platform-admin" }, allowErased: false });

          const embedded = embeddedOperationsOf(restoreRow(store));
          const byId = new Map(embedded.map((entry) => [String(entry.id), entry]));
          expect(digestLeaks(byId, namingIds(false)), "a digest key or value left in an embedded entry that names the erased id").toEqual([]);
          for (const id of namingIds(false)) expect(byId.get(id), `${id}: the entry keeps its envelope`).toMatchObject({ id, kind: ENTRY_KINDS[id] });
          const raw = JSON.stringify(restoreRow(store));
          expect(raw, "no Ana digest anywhere in the snapshot.restore row").not.toMatch(ANA_DIGEST_VALUES);
          expect(raw, "no canary anywhere in the snapshot.restore row").not.toContain(CANARY);
          expect(byId.get("embed-link-bo")?.metadata, "an entry naming no erased id is left as it is").toMatchObject(BO_DIGESTS);
          expect(byId.get("embed-snapshot-bo")?.metadata, "a snapshot entry naming no erased id is left as it is").toMatchObject(BO_DIGESTS);
        } finally { store.close(); }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }

  it.each(["redactMemoryOperations on a live record", "delete with redactContent, then redactMemoryOperations"] as const)("an unrelated later erase of Ana (%s) strips the digests of the embedded entries naming her in an existing snapshot row", { timeout: 60_000 }, async (how) => {
    const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-embed-digest-legacy-"));
    try {
      const { store, ana, bo } = await seed(dir);
      try {
        // An existing snapshot.* row (an earlier release): a bundle-shaped `after` that embeds digest-only entries for Ana and for Bo.
        const entries = embeddedEntries(ana.id, bo.id, true).map((entry) => ({ ...entry, createdAt: AT }));
        dbOf(store).prepare("INSERT INTO omega_memory_operations (id, kind, created_at, actor_agent_id, actor_user_id, memory_id, block_id, link_id, before_json, after_json, metadata_json) VALUES (?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)")
          .run("legacy-embedded-restore", "snapshot.restore", AT, JSON.stringify({ id: "legacy-bundle", operations: entries }), JSON.stringify({ restoredFrom: "legacy" }));
        const before = embeddedOperationsOf(storedRow(store, "legacy-embedded-restore"));
        expect(before.map((entry) => entry.id), "the precondition: the row holds the embedded entries").toEqual(entries.map((entry) => entry.id));

        if (how.startsWith("delete")) expect(await store.delete(ana.id, { redactContent: true })).toBe(true); // lists the id as erased; the log scrub is the redactMemoryOperations call
        expect(await store.redactMemoryOperations(ana.id), "the erase's scrub rewrote rows").toBeGreaterThan(0);

        const row = storedRow(store, "legacy-embedded-restore");
        const byId = new Map(embeddedOperationsOf(row).map((entry) => [String(entry.id), entry]));
        expect(digestLeaks(byId, namingIds(true)), "a digest key or value left in an embedded entry that names the erased id").toEqual([]);
        expect(JSON.stringify(row), "no Ana digest anywhere in the existing row").not.toMatch(ANA_DIGEST_VALUES);
        expect(byId.get("embed-link-bo")?.metadata, "an entry naming no erased id is left as it is").toMatchObject(BO_DIGESTS);
        expect(byId.get("embed-snapshot-bo")?.metadata, "a snapshot entry naming no erased id is left as it is").toMatchObject(BO_DIGESTS);
      } finally { store.close(); }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ---- helpers ----

/** The ids of the embedded entries that name Ana, and the kind each keeps. */
const ENTRY_KINDS: Record<string, string> = {
  "embed-link-member": "link.create", "embed-link-endpoint": "link.delete", "embed-snapshot-ref": "snapshot.create", "embed-snapshot-member": "snapshot.export"
};
const ANA_DIGEST_VALUES = new RegExp(Object.values(ANA_DIGESTS).filter((value): value is string => typeof value === "string").join("|"));
/** For each named entry: the digest keys it still holds, and `<id>: missing` for an entry the row lost. */
function digestLeaks(byId: ReadonlyMap<string, Record<string, unknown>>, ids: readonly string[]): string[] {
  return ids.flatMap((id) => {
    const text = JSON.stringify(byId.get(id) ?? null);
    return DIGEST_KEYS.filter((key) => text.includes(key)).map((key) => `${id}: ${key}`);
  });
}
const namingIds = (withEndpoint: boolean): string[] => Object.keys(ENTRY_KINDS).filter((id) => withEndpoint || id !== "embed-link-endpoint");

/** Digest-only link.* and snapshot.* entries: four name Ana (memoryId, link endpoint, version-ref id, memoryId on a snapshot entry), two name Bo only. */
function embeddedEntries(anaId: string, boId: string, withEndpoint: boolean): MemoryBundleOperation[] {
  const entries = [
    { id: "embed-link-member", kind: "link.create", createdAt: AT, memoryId: anaId, linkId: "link-embed-1", metadata: { ...ANA_DIGESTS } },
    ...(withEndpoint ? [{ id: "embed-link-endpoint", kind: "link.delete", createdAt: AT, linkId: "link-embed-2", after: { id: "link-embed-2", sourceId: anaId, targetId: boId, kind: "supports" }, metadata: { ...ANA_DIGESTS } }] : []),
    { id: "embed-snapshot-ref", kind: "snapshot.create", createdAt: AT, after: { id: "snap_embed", records: [{ id: anaId, tags: [] }] }, metadata: { ...ANA_DIGESTS } },
    { id: "embed-snapshot-member", kind: "snapshot.export", createdAt: AT, memoryId: anaId, metadata: { ...ANA_DIGESTS } },
    { id: "embed-link-bo", kind: "link.create", createdAt: AT, memoryId: boId, linkId: "link-embed-3", metadata: { ...BO_DIGESTS } },
    { id: "embed-snapshot-bo", kind: "snapshot.create", createdAt: AT, after: { id: "snap_embed_bo", records: [{ id: boId, tags: ["bo"] }] }, metadata: { ...BO_DIGESTS } }
  ];
  return entries as unknown as MemoryBundleOperation[];
}

async function seed(dir: string): Promise<{ store: SqliteMemoryStore; ana: MemoryRecord; bo: MemoryRecord }> {
  const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
  const put = (content: string, tags: string[]) => store.put({ scope: "agent", kind: "semantic", agentId: "a1", content, tags, importance: 0.5 });
  const ana = await put(`Ana ${CANARY}`, [CANARY]);
  const bo = await put("Bo keeps a plain note", ["bo"]);
  await put("Cy keeps another note", ["cy"]);
  return { store, ana, bo };
}

interface RawRow { readonly after_json: string | null; readonly metadata_json: string | null }
const storedRow = (store: SqliteMemoryStore, id: string): RawRow => dbOf(store).prepare("SELECT after_json, metadata_json FROM omega_memory_operations WHERE id = ?").all(id)[0] as RawRow;
/** The snapshot.restore row the restore wrote, read raw. */
const restoreRow = (store: SqliteMemoryStore): RawRow => dbOf(store).prepare("SELECT after_json, metadata_json FROM omega_memory_operations WHERE kind = 'snapshot.restore' ORDER BY created_at DESC, rowid DESC").all()[0] as RawRow;
/** `after.operations` of a raw row. */
function embeddedOperationsOf(row: RawRow): Array<Record<string, unknown>> {
  const after = JSON.parse(row.after_json ?? "{}") as { operations?: Array<Record<string, unknown>> };
  return after.operations ?? [];
}
