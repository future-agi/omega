import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { MemoryRecord } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// Erasure r4 (P2-4): a link audit row is touched by an erase only when it names an erased id (as a link endpoint in before/after, or as the
// link_id of a link that touched it). With includeLinks (the restore scrub and redactMemoryOperations(id, { includeLinks: true })) an
// unrelated live link's audit row (Bo -> Cy) carrying a digest key an earlier release wrote must stay byte-identical. Names are synthetic.

const ADMIN = { userId: "platform-admin" } as const;
const AT = "2026-10-01T00:00:00.000Z";
const SHA = "a".repeat(64);
const BO_CY_ROW = "legacy-link-bo-cy";
const ANA_BO_ROW = "legacy-link-ana-bo";
const DIGEST_KEYS = ["beforeSha256", "afterSha256", "metadataSha256", "payloadSha256", "actorAgentIdSha256", "actorUserIdSha256"];

type Db = { prepare(sql: string): { run(...values: unknown[]): unknown; all(...values: unknown[]): unknown[] } };
const dbOf = (store: SqliteMemoryStore): Db => (store as unknown as { db: Db }).db;

interface Seed { readonly store: SqliteMemoryStore; readonly ana: MemoryRecord; readonly bo: MemoryRecord; readonly cy: MemoryRecord; readonly boCyLinkId: string; readonly anaBoLinkId: string }

describe("an erase touches only the link audit rows that name an erased id (erasure r4, P2-4)", () => {
  it("redactMemoryOperations(ana.id, { includeLinks: true }) leaves Bo and Cy's link audit row byte-identical", { timeout: 60_000 }, async () => {
    await scratch(async (file) => {
      const { store, ana } = await seed(file);
      const before = rawRow(store, BO_CY_ROW);
      expect(before.metadata_json).toContain("afterSha256"); // the fixture is a legacy row that holds a digest key
      await store.redactMemoryOperations(ana.id, { includeLinks: true });
      expect(rawRow(store, BO_CY_ROW)).toEqual(before);
      store.close();
    });
  });

  it("an admin restore of a bundle that names Ana's erased id leaves Bo and Cy's link audit row byte-identical", { timeout: 60_000 }, async () => {
    await scratch(async (file) => {
      const { store, ana } = await seed(file);
      const before = rawRow(store, BO_CY_ROW);
      const bundle = await store.exportSnapshot();
      expect(bundle.erasedIds).toContain(ana.id); // the bundle names Ana's id, so the restore scrub runs with includeLinks
      expect(bundle.records.map((record) => record.id)).not.toContain(ana.id);
      await store.restoreSnapshot(bundle, { actor: ADMIN, allowFingerprintMismatch: true, allowOrgRehome: true, replaceOperations: true });
      expect(rawRow(store, BO_CY_ROW)).toEqual(before);
      store.close();
    });
  });

  it("guard: with no erased id anywhere, a restore round-trips Bo and Cy's link audit row byte-identically", { timeout: 60_000 }, async () => {
    await scratch(async (file) => {
      const { store } = await seed(file, false);
      const before = rawRow(store, BO_CY_ROW);
      const bundle = await store.exportSnapshot();
      expect(bundle.erasedIds).toBeUndefined();
      await store.restoreSnapshot(bundle, { actor: ADMIN, allowFingerprintMismatch: true, allowOrgRehome: true, replaceOperations: true });
      expect(rawRow(store, BO_CY_ROW)).toEqual(before);
      store.close();
    });
  });

  it("control: a link audit row that names Ana's id (the Ana-Bo link) is scrubbed of content and digest keys", { timeout: 60_000 }, async () => {
    await scratch(async (file) => {
      const { store, ana } = await seed(file);
      expect(rawRow(store, ANA_BO_ROW).after_json).toContain(ana.id);
      await store.redactMemoryOperations(ana.id, { includeLinks: true });
      const row = rawRow(store, ANA_BO_ROW), text = JSON.stringify(row);
      expect(row.after_json).toBeNull();
      expect(row.actor_agent_id).toBeNull();
      expect(row.actor_user_id).toBeNull();
      expect(text).not.toContain("ERASURE_CANARY_ANA");
      for (const key of DIGEST_KEYS) expect(text, `digest key ${key} left in the Ana-Bo link row`).not.toContain(key);
      store.close();
    });
  });
});

async function scratch<T>(run: (file: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-link-audit-"));
  try {
    return await run(join(dir, "mem.db"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Every column of one operation row, read raw. */
function rawRow(store: SqliteMemoryStore, id: string): Record<string, unknown> {
  const rows = dbOf(store).prepare("SELECT * FROM omega_memory_operations WHERE id = ?").all(id) as Record<string, unknown>[];
  expect(rows, `operation row ${id}`).toHaveLength(1);
  return { ...rows[0] };
}

/** Ana (erased with her content redacted), Bo and Cy (live, linked Bo -> Cy), an Ana -> Bo link, and legacy link audit rows for both links. */
async function seed(file: string, erase = true): Promise<Seed> {
  const store = await SqliteMemoryStore.open(file, { tenancy: "multi-tenant" });
  const ana = await store.put({ scope: "user", orgId: "acme", ownerId: "ana", content: "Ana keeps ERASURE_CANARY_ANA", tags: [], importance: 0.5 });
  const bo = await store.put({ scope: "user", orgId: "acme", ownerId: "bo", content: "Bo keeps a plain note", tags: [], importance: 0.5 });
  const cy = await store.put({ scope: "user", orgId: "acme", ownerId: "cy", content: "Cy keeps another note", tags: [], importance: 0.5 });
  const boCy = await store.createLink({ sourceId: bo.id, targetId: cy.id, kind: "supports" });
  const anaBo = await store.createLink({ sourceId: ana.id, targetId: bo.id, kind: "supports" });
  const insert = dbOf(store).prepare("INSERT INTO omega_memory_operations (id, kind, created_at, actor_agent_id, actor_user_id, memory_id, block_id, link_id, before_json, after_json, metadata_json) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, NULL, ?, ?)");
  const digests = Object.fromEntries(DIGEST_KEYS.map((key) => [key, SHA]));
  insert.run(BO_CY_ROW, "link.create", AT, "bo-agent", "bo-user", boCy.id, JSON.stringify({ id: boCy.id, sourceId: bo.id, targetId: cy.id, kind: "supports" }), JSON.stringify({ note: "bo-cy note", ...digests }));
  insert.run(ANA_BO_ROW, "link.create", AT, "ana-agent-ERASURE_CANARY_ANA", "ana-user", anaBo.id, JSON.stringify({ id: anaBo.id, sourceId: ana.id, targetId: bo.id, kind: "supports" }), JSON.stringify({ note: "ana-bo note", ...digests }));
  if (erase) expect(await store.delete(ana.id, { allTenants: true, actor: ADMIN, redactContent: true })).toBe(true);
  return { store, ana, bo, cy, boCyLinkId: boCy.id, anaBoLinkId: anaBo.id };
}
