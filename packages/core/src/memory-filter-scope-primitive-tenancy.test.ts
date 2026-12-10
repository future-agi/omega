/**
 * S4c on core's stores, `SqliteMemoryStore` and `VertexVectorSearchMemoryStore` (fake service), directly and through the
 * tenant view. Item 2: `list(scope)`, a query's `scopes` and the five ids of an identity or a query (an `allTenants: true`
 * filter, a single-org call) pass the one boundary before the store is read: `MemoryScopeError` naming the call in a
 * `multi-tenant` store or view, the boundary's `TypeError` in a `single-org` one. At e8b954dad SQLite bound a boxed scope or id
 * as named parameters and threw node:sqlite's `Error` ("Unknown named parameter"), while Vertex matched nothing. Item 1: a
 * multi-tenant view's `put` of a record whose scope is an object with `toJSON` or `toString` is the boundary's
 * `MemoryScopeError`, not the view's copy `TypeError`. Item 3: `SqliteMemoryStore.restoreSnapshot` refuses a bundle record whose
 * id, scope or tenant id is not a primitive, before it deletes or writes anything, and its `snapshot.restore` entry names the
 * refusal; an honest bundle restores as before. The S4c repair adds: a `single-org` put of an `orgId` that is not a primitive
 * (written at c32ced013, or a binding error), a view whose own identity holds one (its `put` wrote), Vertex's `putExact`,
 * SQLite's restored blocks, a bundle whose `records` is not an array, the snapshot and projection reads (node:sqlite's `Error`
 * at c32ced013), and a query whose `scopes` is not an array (read before it was refused).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { InMemoryMemoryStore, MemoryScopeError, createTenantScopedMemoryStore, type MemoryScope, type MemoryScopeIdentity, type MemoryStore, type MemoryTenancy } from "@omega/memory";
import { VertexVectorSearchMemoryStore } from "./memory-vertex-vector-search.js";
import { createVertexVectorSearchFakeService } from "./memory-vertex-vector-search-fake.js";
import { SqliteMemoryStore } from "./sqlite.js";
import type { MemoryRecord } from "./types.js";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});
function scratchFile(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), "omega-core-filter-scope-primitive-"));
  dirs.push(dir);
  return join(dir, name);
}

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
const MODES = ["multi-tenant", "single-org"] as const;
const refusal = (operation: string) => ({ name: "MemoryScopeError", code: "MEMORY_SCOPE", operation });
const ADA = { ownerId: "ada", orgId: "acme" } as const;
const BOB = { ownerId: "bob", orgId: "globex" } as const;
const scopeValues = (scope: string): ReadonlyArray<readonly [string, () => unknown]> => [
  [`new String("${scope}")`, () => new String(scope)],
  [`an object whose toJSON returns "${scope}"`, () => ({ toJSON: () => scope })],
  [`an object whose toString returns "${scope}"`, () => ({ toString: () => scope })]
];
const IDS: ReadonlyArray<readonly [string, () => unknown]> = [
  ['new String("ada")', () => new String("ada")],
  ['an object whose toJSON returns "ada"', () => ({ toJSON: () => "ada" })]
];
const asScope = (value: unknown) => value as MemoryScope;
const withOwner = (value: unknown) => ({ ...ADA, ownerId: value }) as unknown as MemoryScopeIdentity;
const note = (who: { readonly ownerId: string; readonly orgId: string }): RecordInput => ({ scope: "user", ...who, content: `${who.ownerId} wants refunds by card`, tags: [], importance: 0.5 });
const contents = (records: readonly { readonly content: string }[]) => records.map((record) => record.content).sort();

async function caught(call: () => unknown): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  return undefined;
}
function expectRefused(error: unknown, mode: MemoryTenancy, operation: string, label: string): void {
  if (mode === "multi-tenant") {
    expect(error, label).toBeInstanceOf(MemoryScopeError);
    expect(error, label).toMatchObject(refusal(operation));
  } else {
    expect(error, label).toBeInstanceOf(TypeError);
    expect((error as Error).message, label).toMatch(new RegExp(`^A memory ${operation} compares .+ as a string; it was given an object\\.$`));
  }
}

interface Opener {
  readonly name: string;
  readonly withLog: boolean;
  open(tenancy: MemoryTenancy): Promise<MemoryStore>;
}
const OPENERS: readonly Opener[] = [
  { name: "SqliteMemoryStore", withLog: true, open: async (tenancy) => SqliteMemoryStore.open(scratchFile("memory.db"), { tenancy }) },
  {
    name: "VertexVectorSearchMemoryStore (fake service)",
    withLog: false,
    open: async (tenancy) => openVertex(tenancy, createVertexVectorSearchFakeService())
  }
];
function openVertex(tenancy: MemoryTenancy, fake: ReturnType<typeof createVertexVectorSearchFakeService>): Promise<VertexVectorSearchMemoryStore> {
  return VertexVectorSearchMemoryStore.open({
    indexName: fake.indexName,
    endpointName: fake.endpointName,
    deployedIndexId: fake.deployedIndexId,
    queryBaseUrl: fake.queryBaseUrl,
    vectorDimensions: fake.dimensions,
    transport: fake.transport,
    embedder: null,
    tenancy
  });
}
/** The store `opener` opens, and a count of its reads: SQLite's prepared statements, or the fake Vertex service's calls. */
async function openCounted(opener: Opener, tenancy: MemoryTenancy): Promise<{ readonly store: MemoryStore; reads(): number }> {
  if (!opener.withLog) {
    const fake = createVertexVectorSearchFakeService();
    return { store: await openVertex(tenancy, fake), reads: () => fake.calls.length };
  }
  const store = await opener.open(tenancy);
  const db = (store as unknown as { db: { prepare(sql: string): unknown } }).db;
  const prepare = db.prepare.bind(db);
  let count = 0;
  db.prepare = (sql: string) => {
    count += 1;
    return prepare(sql);
  };
  return { store, reads: () => count };
}

describe.each(MODES)("%s", (mode) => {
  describe.each(OPENERS)("$name", (opener) => {
    it("item 2: list, search and delete refuse a filter that is not a primitive before the store is read; strings answer as before", async () => {
      const store = await opener.open(mode);
      const ada = await store.put(note(ADA));
      await store.put(note(BOB));
      const calls: Array<readonly [string, string, () => unknown]> = [];
      for (const [label, make] of scopeValues("user")) {
        calls.push([`list(${label}) for ada@acme`, "list", () => store.list(asScope(make()), { identity: ADA })]);
        calls.push([`list(${label}), allTenants`, "list", () => store.list(asScope(make()), { allTenants: true })]);
        calls.push([`search scopes [${label}]`, "search", () => store.search({ text: "refunds", scopes: [asScope(make())], ...ADA })]);
      }
      for (const [label, make] of IDS) {
        calls.push([`list, allTenants filter ownerId ${label}`, "list", () => store.list(undefined, { identity: withOwner(make()), allTenants: true })]);
        calls.push([`list for ownerId ${label}`, "list", () => store.list(undefined, { identity: withOwner(make()) })]);
        calls.push([`search for ownerId ${label}`, "search", () => store.search({ text: "refunds", scopes: ["user"], ...withOwner(make()) } as never)]);
        calls.push([`delete for ownerId ${label}`, "delete", () => store.delete(ada.id, { identity: withOwner(make()) })]);
        if (opener.withLog) calls.push([`delete, allTenants filter ownerId ${label}`, "delete", () => store.delete(ada.id, { identity: withOwner(make()), allTenants: true, actor: { userId: "platform-admin" } })]);
      }
      for (const [label, operation, call] of calls) expectRefused(await caught(call), mode, operation, label);
      expect(contents(await store.list(undefined, { allTenants: true }))).toEqual(["ada wants refunds by card", "bob wants refunds by card"]);
      expect(contents(await store.list("user", { identity: ADA }))).toEqual(["ada wants refunds by card"]);
      expect(contents((await store.search({ text: "refunds", scopes: ["user"], ...ADA })).map((hit) => hit.record))).toEqual(["ada wants refunds by card"]);
    });

    it("item 2 through the view: list(scope) and a query's scopes are refused before the store is called", async () => {
      const store = await opener.open(mode);
      await store.put(note(ADA));
      const view = createTenantScopedMemoryStore(store, ADA);
      for (const [label, make] of scopeValues("user")) {
        expectRefused(await caught(() => view.list(asScope(make()))), mode, "list", `view.list(${label})`);
        expectRefused(await caught(() => view.search({ text: "refunds", scopes: [asScope(make())] })), mode, "search", `view.search([${label}])`);
      }
      expect(contents(await view.list("user"))).toEqual(["ada wants refunds by card"]);
    });

    it("item 1: a multi-tenant view's put of a scope or orgId that is an object with toJSON or toString is the boundary's MemoryScopeError, and nothing is written", async () => {
      const store = await opener.open(mode);
      const view = createTenantScopedMemoryStore(store, ADA, { tenancy: "multi-tenant" });
      const objects = [...scopeValues("global"), ...scopeValues("user")].filter(([label]) => !label.startsWith("new String"));
      for (const [label, make] of objects) {
        expect(await caught(() => view.put({ ...note(ADA), scope: make() } as unknown as RecordInput)), label).toMatchObject(refusal("put"));
      }
      expect(await caught(() => view.put({ ...note(ADA), orgId: { toJSON: () => "acme" } } as unknown as RecordInput)), "orgId toJSON").toMatchObject(refusal("put"));
      expect(await store.list(undefined, { allTenants: true })).toEqual([]);
    });

    it("S4c repair, HIGH 1: a put of an orgId that is not a primitive (as JSON.parse gives, or boxed) is refused before the store writes, in both modes", async () => {
      const store = await opener.open(mode);
      for (const [label, value] of [['["acme"]', ["acme"]], ['new String("acme")', new String("acme")]] as const) {
        const error = await caught(() => store.put({ ...note(ADA), orgId: value } as unknown as RecordInput));
        if (mode === "multi-tenant") expect(error, label).toMatchObject(refusal("put"));
        else {
          expect(error, label).toBeInstanceOf(TypeError);
          expect((error as Error).message, label).toBe("A memory put compares this record's orgId as a string; it was given an object.");
        }
      }
      expect(await store.list(undefined, { allTenants: true }), "nothing written").toEqual([]);
    });

    it("S4c repair, HIGH 3: a view whose own workspaceId, agentId or sessionId is not a primitive refuses put and delete (and list and search) before the store is called", async () => {
      const store = await opener.open(mode);
      const ada = await store.put(note(ADA));
      for (const [field, value] of [["workspaceId", new String("ws")], ["agentId", { toJSON: () => "bot" }], ["sessionId", new String("s1")]] as const) {
        const view = createTenantScopedMemoryStore(store, { ...ADA, [field]: value } as unknown as MemoryScopeIdentity);
        expectRefused(await caught(() => view.put(note(ADA))), mode, "put", `${field}: put`);
        expectRefused(await caught(() => view.delete(ada.id)), mode, "delete", `${field}: delete`);
        expectRefused(await caught(() => view.list("user")), mode, "list", `${field}: list`);
        expectRefused(await caught(() => view.search({ text: "refunds", scopes: ["user"] })), mode, "search", `${field}: search`);
      }
      expect(contents(await store.list(undefined, { allTenants: true })), "nothing written or deleted").toEqual(["ada wants refunds by card"]);
    });

    it("S4c repair, LOW: a query whose scopes is not an array is MemoryQueryValidationError before the store is read", async () => {
      const { store, reads } = await openCounted(opener, mode);
      await store.put(note(ADA));
      const before = reads();
      for (const scopes of [{ includes: () => true }, "user", undefined]) {
        const error = await caught(() => store.search({ text: "refunds", scopes, ...ADA } as never));
        expect(error, String(scopes)).toMatchObject({ name: "MemoryQueryValidationError", message: expect.stringMatching(/^A memory query needs `scopes` as an array of scope names/) });
      }
      expect(reads(), "the store was never read").toBe(before);
      expect(contents((await store.search({ text: "refunds", scopes: ["user"], ...ADA })).map((hit) => hit.record)), "an array of scopes searches as before").toEqual(["ada wants refunds by card"]);
      expect(reads(), "the control read the store").toBeGreaterThan(before);
    });
  });

  describe("S4c repair, HIGH 2: VertexVectorSearchMemoryStore.putExact", () => {
    it("checks its record through the boundary, in either tenancy, before the service; an honest record is kept exactly", async () => {
      const store = (await OPENERS[1]!.open(mode)) as VertexVectorSearchMemoryStore;
      const exact = { ...note(ADA), id: "mem-exact-1", createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z" } as MemoryRecord;
      for (const [field, value] of [["scope", new String("global")], ["orgId", ["acme"]], ["ownerId", { toJSON: () => "ada" }], ["id", new String("mem-exact-1")]] as const) {
        const error = await caught(() => store.putExact({ ...exact, [field]: value } as unknown as MemoryRecord));
        expect(error, field).toBeInstanceOf(TypeError);
        expect((error as Error).message, field).toBe(`putExact keeps a record's ${field} only as a primitive (a string), so it wrote nothing: this record's ${field} is not one; it was given an object.`);
      }
      expect(await store.list(undefined, { allTenants: true }), "nothing written").toEqual([]);
      expect(await store.putExact(exact)).toEqual(exact);
      expect(await store.list(undefined, { allTenants: true })).toEqual([exact]);
    });
  });

  describe("S4c repair: SqliteMemoryStore's administrator paths", () => {
    const ADMIN = { userId: "platform-admin" } as const;
    async function source() {
      const from = new InMemoryMemoryStore({ embedder: null, lexical: null });
      await from.put(note(ADA));
      await from.createBlock({ label: "persona", content: "be brief", scope: "user", ownerId: "ada", workspaceId: "ws", agentIds: ["bot"] });
      return from.exportSnapshot();
    }

    it("HIGH 1: the store's own export restores (a put of a non-primitive orgId was refused)", async () => {
      const store = await SqliteMemoryStore.open(scratchFile("memory.db"), { tenancy: mode });
      await store.put(note(ADA));
      await caught(() => store.put({ ...note(ADA), orgId: ["acme"] } as unknown as RecordInput));
      await store.restoreSnapshot(await store.exportSnapshot(), { actor: ADMIN });
      expect(contents(await store.list(undefined, { allTenants: true }))).toEqual(["ada wants refunds by card"]);
      store.close();
    });

    it("HIGH 2: a restored bundle's block whose scope, owner, workspace or agent is not a primitive is refused before anything is deleted, and the entry names it", async () => {
      const bundle = await source();
      const BLOCKS: ReadonlyArray<readonly [string, (block: Record<string, unknown>) => Record<string, unknown>]> = [
        ["scope", (block) => ({ ...block, scope: new String("global") })],
        ["ownerId", (block) => ({ ...block, ownerId: { toJSON: () => "ada" } })],
        ["workspaceId", (block) => ({ ...block, workspaceId: new String("ws") })],
        ["agentIds[0]", (block) => ({ ...block, agentIds: [new String("bot")] })]
      ];
      for (const [field, tamper] of BLOCKS) {
        const store = await SqliteMemoryStore.open(scratchFile("memory.db"), { tenancy: mode });
        await store.put(note(BOB));
        const tampered = { ...bundle, blocks: bundle.blocks.map((block) => tamper(block as unknown as Record<string, unknown>)) };
        const error = await caught(() => store.restoreSnapshot(tampered as never, { actor: ADMIN, allowFingerprintMismatch: true }));
        expect(error, field).toBeInstanceOf(TypeError);
        expect((error as Error).message, field).toBe(`restoreSnapshot keeps a block's ${field} only as a primitive (a string), so it restored nothing: block 0's ${field} is not one; it was given an object.`);
        expect(contents(await store.list(undefined, { allTenants: true })), field).toEqual(["bob wants refunds by card"]);
        expect(await store.listBlocks(), field).toEqual([]);
        const entries = (await store.listOperations({ kind: "snapshot.restore" })) as Array<{ metadata?: Record<string, unknown> }>;
        expect(entries.map((entry) => entry.metadata?.["restoreRefused"]), field).toEqual([expect.objectContaining({ bundleId: bundle.id, block: 0, field, given: "an object" })]);
        store.close();
      }
      const store = await SqliteMemoryStore.open(scratchFile("memory.db"), { tenancy: mode });
      await store.restoreSnapshot(bundle, { actor: ADMIN });
      expect((await store.listBlocks()).map((block) => [block.scope, block.ownerId, block.workspaceId, block.agentIds])).toEqual([["user", "ada", "ws", ["bot"]]]);
      store.close();
    });

    it("LOW: a bundle that is not one, or whose records is not an array, is refused with a named TypeError before anything is deleted, and nothing is logged", async () => {
      const bundle = await source();
      for (const [label, given] of [["null", null], ["records a Set", { ...bundle, records: new Set(bundle.records) }], ["records an array-like object", { ...bundle, records: { length: 1, 0: bundle.records[0] } }], ["records absent", { ...bundle, records: undefined }]] as const) {
        const store = await SqliteMemoryStore.open(scratchFile("memory.db"), { tenancy: mode });
        await store.put(note(BOB));
        const error = await caught(() => store.restoreSnapshot(given as never, { actor: ADMIN, allowFingerprintMismatch: true }));
        expect(error, label).toBeInstanceOf(TypeError);
        expect((error as Error).message, label).toMatch(/^restoreSnapshot takes a snapshot bundle (whose records is an array|\(an object with a records array\)); it was given .+\. Nothing was restored\.$/);
        expect(contents(await store.list(undefined, { allTenants: true })), label).toEqual(["bob wants refunds by card"]);
        expect(await store.listOperations({ kind: "snapshot.restore" }), label).toEqual([]);
        store.close();
      }
    });

    it("MEDIUM: exportSnapshot, snapshot, project and listBlocks refuse a filter that is not a primitive with the boundary's TypeError, never node:sqlite's Error", async () => {
      const store = await SqliteMemoryStore.open(scratchFile("memory.db"), { tenancy: mode });
      await store.put(note(ADA));
      await store.createBlock({ label: "persona", content: "be brief", scope: "user", ownerId: "ada", workspaceId: "ws", agentIds: ["bot"] });
      const logBefore = (await store.listOperations()).length;
      const READS: ReadonlyArray<readonly [string, string, (value: unknown) => Promise<unknown>]> = [
        ["exportSnapshot", "scope", (value) => store.exportSnapshot({ scope: value as "user" })],
        ["exportSnapshot", "ownerId", (value) => store.exportSnapshot({ ownerId: value as string })],
        ["snapshot", "scope", (value) => store.snapshot({ scope: value as "user" })],
        ["snapshot", "agentId", (value) => store.snapshot({ agentId: value as string })],
        ["project", "workspaceId", (value) => store.project({ workspaceId: value as string })],
        ["listBlocks", "scope", (value) => store.listBlocks({ scope: value as "user" })],
        ["listBlocks", "ownerId", (value) => store.listBlocks({ ownerId: value as string })]
      ];
      for (const [call, field, read] of READS) {
        for (const value of [new String("user"), { toJSON: () => "ada" }]) {
          const error = await caught(() => read(value));
          expect(error, `${call} ${field}`).toBeInstanceOf(TypeError);
          expect((error as Error).message, `${call} ${field}`).toBe(`A memory ${call} compares its ${field} as a string; it was given an object.`);
        }
      }
      expect((await store.listOperations()).length, "no snapshot.create was logged").toBe(logBefore);
      expect((await store.exportSnapshot({ scope: "user", ownerId: "ada" })).records.map((record) => record.content)).toEqual(["ada wants refunds by card"]);
      expect((await store.listBlocks({ scope: "user", ownerId: "ada" })).map((block) => block.label)).toEqual(["persona"]);
      store.close();
    });
  });

  describe("item 3: SqliteMemoryStore.restoreSnapshot", () => {
    async function honest() {
      const source = new InMemoryMemoryStore({ embedder: null, lexical: null });
      await source.put({ scope: "global", content: "invoices close on Fridays", tags: [], importance: 0.5 });
      await source.put(note(ADA));
      return source.exportSnapshot();
    }
    const TAMPER: ReadonlyArray<readonly [string, string, (record: MemoryRecord) => unknown]> = [
      ['scope new String("global")', "scope", () => new String("global")],
      ['scope an object whose toJSON returns "global"', "scope", () => ({ toJSON: () => "global" })],
      ['scope an object whose toString returns "user"', "scope", () => ({ toString: () => "user" })],
      ["id new String(id)", "id", (record) => new String(record.id)],
      ['orgId new String("acme")', "orgId", () => new String("acme")]
    ];

    it("refuses a record with an id, scope or tenant id that is not a primitive before it deletes or writes anything, and the entry names the refusal", async () => {
      const bundle = await honest();
      for (const [label, field, value] of TAMPER) {
        const store = await SqliteMemoryStore.open(scratchFile("memory.db"), { tenancy: mode });
        await store.put(note(BOB));
        const records = bundle.records.map((record, index) => (index === 1 ? ({ ...record, [field]: value(record) } as unknown as MemoryRecord) : record));
        const error = await caught(() => store.restoreSnapshot({ ...bundle, records } as never, { actor: { userId: "platform-admin" }, allowFingerprintMismatch: true }));
        expect(error, label).toBeInstanceOf(TypeError);
        expect((error as Error).message, label).toMatch(new RegExp(`^restoreSnapshot keeps a record's ${field} only as a primitive .*record 1's ${field} is not one; it was given an object\\.$`));
        expect(contents(await store.list(undefined, { allTenants: true })), `${label}: bob's note kept, nothing restored`).toEqual(["bob wants refunds by card"]);
        const entries = (await store.listOperations({ kind: "snapshot.restore" })) as Array<{ actorUserId?: string; before?: unknown; after?: unknown; metadata?: Record<string, unknown> }>;
        expect(entries, label).toHaveLength(1);
        expect(entries[0]?.actorUserId, label).toBe("platform-admin");
        expect([entries[0]?.before, entries[0]?.after], label).toEqual([undefined, undefined]);
        expect(entries[0]?.metadata?.["restoreRefused"], label).toMatchObject({ bundleId: bundle.id, record: 1, field, given: "an object" });
        store.close();
      }
    });

    it("an honest bundle restores as before", async () => {
      const bundle = await honest();
      const store = await SqliteMemoryStore.open(scratchFile("memory.db"), { tenancy: mode });
      await store.put(note(BOB));
      await store.restoreSnapshot(bundle, { actor: { userId: "platform-admin" } });
      expect(contents(await store.list(undefined, { allTenants: true }))).toEqual(["ada wants refunds by card", "invoices close on Fridays"]);
      const [entry] = (await store.listOperations({ kind: "snapshot.restore" })) as Array<{ after?: unknown; metadata?: Record<string, unknown> }>;
      expect(entry?.after).toBeDefined();
      expect(entry?.metadata?.["restoreRefused"]).toBeUndefined();
      store.close();
    });
  });
});
