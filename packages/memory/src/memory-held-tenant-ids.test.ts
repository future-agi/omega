/**
 * S4c round 2, the lead's ruling on HELD records: fail closed at read time, never silently rewrite. A record a store already
 * holds whose `orgId`, `ownerId`, `workspaceId`, `agentId`, `sessionId` or scope is not a primitive (an array, as JSON keeps
 * a single-org `put` of `orgId: ["acme"]` written before S4c; an object) is owned by no one: no tenant identity sees,
 * searches, supersedes or deletes it, in either tenancy. The administrator's calls (a list with no identity or with
 * `allTenants: true`) still return it. A store's load keeps it as it is and reports it: one `MemoryHeldTenantIdWarning`
 * naming the count, and, on a file store, `loadReport().heldTenantIds`. The repair (`repairMemoryHeldTenantIds`, behind
 * `omega memory repair-tenant-ids`) is a dry run by default; with an explicit string per held field and `apply: true` it
 * rewrites each record through the boundary, one audited write per record.
 *
 * At 454c5d1c0 (the S4c repair check, MEDIUM 1): in a single-org store an identity naming no organization deleted a record
 * whose `orgId` was `["acme"]` (`memoryNamesOrganization(["acme"])` is false, so it counted as naming none), and a search or
 * list by `{ ownerId: "ada" }` found it, as it found a record whose `workspaceId` or `agentId` was an array when the query
 * named none. Every store family: in-memory, file, SQLite-vector (a driver over real storage), the read-only bundle store and
 * the tenant view.
 */
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import * as memory from "./index.js";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  MemorySnapshotBundleStore,
  SqliteVectorMemoryStore,
  createMemorySnapshotBundle,
  createMemoryVersionSnapshot,
  createTenantScopedMemoryStore,
  type MemoryRecord,
  type MemoryStore
} from "./index.js";

/** An export this round adds, read from the package as it is, so a tree without it fails an assertion, not its import. */
function api<K extends "findMemoryHeldTenantIds" | "repairMemoryHeldTenantIds">(name: K): (typeof memory)[K] {
  const value = (memory as unknown as Record<string, unknown>)[name];
  expect(typeof value, `@omega/memory exports ${name}`).toBe("function");
  return value as (typeof memory)[K];
}
const findMemoryHeldTenantIds: typeof memory.findMemoryHeldTenantIds = (...args) => api("findMemoryHeldTenantIds")(...args);
const repairMemoryHeldTenantIds: typeof memory.repairMemoryHeldTenantIds = (...args) => api("repairMemoryHeldTenantIds")(...args);

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-held-tenant-ids-"));
  dirs.push(dir);
  return dir;
}

const MODES = ["multi-tenant", "single-org"] as const;
type Mode = (typeof MODES)[number];
const NO_LEGS = { embedder: null, lexical: null } as const;
const ADMIN = { userId: "platform-admin" } as const;
const AT = "2026-10-01T00:00:00.000Z";
const record = (id: string, extra: Record<string, unknown>): MemoryRecord =>
  ({ id, scope: "user", ownerId: "ada", orgId: "acme", content: `ada wants refunds by card (${id})`, tags: [], importance: 0.5, createdAt: AT, updatedAt: AT, ...extra }) as unknown as MemoryRecord;
/** The held records (each with one field JSON keeps as an array or an object) and one honest record, ada's. */
const HELD: ReadonlyArray<readonly [string, MemoryRecord]> = [
  ['orgId ["acme"]', record("mem-held-org", { orgId: ["acme"] })],
  ['agentId ["bot"]', record("mem-held-agent", { agentId: ["bot"] })],
  ['sessionId { id: "s1" }', record("mem-held-session", { sessionId: { id: "s1" } })],
  ['ownerId { name: "ada" } and orgId ["acme"]', record("mem-held-two", { ownerId: { name: "ada" }, orgId: ["acme"] })]
];
const HONEST = record("mem-honest", {});
const HELD_IDS = HELD.map(([, held]) => held.id);

/** What each tenant decision answers about the held records, for every identity that could have reached one. */
async function decisions(store: MemoryStore, mode: Mode): Promise<Record<string, unknown>> {
  const identities = mode === "multi-tenant" ? [{ ownerId: "ada", orgId: "acme" }] : [{ ownerId: "ada", orgId: "acme" }, { ownerId: "ada" }];
  const out: Record<string, unknown> = {};
  for (const identity of identities) {
    const key = JSON.stringify(identity);
    out[`search ${key}`] = (await store.search({ text: "ada wants refunds by card", scopes: ["user"], ...identity, limit: 20 })).map((hit) => hit.record.id).sort();
    out[`list ${key}`] = (await store.list(undefined, { identity })).map((found) => found.id).sort();
    const deletes: boolean[] = [];
    for (const id of HELD_IDS) deletes.push(await store.delete(id, { identity }));
    out[`delete ${key}`] = deletes;
  }
  return out;
}
const expected = (mode: Mode) =>
  Object.fromEntries(
    (mode === "multi-tenant" ? [{ ownerId: "ada", orgId: "acme" }] : [{ ownerId: "ada", orgId: "acme" }, { ownerId: "ada" }]).flatMap((identity) => {
      const key = JSON.stringify(identity);
      // T1 FIX2: only ada's acme identity sees the honest record; no identity sees a held record.
      const visible = identity.orgId === HONEST.orgId ? [HONEST.id] : [];
      return [[`search ${key}`, visible], [`list ${key}`, visible], [`delete ${key}`, HELD_IDS.map(() => false)]];
    })
  );

/** Collect the process warnings a call emits. */
async function warnings(call: () => Promise<unknown>): Promise<Error[]> {
  const seen: Error[] = [];
  const listener = (warning: Error) => seen.push(warning);
  process.on("warning", listener);
  try {
    await call();
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    process.off("warning", listener);
  }
  return seen.filter((warning) => warning.name === "MemoryHeldTenantIdWarning");
}

/** Each store family, holding the held records and the honest one, as a store's own load would find them. */
const FAMILIES: ReadonlyArray<readonly [string, (mode: Mode) => Promise<{ store: MemoryStore; file?: string; reopen?: () => MemoryStore }>]> = [
  ["in-memory", async (mode) => {
    const store = new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode });
    const records = (store as unknown as { records: Map<string, MemoryRecord> }).records;
    for (const held of [HONEST, ...HELD.map(([, r]) => r)]) records.set(held.id, held);
    return { store };
  }],
  ["file", async (mode) => {
    const file = path.join(await scratchDir(), "memory.json");
    await writeFile(file, `${JSON.stringify({ version: 2, records: [HONEST, ...HELD.map(([, r]) => r)], blocks: [], links: [], operations: [] }, null, 2)}\n`);
    const open = () => new FileMemoryStore(file, { ...NO_LEGS, tenancy: mode, migratePlaintext: true });
    return { store: open(), file, reopen: open };
  }],
  ["SQLite-vector (a driver over real storage)", async (mode) => {
    const file = path.join(await scratchDir(), "memory.db");
    (await SqliteVectorMemoryStore.open(file, NO_LEGS)).close();
    const db = new DatabaseSync(file);
    [HONEST, ...HELD.map(([, r]) => r)].forEach((held, seq) => db.prepare("INSERT INTO omega_memory_records (id, seq, document) VALUES (?, ?, ?)").run(held.id, seq + 1, JSON.stringify(held)));
    db.close();
    const open = () => SqliteVectorMemoryStore.open(file, { ...NO_LEGS, tenancy: mode }) as unknown as MemoryStore;
    return { store: await (open() as unknown as Promise<MemoryStore>), file };
  }],
  ["the tenant view over an in-memory store", async (mode) => {
    const inner = new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode });
    const records = (inner as unknown as { records: Map<string, MemoryRecord> }).records;
    for (const held of [HONEST, ...HELD.map(([, r]) => r)]) records.set(held.id, held);
    return { store: inner };
  }]
];

describe.each(MODES)("%s: a held record whose scope or a tenant id is not a primitive is owned by no one", (mode) => {
  it.each(FAMILIES)("%s: no tenant identity sees, searches or deletes it; the administrator's list still returns it", async (name, build) => {
    const { store, file } = await build(mode);
    const bytes = file !== undefined ? await readFile(file) : undefined;
    expect(await decisions(store, mode)).toEqual(expected(mode));
    expect((await store.list(undefined, { allTenants: true })).map((found) => found.id).sort()).toEqual([HONEST.id, ...HELD_IDS].sort());
    // The view acts for one tenant: it sees and deletes none of the held records either.
    if (name.startsWith("the tenant view")) {
      const view = createTenantScopedMemoryStore(store, { ownerId: "ada", orgId: "acme" });
      expect((await view.list()).map((found) => found.id)).toEqual([HONEST.id]);
      expect((await view.search({ text: "ada wants refunds by card", scopes: ["user"], limit: 20 })).map((hit) => hit.record.id)).toEqual([HONEST.id]);
      for (const id of HELD_IDS) expect(await view.delete(id), id).toBe(false);
    }
    // The load kept every held record as it was: nothing rewritten, nothing dropped.
    if (file !== undefined) expect((await readFile(file)).equals(bytes!), "the store's file is unchanged").toBe(true);
    const listed = await store.list(undefined, { allTenants: true });
    expect(findMemoryHeldTenantIds(listed).map((held) => [held.id, held.fields.map((value) => `${value.field} ${value.held}`)])).toEqual([
      ["mem-held-org", ['orgId ["acme"]']],
      ["mem-held-agent", ['agentId ["bot"]']],
      ["mem-held-session", ['sessionId {"id":"s1"}']],
      ["mem-held-two", ['orgId ["acme"]', 'ownerId {"name":"ada"}']]
    ].sort((a, b) => listed.findIndex((r) => r.id === a[0]) - listed.findIndex((r) => r.id === b[0])));
  });

  it("the read-only bundle store reads a bundle's held records the same way", async () => {
    const snapshot = createMemoryVersionSnapshot({ records: [], blocks: [], operations: [] });
    const store = new MemorySnapshotBundleStore(createMemorySnapshotBundle({ snapshot, records: [HONEST, ...HELD.map(([, r]) => r)], blocks: [] }));
    const identity = { ownerId: "ada" };
    // T1 FIX2: an ordinary org-less caller cannot see the honest record, which names acme.
    expect((await store.list(undefined, { identity })).map((found) => found.id)).toEqual([]);
    expect((await store.list(undefined, { identity: { ownerId: "ada", orgId: "acme" } })).map((found) => found.id)).toEqual([HONEST.id]);
    expect((await store.search({ text: "ada wants refunds by card", scopes: ["user"], ownerId: "ada", limit: 20 })).map((hit) => hit.record.id)).toEqual([]);
    expect((await store.list()).length).toBe(5);
  });

  it("a load reports the held records: one MemoryHeldTenantIdWarning naming the count, and a file store's loadReport().heldTenantIds", async () => {
    const file = path.join(await scratchDir(), "memory.json");
    const held = [record(`mem-warn-${mode}-1`, { orgId: ["acme"] }), record(`mem-warn-${mode}-2`, { ownerId: ["ada"] })];
    await writeFile(file, `${JSON.stringify({ version: 2, records: [HONEST, ...held], blocks: [], links: [], operations: [] }, null, 2)}\n`);
    const store = new FileMemoryStore(file, { ...NO_LEGS, tenancy: mode, migratePlaintext: true });
    const first = await warnings(() => store.list(undefined, { allTenants: true }));
    expect(first.length).toBe(1);
    expect(first[0]!.message).toMatch(/^2 memory records hold a scope or tenant id that is not a primitive: mem-warn-\S+-1 \(orgId\), mem-warn-\S+-2 \(ownerId\)\. No tenant identity sees, searches or deletes such a record/);
    expect((first[0] as Error & { code?: string }).code).toBe("MEMORY_HELD_TENANT_ID");
    expect(store.loadReport()?.heldTenantIds?.map((entry) => entry.id)).toEqual(held.map((entry) => entry.id));
    expect(store.loadReport()?.unreadable).toEqual([]);
    // Read again: the same records warn once per process, not on every read.
    expect(await warnings(() => store.search({ text: "refunds", scopes: ["user"], ownerId: "ada", orgId: "acme" }))).toEqual([]);
  });
});

/** Everything a connector holds, as JSON. */
async function connectorState(store: InMemoryMemoryStore | FileMemoryStore): Promise<string> {
  return JSON.stringify({ records: await store.list(undefined, { allTenants: true }), blocks: await store.listBlocks(), links: await store.listLinks(), operations: await store.listOperations() });
}

describe.each(MODES)("%s: repairMemoryHeldTenantIds (omega memory repair-tenant-ids) is a dry run unless apply, and audits each rewrite", (mode) => {
  const REPAIRS = {
    "mem-held-org": { orgId: "acme" },
    "mem-held-agent": { agentId: "bot" },
    "mem-held-session": { sessionId: "s1" },
    "mem-held-two": { ownerId: "ada", orgId: "acme" }
  } as const;

  it.each(["in-memory", "file"] as const)("%s: the dry run lists them and changes nothing; a plan with no apply changes nothing", async (kind) => {
    const { store, file } = (await FAMILIES.find(([name]) => name === kind)![1](mode)) as { store: InMemoryMemoryStore | FileMemoryStore; file?: string };
    const before = await connectorState(store);
    const bytes = file !== undefined ? await readFile(file, "utf8") : undefined;
    const dry = await repairMemoryHeldTenantIds(store);
    expect([dry.dryRun, dry.held.map((held) => held.id), dry.planned, dry.rewritten]).toEqual([true, HELD_IDS, [], []]);
    const planned = await repairMemoryHeldTenantIds(store, { rewrites: REPAIRS });
    expect(planned.dryRun).toBe(true);
    expect(planned.planned.map((item) => [item.id, item.changes.map((change) => `${change.field} ${change.held} -> ${change.to}`)])).toEqual([
      ["mem-held-org", ['orgId ["acme"] -> acme']],
      ["mem-held-agent", ['agentId ["bot"] -> bot']],
      ["mem-held-session", ['sessionId {"id":"s1"} -> s1']],
      ["mem-held-two", ['ownerId {"name":"ada"} -> ada', 'orgId ["acme"] -> acme']]
    ]);
    expect(await connectorState(store), "the dry runs changed nothing").toBe(before);
    if (file !== undefined) expect(await readFile(file, "utf8")).toBe(bytes);
  });

  it.each(["in-memory", "file"] as const)("%s: a bad rewrite writes nothing at all: no actor, a held field left out, a field that holds a primitive, a target that is not a string", async (kind) => {
    const { store, file } = (await FAMILIES.find(([name]) => name === kind)![1](mode)) as { store: InMemoryMemoryStore | FileMemoryStore; file?: string };
    const before = await connectorState(store);
    const bytes = file !== undefined ? await readFile(file, "utf8") : undefined;
    const cases: ReadonlyArray<readonly [string, Parameters<typeof repairMemoryHeldTenantIds>[1], RegExp]> = [
      ["no actor", { rewrites: REPAIRS, apply: true }, /needs an actor with an agentId or a userId/],
      ["a held field left out", { rewrites: { ...REPAIRS, "mem-held-two": { orgId: "acme" } }, apply: true, actor: ADMIN }, /record mem-held-two also holds ownerId as a value that is not a primitive/],
      ["a field that holds a primitive", { rewrites: { ...REPAIRS, "mem-held-org": { orgId: "acme", ownerId: "bob" } }, apply: true, actor: ADMIN }, /rewrites only the held fields of record mem-held-org \(orgId\), not ownerId/],
      ["a target that is not a primitive", { rewrites: { ...REPAIRS, "mem-held-org": { orgId: new String("acme") as unknown as string } }, apply: true, actor: ADMIN }, /^rewriteHeldTenantIds writes record mem-held-org's orgId only as a primitive \(a string\), so it wrote nothing: its target is not one; it was given an object\.$/],
      ["an empty target", { rewrites: { ...REPAIRS, "mem-held-org": { orgId: "" } }, apply: true, actor: ADMIN }, /orgId as a non-empty string/],
      ["an unknown record", { rewrites: { ...REPAIRS, "mem-nope": { orgId: "acme" } }, apply: true, actor: ADMIN }, /there is no record mem-nope/],
      ["a record that holds none", { rewrites: { ...REPAIRS, [HONEST.id]: { orgId: "acme" } }, apply: true, actor: ADMIN }, /holds no scope, tenant id or metadata id that is not a primitive/] // polish: the repair takes metadata ids too
    ];
    for (const [label, options, pattern] of cases) {
      const error = await repairMemoryHeldTenantIds(store, options).then(() => undefined, (refusal: unknown) => refusal);
      expect((error as Error | undefined)?.message, label).toMatch(pattern);
      expect(await connectorState(store), `${label}: nothing was written`).toBe(before);
      if (file !== undefined) expect(await readFile(file, "utf8"), label).toBe(bytes);
    }
  });

  it.each(["in-memory", "file"] as const)("%s: the explicit rewrite repairs each record in place, one audited record.put entry per record; ada owns them again", async (kind) => {
    const { store, file, reopen } = (await FAMILIES.find(([name]) => name === kind)![1](mode)) as { store: InMemoryMemoryStore | FileMemoryStore; file?: string; reopen?: () => FileMemoryStore };
    const opsBefore = (await store.listOperations()).length;
    const report = await repairMemoryHeldTenantIds(store, { rewrites: REPAIRS, apply: true, actor: { userId: "platform-admin", metadata: { ticket: "OPS-42" } } });
    expect([report.dryRun, report.rewritten.map((item) => [item.id, item.audit])]).toEqual([false, HELD_IDS.map((id) => [id, "operation-log"])]);
    const added = (await store.listOperations()).slice(opsBefore);
    expect(added.map((entry) => [entry.kind, entry.memoryId, entry.actorUserId])).toEqual(HELD_IDS.map((id) => ["record.put", id, "platform-admin"]));
    expect(added[0]!.metadata).toEqual({ ticket: "OPS-42", tenantIdRepair: { fields: [{ field: "orgId", held: '["acme"]', to: "acme" }] } });
    expect(findMemoryHeldTenantIds(await store.list(undefined, { allTenants: true }))).toEqual([]);
    const repaired = (await store.list(undefined, { identity: { ownerId: "ada", orgId: "acme" } })).map((found) => found.id).sort();
    expect(repaired).toEqual([HONEST.id, ...HELD_IDS].sort());
    expect((await store.list(undefined, { allTenants: true })).find((found) => found.id === "mem-held-two")).toMatchObject({ ownerId: "ada", orgId: "acme", createdAt: AT });
    // The store's own backup restores again, and a reopened file store reports no held record.
    await store.restoreSnapshot(await store.exportSnapshot(), { actor: ADMIN });
    if (reopen !== undefined) {
      const reopened = reopen();
      await reopened.list(undefined, { allTenants: true });
      expect(reopened.loadReport()?.heldTenantIds).toBeUndefined();
      expect(file).toBeDefined();
    }
  });

  it("a store with no operation log (SQLite-vector) is rewritten through putExact, and the audit entry is returned", async () => {
    const { store } = await FAMILIES[2]![1](mode);
    const report = await repairMemoryHeldTenantIds(store as never, { rewrites: { "mem-held-org": { orgId: "acme" } }, apply: true, actor: ADMIN });
    expect(report.rewritten).toMatchObject([{ id: "mem-held-org", audit: "returned", entry: { kind: "record.put", memoryId: "mem-held-org", actorUserId: "platform-admin", metadata: { tenantIdRepair: { fields: [{ field: "orgId", held: '["acme"]', to: "acme" }] } } } }]);
    expect((await store.list(undefined, { identity: { ownerId: "ada", orgId: "acme" } })).map((found) => found.id).sort()).toEqual(["mem-held-org", "mem-honest"]);
    await (store as unknown as { close(): Promise<void> }).close();
  });
});
