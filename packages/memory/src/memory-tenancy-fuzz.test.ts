/**
 * Tenant isolation as a property: over generated records and identities, no read path of the store
 * (search, the tenant-scoped view's list/delete, a snapshot restore round trip, a file reload) may show one
 * tenant's record to another, and an erasure must leave no trace of the content in the file on disk.
 */
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore, memoryRecordVisibleToScopeIdentity } from "./stores/memory.js";
import { createTenantScopedMemoryStore } from "./memory-tenant-scoped-store.js";
import { verifiablyDeleteMemory } from "./memory-deletion.js";
import type { MemoryRecord, MemoryScope } from "./types.js";

const tempDirs: string[] = [];
afterEach(async () => {
  for (const d of tempDirs.splice(0)) await rm(d, { recursive: true, force: true });
});

// Deterministic PRNG so a failure reproduces.
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}
const SCOPES: MemoryScope[] = ["global", "org", "workspace", "agent", "user", "session"];
const TENANTS = ["t1", "t2", "t3"];

function bindingFor(scope: MemoryScope, tenant: string): Record<string, string> {
  switch (scope) {
    case "org": return { orgId: tenant };
    case "workspace": return { workspaceId: tenant };
    case "user": return { ownerId: tenant };
    case "agent": return { agentId: tenant };
    case "session": return { sessionId: tenant };
    default: return {};
  }
}

async function seed(store: InMemoryMemoryStore | FileMemoryStore, random: () => number, count = 60) {
  const planted: { id: string; scope: MemoryScope; tenant: string; word: string }[] = [];
  for (let i = 0; i < count; i += 1) {
    const scope = SCOPES[Math.floor(random() * SCOPES.length)]!;
    const tenant = TENANTS[Math.floor(random() * TENANTS.length)]!;
    const word = `zorbl${i}x`;
    const record = await store.put({
      scope,
      ...bindingFor(scope, tenant),
      content: `${word} shared secret fact number ${i}`,
      tags: [],
      importance: 0.5
    } as Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">);
    planted.push({ id: record.id, scope, tenant, word });
  }
  return planted;
}

describe("tenant isolation (generated)", () => {
  it("search never returns a record the identity could not own, and always returns the ones it can", async () => {
    for (const seedNo of [1, 2, 3]) {
      const random = rng(seedNo);
      const store = new InMemoryMemoryStore();
      const planted = await seed(store, random);
      for (const tenant of TENANTS) {
        const identity = { ownerId: tenant, orgId: tenant, workspaceId: tenant, agentId: tenant, sessionId: tenant };
        const results = await store.search({ text: "shared secret fact", scopes: SCOPES, limit: 100, ...identity });
        for (const hit of results) {
          // Independent oracle, built from the planted data: global is shared; org/workspace/user/agent need the
          // planted tenant to equal the caller's; a session record also needs an equal owner (both absent), and
          // this identity names an owner, so it sees none.
          const record = planted.find((p) => p.id === hit.record.id)!;
          const allowed = record.scope === "global" || (record.scope !== "session" && record.tenant === tenant);
          expect(allowed, `${tenant} saw ${record.scope}/${hit.record.id} planted for ${record.tenant}`).toBe(true);
        }
        const hitIds = new Set(results.map((r) => r.record.id));
        for (const p of planted.filter((x) => x.scope !== "session" && (x.scope === "global" || x.tenant === tenant))) {
          expect(hitIds.has(p.id), `${tenant} should recall own ${p.scope}`).toBe(true);
        }
      }
    }
  });

  it("a session record is recalled by its session id and owner-less caller only, never by another session or an owner-bound caller", async () => {
    const store = new InMemoryMemoryStore();
    const planted = await seed(store, rng(9));
    const sessions = planted.filter((p) => p.scope === "session");
    expect(sessions.length).toBeGreaterThan(0);
    const mine = await store.search({ text: "shared secret fact", scopes: ["session"], limit: 100, sessionId: "t1" });
    expect(new Set(mine.map((m) => m.record.id))).toEqual(new Set(sessions.filter((s) => s.tenant === "t1").map((s) => s.id)));
    const asOwner = await store.search({ text: "shared secret fact", scopes: ["session"], limit: 100, sessionId: "t1", ownerId: "someone" });
    expect(asOwner).toEqual([]);
  });

  it("an identity-less caller recalls nothing tenant-bound (fail closed)", async () => {
    const store = new InMemoryMemoryStore();
    const planted = await seed(store, rng(7));
    const results = await store.search({ text: "shared secret fact", scopes: SCOPES, limit: 100 });
    const bound = new Set(planted.filter((p) => p.scope !== "global").map((p) => p.id));
    expect(results.filter((r) => bound.has(r.record.id))).toEqual([]);
  });

  it("a tenant-scoped view lists, searches and deletes only its own records", async () => {
    const store = new InMemoryMemoryStore();
    const planted = await seed(store, rng(11));
    const view = createTenantScopedMemoryStore(store, { ownerId: "t1", orgId: "t1", workspaceId: "t1" });
    const foreign = planted.filter((p) => p.tenant !== "t1" && p.scope !== "global" && p.scope !== "agent" && p.scope !== "session");
    expect(foreign.length).toBeGreaterThan(0);
    for (const f of foreign) expect(await view.delete(f.id)).toBe(false);
    expect((await store.list()).length).toBe(planted.length);
    const listed = await view.list();
    expect(listed.every((r) => memoryRecordVisibleToScopeIdentity(r, { ownerId: "t1", orgId: "t1", workspaceId: "t1" }))).toBe(true);
    // A caller cannot widen the view by passing another tenant's ids in the query.
    const widened = await view.search({ text: "shared secret fact", scopes: SCOPES, limit: 100, ownerId: "t2", orgId: "t2", workspaceId: "t2" });
    const foreignIds = new Set(foreign.map((f) => f.id));
    expect(widened.filter((r) => foreignIds.has(r.record.id))).toEqual([]);
  });

  it("isolation survives a snapshot round trip and a file reload", { timeout: 60_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-fuzz-"));
    tempDirs.push(dir);
    const file = join(dir, "mem.json");
    const store = new FileMemoryStore(file);
    const planted = await seed(store, rng(5), 24);
    const reloaded = new FileMemoryStore(file);
    const copy = new InMemoryMemoryStore();
    await copy.restoreSnapshot(await reloaded.exportSnapshot());
    for (const target of [reloaded, copy]) {
      const hits = await target.search({ text: "shared secret fact", scopes: SCOPES, limit: 100, ownerId: "t1", orgId: "t1", workspaceId: "t1" });
      const bad = new Set(planted.filter((p) => ["org", "workspace", "user"].includes(p.scope) && p.tenant !== "t1").map((p) => p.id));
      expect(hits.filter((h) => bad.has(h.record.id))).toEqual([]);
      expect(hits.length).toBeGreaterThan(0);
    }
  });
});

describe("erasure from a file store", () => {
  it("leaves the erased content nowhere on disk, after a reload, or in a snapshot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-erase-"));
    tempDirs.push(dir);
    const file = join(dir, "mem.json");
    const store = new FileMemoryStore(file);
    const doomed = await store.put({ scope: "user", ownerId: "alice", content: "DOOMED-TOKEN-4471 passport", tags: ["pii"], importance: 0.9 });
    await store.put({ scope: "user", ownerId: "alice", content: "kept note about lunch", tags: [], importance: 0.5 });
    const receipt = await verifiablyDeleteMemory(store, doomed.id);
    expect(receipt.deleted).toBe(true);
    expect(receipt.verified).toBe(true);
    expect(receipt.auditContentResidual).toBe(false);
    for (const name of await readdir(dir)) {
      expect(await readFile(join(dir, name), "utf8"), `file ${name}`).not.toContain("DOOMED-TOKEN-4471");
    }
    const reloaded = new FileMemoryStore(file);
    expect((await reloaded.list()).some((r) => r.id === doomed.id)).toBe(false);
    expect(JSON.stringify(await reloaded.exportSnapshot())).not.toContain("DOOMED-TOKEN-4471");
    expect((await reloaded.search({ text: "DOOMED-TOKEN-4471", scopes: ["user"], ownerId: "alice", limit: 10 })).length).toBe(0);
    expect((await reloaded.list()).some((r) => r.content.includes("kept note"))).toBe(true);
  });
});

// ---- secondary identity gates -------------------------------------------------------------------
// A record may carry ids of tenants other than the one its scope is keyed on (a `global` fact written
// by an org's agent, a `user` note recorded inside a workspace). Recall's second family of gates drops a
// record that names a DIFFERENT owner / workspace / agent / session than the query names, whatever its
// scope. T1 FIX2: a non-global record naming an orgId requires the ordinary caller to name that orgId.
// This oracle is independent of the store code: scope key first, then the rule.
type Ids = Partial<Record<"ownerId" | "orgId" | "workspaceId" | "agentId" | "sessionId", string>>;
const ID_FIELDS = ["ownerId", "orgId", "workspaceId", "agentId", "sessionId"] as const;
const PRIMARY_FIELD: Partial<Record<MemoryScope, (typeof ID_FIELDS)[number]>> = {
  user: "ownerId",
  org: "orgId",
  workspace: "workspaceId",
  agent: "agentId",
  session: "sessionId"
};

function oracleVisible(scope: MemoryScope, record: Ids, query: Ids): boolean {
  const primary = PRIMARY_FIELD[scope];
  if (primary !== undefined && (query[primary] === undefined || record[primary] !== query[primary])) return false;
  // session records need the same owner, or none on both
  if (scope === "session" && record.ownerId !== query.ownerId) return false;
  // T1 FIX2: a named organisation requires a matching caller orgId; global remains shared by design.
  if (scope !== "global" && record.orgId !== undefined && record.orgId !== query.orgId) return false;
  for (const field of ["ownerId", "workspaceId", "agentId", "sessionId"] as const) {
    if (query[field] !== undefined && record[field] !== undefined && record[field] !== query[field]) return false;
  }
  return true;
}

describe("secondary identity gates (generated)", () => {
  it("search equals the independent oracle over records carrying any mix of ids, for every identity shape", async () => {
    const random = rng(2026);
    const store = new InMemoryMemoryStore();
    const planted: { id: string; scope: MemoryScope; ids: Ids }[] = [];
    const pick = (prefix: string): string | undefined => (random() < 0.45 ? undefined : `${prefix}${Math.floor(random() * 2)}`);
    for (let i = 0; i < 160; i += 1) {
      const scope = SCOPES[Math.floor(random() * SCOPES.length)]!;
      const ids: Ids = {};
      for (const [field, prefix] of [["ownerId", "u"], ["orgId", "o"], ["workspaceId", "w"], ["agentId", "a"], ["sessionId", "s"]] as const) {
        const value = pick(prefix);
        if (value !== undefined) ids[field] = value;
      }
      // a scope's own key must be present for the record to be addressable at all
      const primary = PRIMARY_FIELD[scope];
      if (primary !== undefined && ids[primary] === undefined) ids[primary] = `${primary[0]}0`;
      const record = await store.put({ scope, ...ids, content: `gate probe number ${i}`, tags: [], importance: 0.5 } as Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">);
      planted.push({ id: record.id, scope, ids });
    }
    let checked = 0;
    for (let q = 0; q < 60; q += 1) {
      const query: Ids = {};
      for (const [field, prefix] of [["ownerId", "u"], ["orgId", "o"], ["workspaceId", "w"], ["agentId", "a"], ["sessionId", "s"]] as const) {
        if (random() < 0.6) query[field] = `${prefix}${Math.floor(random() * 2)}`;
      }
      const hits = new Set((await store.search({ text: "gate probe number", scopes: SCOPES, limit: 500, ...query })).map((h) => h.record.id));
      for (const p of planted) {
        expect(hits.has(p.id), `${p.scope} ${JSON.stringify(p.ids)} vs query ${JSON.stringify(query)}`).toBe(oracleVisible(p.scope, p.ids, query));
        checked += 1;
      }
    }
    expect(checked).toBe(160 * 60);
  });

  it("orgId is a boundary for every scope except global: a record naming one organisation never reaches a caller naming another", async () => {
    const store = new InMemoryMemoryStore();
    const orgNote = await store.put({ scope: "org", orgId: "A", content: "org A note", tags: [], importance: 0.5 });
    const userNote = await store.put({ scope: "user", ownerId: "u", orgId: "A", content: "org A note", tags: [], importance: 0.5 });
    const view = createTenantScopedMemoryStore(store, { ownerId: "u", orgId: "B" });
    expect(memoryRecordVisibleToScopeIdentity(orgNote, { ownerId: "u", orgId: "B" })).toBe(false);
    expect((await view.list()).map((r) => r.id)).not.toContain(orgNote.id);
    expect(await view.delete(orgNote.id)).toBe(false);
    expect((await store.list()).map((r) => r.id)).toContain(orgNote.id);
    // T1 FIX2: a user record naming org A is invisible to org B and to an ordinary caller naming no org.
    expect(memoryRecordVisibleToScopeIdentity(userNote, { ownerId: "u", orgId: "B" })).toBe(false);
    expect(memoryRecordVisibleToScopeIdentity(userNote, { ownerId: "u", orgId: "A" })).toBe(true);
    const globalNote = await store.put({ scope: "global", orgId: "A", content: "shared", tags: [], importance: 0.5 });
    expect(memoryRecordVisibleToScopeIdentity(globalNote, { ownerId: "u", orgId: "B" })).toBe(true);
  });
});
