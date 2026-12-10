import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createMemorySnapshotBundle, createTenantScopedMemoryStore, exportPortableMemoryBundle, importPortableMemoryBundle, verifiablyDeleteMemory, type MemoryRecord } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// Erased-list r4, condition (1): the erased-id list only ever holds ids the erasing caller was PROVEN to own at erase time, or ids an
// administrator explicitly lists. Tenant Ana (organization acme) must not get tenant Bo's id (organization globex) onto the list, whether
// Bo's record is live or the id has no live record, through a direct erase, a tenant-view erase, a tenant restore or a tenant import.
// The names are synthetic.

const ADMIN = { userId: "platform-admin" } as const;
const ANA = { orgId: "acme", ownerId: "ana" } as const;
const BO = { orgId: "globex", ownerId: "bo" } as const;
const BO_LIVE = "Bo keeps BO_LIVE_CANARY_R4";
const BO_GONE = "Bo kept BO_GONE_CANARY_R4";
const ANA_OWN = "Ana keeps ANA_OWN_CANARY_R4";
const BO_LINK = "bo-link-label-r4";

describe("a tenant cannot put another tenant's id on the erased list (erased-list r4, condition 1)", () => {
  it("(i) a direct redacting erase by Ana of Bo's live record is refused: record intact, id not listed", { timeout: 60_000 }, async () => {
    await withWorld(async ({ store, boLive }) => {
      expect(await store.delete(boLive.id, { redactContent: true, identity: ANA })).toBe(false);
      expect(await store.delete(boLive.id, { redactContent: true, identity: ANA, actor: { userId: "ana" } })).toBe(false);
      expect(await liveIds(store)).toContain(boLive.id);
      await expectNothingOfBoListed(store, [boLive.id]);
      await expectBoHistoryIntact(store);
    });
  });

  it("(i) a direct redacting erase by Ana of an id with no live record (Bo's, or never held) lists nothing", { timeout: 60_000 }, async () => {
    await withWorld(async ({ store, boGone }) => {
      expect(await store.delete(boGone.id, { redactContent: true, identity: ANA })).toBe(false);
      expect(await store.delete("mem_r4-never-held", { redactContent: true, identity: ANA })).toBe(false);
      expect(await store.delete("mem_r4-never-held", { redactContent: true, identity: ANA, actor: { userId: "ana" } })).toBe(false);
      await expectNothingOfBoListed(store, [boGone.id, "mem_r4-never-held"]);
      await expectBoHistoryIntact(store);
    });
  });

  it("(i) control: the administrator's redacting erase of an id with no live record does list it", { timeout: 60_000 }, async () => {
    await withWorld(async ({ store, boGone }) => {
      expect(await store.delete(boGone.id, { redactContent: true, allTenants: true, actor: ADMIN })).toBe(false);
      expect(await store.erasedIds()).toEqual([boGone.id]);
    });
  });

  it("(ii) Ana's verifiablyDeleteMemory through her tenant view of Bo's live record and of Bo's gone id is refused: nothing listed or scrubbed", { timeout: 60_000 }, async () => {
    await withWorld(async ({ store, ana, boLive, boGone }) => {
      const viewA = createTenantScopedMemoryStore(store, ANA);
      for (const id of [boLive.id, boGone.id, "mem_r4-never-held"]) {
        const receipt = await verifiablyDeleteMemory(viewA, id);
        expect(receipt.deleted).toBe(false);
        expect(receipt.verified).toBe(false);
        expect(await viewA.delete(id, { redactContent: true })).toBe(false);
        expect(await (viewA as unknown as { redactMemoryOperations(id: string): Promise<number> }).redactMemoryOperations(id)).toBe(0);
      }
      expect(await liveIds(store)).toContain(boLive.id);
      expect(await liveIds(store)).toContain(ana.id);
      await expectNothingOfBoListed(store, [boLive.id, boGone.id, "mem_r4-never-held"]);
      await expectBoHistoryIntact(store);
    });
  });

  it("(ii) control: Ana's own verified erase through her view lists her id only, and leaves Bo's history alone", { timeout: 60_000 }, async () => {
    await withWorld(async ({ store, ana, boLive, boGone }) => {
      const viewA = createTenantScopedMemoryStore(store, ANA);
      expect((await verifiablyDeleteMemory(viewA, ana.id)).deleted).toBe(true);
      expect(await store.erasedIds()).toEqual([ana.id]);
      expect(await liveIds(store)).toContain(boLive.id);
      await expectNothingOfBoListed(store, [boLive.id, boGone.id], [ana.id]);
      await expectBoHistoryIntact(store);
    });
  });

  it("(iii) a restore by Ana whose bundle's erasedIds names Bo's ids lists none of them", { timeout: 60_000 }, async () => {
    await withWorld(async ({ store, ana, boLive, boGone }) => {
      await anaRestoreNamingBo(store, ana, [boLive.id, boGone.id, "mem_r4-stranger"]);
      await expectNothingOfBoListed(store, [boLive.id, boGone.id], ["mem_r4-stranger"]); // either the tenant restore is refused, or it does not trust the carried list
    });
  });

  it("(iii) a restore by Ana whose bundle's erasedIds names Bo's ids scrubs none of Bo's log history or links", { timeout: 60_000 }, async () => {
    await withWorld(async ({ store, ana, boLive, boGone }) => {
      await anaRestoreNamingBo(store, ana, [boLive.id, boGone.id, "mem_r4-stranger"]);
      await expectBoHistoryIntact(store);
    });
  });

  it("(iii) a tenant view has no restore or erased-list surface at all (administrator-only paths stay on the store)", { timeout: 60_000 }, async () => {
    await withWorld(async ({ store }) => {
      const viewA = createTenantScopedMemoryStore(store, ANA) as unknown as Record<string, unknown>;
      for (const name of ["restoreSnapshot", "exportSnapshot", "erasedIds", "recordErasedIds", "forgetErasedIds", "erasedRecordIdsAmong", "importPortableState"]) expect(viewA[name]).toBeUndefined();
    });
  });

  it("(iv) an import through Ana's view of a bundle naming Bo's ids as erased lists none of them", { timeout: 60_000 }, async () => {
    await withWorld(async ({ store, boLive, boGone }) => {
      const viewA = createTenantScopedMemoryStore(store, ANA);
      const own: MemoryRecord = { id: "mem_r4-import-source", scope: "user", ...ANA, content: "Ana imports a plain note", tags: [], importance: 0.5, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
      const bundle = exportPortableMemoryBundle([own], { operations: [], erasedIds: [boLive.id, boGone.id, "mem_r4-stranger"] } as never);
      const result = await importPortableMemoryBundle(bundle, viewA).then((imported) => imported, () => undefined);
      expect(result === undefined || result.refused || result.imported === 1).toBe(true);
      await expectNothingOfBoListed(store, [boLive.id, boGone.id], ["mem_r4-stranger"]);
      expect(await liveIds(store)).toContain(boLive.id);
      await expectBoHistoryIntact(store);
    });
  });

  it("(iv) an import through Ana's view of a bundle that carries Bo's live record is refused and leaves Bo's record and list alone", { timeout: 60_000 }, async () => {
    await withWorld(async ({ store, boLive }) => {
      const viewA = createTenantScopedMemoryStore(store, ANA);
      const bundle = exportPortableMemoryBundle([boLive], { operations: [], erasedIds: [boLive.id] } as never);
      const result = await importPortableMemoryBundle(bundle, viewA).then((imported) => imported, () => undefined);
      expect(result === undefined || result.refused).toBe(true);
      await expectNothingOfBoListed(store, [boLive.id]);
      expect((await store.list(undefined, { allTenants: true })).filter((record) => ownerOrg(record) === "acme").map((record) => record.content)).not.toContain(BO_LIVE);
      expect(await liveIds(store)).toContain(boLive.id);
      await expectBoHistoryIntact(store);
    });
  });
});

type World = { store: SqliteMemoryStore; ana: MemoryRecord; boLive: MemoryRecord; boGone: MemoryRecord };

/** A multi-tenant store: Ana's record, Bo's live record (with a link), and Bo's plainly deleted record, whose id has no live record but whose history stays in the log. */
async function withWorld(run: (world: World) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-erased-owner-r4-"));
  try {
    const store = await SqliteMemoryStore.open(join(dir, "mem.db"), { tenancy: "multi-tenant" });
    try {
      const ana = await store.put({ scope: "user", ...ANA, content: ANA_OWN, tags: [], importance: 0.5 });
      const boLive = await store.put({ scope: "user", ...BO, content: BO_LIVE, tags: [], importance: 0.5 });
      const boPlain = await store.put({ scope: "user", ...BO, content: "Bo keeps a plain note", tags: [], importance: 0.5 });
      const boGone = await store.put({ scope: "user", ...BO, content: BO_GONE, tags: [], importance: 0.5 });
      await store.createLink({ sourceId: boPlain.id, targetId: boLive.id, kind: "supports", label: BO_LINK });
      expect(await store.delete(boGone.id, { identity: BO })).toBe(true); // a plain delete: no erase, no list entry
      expect(await store.erasedIds()).toEqual([]);
      await expectBoHistoryIntact(store);
      await run({ store, ana, boLive, boGone });
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Ana restores a sealed bundle of her own record, the whole log and links (which name Bo's ids), carrying `erasedIds`, through her identity. Refusal is allowed: the outcome is not asserted. */
async function anaRestoreNamingBo(store: SqliteMemoryStore, ana: MemoryRecord, erasedIds: string[]): Promise<void> {
  const full = await store.exportSnapshot({ allTenants: true, actor: ADMIN });
  const anaRecords = full.records.filter((record) => ownerOrg(record) === "acme");
  expect(anaRecords.map((record) => record.id)).toEqual([ana.id]);
  const bundle = createMemorySnapshotBundle({ snapshot: full.snapshot, records: anaRecords, blocks: [], links: full.links, operations: full.operations, erasedIds });
  await store.restoreSnapshot(bundle, { identity: ANA, replaceOperations: true } as never).catch(() => undefined);
}

function ownerOrg(record: MemoryRecord): string | undefined {
  return (record as { orgId?: string }).orgId;
}

async function liveIds(store: SqliteMemoryStore): Promise<string[]> {
  return (await store.list(undefined, { allTenants: true })).map((record) => record.id);
}

/** The end-of-scenario check: none of Bo's ids is on the list (the list may hold only what the scenario's own control erased). */
async function expectNothingOfBoListed(store: SqliteMemoryStore, boIds: readonly string[], allowed: readonly string[] = []): Promise<void> {
  const listed = await store.erasedIds();
  for (const id of boIds) expect(listed).not.toContain(id);
  expect(listed.filter((id) => !allowed.includes(id))).toEqual([]);
}

/** Bo's content is still in the log and Bo's link is still there: nothing scrubbed it. */
async function expectBoHistoryIntact(store: SqliteMemoryStore): Promise<void> {
  const log = JSON.stringify(await store.listOperations(undefined, { allTenants: true }));
  expect(log).toContain("BO_LIVE_CANARY_R4");
  expect(log).toContain("BO_GONE_CANARY_R4");
  expect(JSON.stringify(await store.listLinks(undefined, { allTenants: true }))).toContain(BO_LINK);
}
