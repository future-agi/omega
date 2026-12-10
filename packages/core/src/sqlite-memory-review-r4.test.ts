import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createMemorySnapshotBundle, type MemorySnapshotBundle } from "@omega/memory";
import { SqliteMemoryStore } from "./index.js";

// Erased-list r4, review findings: (1) only an administrator's restore carries a bundle's erasedIds onto the list, whatever shape a tenant
// caller's options take; (2) a U+0000 in a link, block or log id is refused like one in a record id, and createLink refuses one; (3) a
// store-written snapshot entry copied into a bundle's log loses its own snapshot id and fingerprint when it names an erased id. Synthetic names.

const ADMIN = { userId: "platform-admin" } as const;
const BO_GONE = "Bo kept BO_GONE_CANARY_REVIEW_R4";
const SUFFIX = "TAILSECRETREVIEWR4";

async function scratch<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "omega-sqlite-review-r4-"));
  try {
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function filesContaining(dir: string, token: string): Promise<string[]> {
  const hits: string[] = [];
  for (const name of await readdir(dir)) if ((await readFile(join(dir, name))).includes(Buffer.from(token))) hits.push(name);
  return hits;
}

describe("only an administrator's restore carries erased ids onto the list (review r4, condition 1)", () => {
  it.each([
    ["the tenant caller's {orgId}", { orgId: "acme" }],
    ["no actor and no identity", {}],
    ["an actor and the restoring organization", { actor: { userId: "ana" }, orgId: "acme" }]
  ])("a multi-tenant restore with %s does not list the bundle's erasedIds or scrub them", { timeout: 60_000 }, async (_name, extra) => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"), { tenancy: "multi-tenant" });
      const ana = await store.put({ scope: "user", orgId: "acme", ownerId: "ana", content: "Ana keeps a plain note", tags: [], importance: 0.5 });
      const boGone = await store.put({ scope: "user", orgId: "globex", ownerId: "bo", content: BO_GONE, tags: [], importance: 0.5 });
      expect(await store.delete(boGone.id, { identity: { orgId: "globex", ownerId: "bo" } })).toBe(true); // a plain delete: not erased, not listed
      const full = await store.exportSnapshot({ allTenants: true, actor: ADMIN });
      const bundle = createMemorySnapshotBundle({ snapshot: full.snapshot, records: full.records.filter((record) => record.id === ana.id), blocks: [], links: full.links, operations: full.operations, erasedIds: [boGone.id] });
      await store.restoreSnapshot(bundle, { replaceOperations: true, allowFingerprintMismatch: true, allowOrgRehome: true, ...extra } as never).catch(() => undefined);
      expect(await store.erasedIds()).not.toContain(boGone.id);
      expect(JSON.stringify(await store.listOperations(undefined, { allTenants: true }))).toContain("BO_GONE_CANARY_REVIEW_R4"); // Bo's history is not scrubbed
      store.close();
    });
  });
});

describe("a U+0000 in a link, block or log id is refused, value-free (review r4, P2-c)", () => {
  const NUL = (id: string) => `${id}\u0000${SUFFIX}`;
  const refused = async (call: () => Promise<unknown>) => {
    let thrown: unknown;
    try { await call(); } catch (error) { thrown = error; }
    expect(thrown, "the call must be refused").toBeInstanceOf(Error);
    expect((thrown as Error).message).not.toContain(SUFFIX);
    expect((thrown as Error).message).not.toContain("\u0000");
  };

  it("createLink refuses a source or target id with a NUL and writes nothing", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      const a = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "a note", tags: [], importance: 0.5 });
      const b = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "b note", tags: [], importance: 0.5 });
      await refused(() => store.createLink({ sourceId: NUL(a.id), targetId: b.id, kind: "supports" }));
      await refused(() => store.createLink({ sourceId: a.id, targetId: NUL(b.id), kind: "supports" }));
      expect(await store.listLinks()).toEqual([]);
      store.close();
      expect(await filesContaining(dir, SUFFIX)).toEqual([]);
    });
  });

  it.each(["link source", "link id", "log memoryId"] as const)("restoreSnapshot refuses a bundle whose %s holds a NUL", { timeout: 60_000 }, async (where) => {
    await scratch(async (dir) => {
      const store = await SqliteMemoryStore.open(join(dir, "mem.db"));
      const a = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "a note", tags: [], importance: 0.5 });
      const b = await store.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "b note", tags: [], importance: 0.5 });
      const link = await store.createLink({ sourceId: a.id, targetId: b.id, kind: "supports" });
      const full = JSON.parse(JSON.stringify(await store.exportSnapshot())) as MemorySnapshotBundle;
      const links = full.links.map((held) => (where === "link source" ? { ...held, sourceId: NUL(a.id) } : where === "link id" ? { ...held, id: NUL(link.id) } : held));
      const operations = full.operations.map((op, index) => (where === "log memoryId" && index === 0 ? { ...op, memoryId: NUL(a.id) } : op));
      const before = JSON.stringify({ links: await store.listLinks(), records: await store.list(undefined) });
      const bundle = createMemorySnapshotBundle({ snapshot: full.snapshot, records: full.records, blocks: [], links, operations });
      await refused(() => store.restoreSnapshot(bundle, { allowFingerprintMismatch: true, replaceOperations: true }));
      expect(JSON.stringify({ links: await store.listLinks(), records: await store.list(undefined) })).toBe(before);
      store.close();
      expect(await filesContaining(dir, SUFFIX)).toEqual([]);
    });
  });
});

describe("a snapshot entry copied into a bundle's log loses its own id and fingerprint (review r4, P3a)", () => {
  it("the restore's snapshot.restore row holds no memv_ id or fingerprint of the nested entry that names an erased id", { timeout: 60_000 }, async () => {
    await scratch(async (dir) => {
      const source = await SqliteMemoryStore.open(join(dir, "source.db"));
      const ana = await source.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "Ana keeps ERASURE_CANARY_NESTED_R4", tags: [], importance: 0.5 });
      const bo = await source.put({ scope: "agent", kind: "semantic", agentId: "a1", content: "Bo keeps a plain note", tags: [], importance: 0.5 });
      await source.snapshot();
      const bundle = JSON.parse(JSON.stringify(await source.exportSnapshot())) as MemorySnapshotBundle;
      source.close();
      const nested = bundle.operations.find((op) => op.kind === "snapshot.create")?.after as { id: string; fingerprint: string } | undefined;
      expect(nested?.id).toMatch(/^memv_/); // the fixture: a store-written snapshot entry in the bundle's log
      const target = await SqliteMemoryStore.open(join(dir, "target.db"));
      await target.recordErasedIds([ana.id]);
      const row = bundle.operations.find((op) => op.kind === "snapshot.create")!; // only the snapshot entry: the other entries hold the record's content and would reduce the restore's row whole
      await target.restoreSnapshot(createMemorySnapshotBundle({ snapshot: bundle.snapshot, records: bundle.records.filter((record) => record.id === bo.id), blocks: [], links: [], operations: [row] }), { allowFingerprintMismatch: true });
      target.close();
      const raw = new DatabaseSync(join(dir, "target.db"));
      const restored = raw.prepare("SELECT after_json FROM omega_memory_operations WHERE kind = 'snapshot.restore'").get() as { after_json: string };
      raw.close();
      expect(restored.after_json).not.toContain(`"${nested!.id}"`);
      expect(restored.after_json).not.toContain("ERASURE_CANARY_NESTED_R4");
    });
  });
});
