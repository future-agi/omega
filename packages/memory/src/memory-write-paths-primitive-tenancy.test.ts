/**
 * S4c repair (lead rulings 58 and 71: one boundary for every write and every tenant decision). The S4c check found writes and
 * reads that still took a scope or tenancy value that is not a primitive. At c32ced013:
 *
 * - HIGH 1: a `single-org` `put` wrote a record whose `orgId` was `["acme"]` (what `JSON.parse` gives for a request body) or a
 *   boxed `String`, on the in-memory, file and SQLite-vector stores; `applyConsolidationWrite` wrote one in either tenancy. A
 *   single-org delete then took such a record as naming no organization, and the store's own export no longer restored.
 * - HIGH 2: `putExact` kept such a record, and a restored bundle's block kept such a scope or owner as given.
 * - MEDIUM: `exportSnapshot`, `snapshot`, `project` and `listBlocks` matched nothing for such a filter (core SQLite threw
 *   node:sqlite's `Error`; that is core `memory-filter-scope-primitive-tenancy.test.ts`).
 * - LOW: a restore took a bundle whose `records` is not an array (a Set, an array-like object) and restored it; a query whose
 *   `scopes` is not an array reached the store's read before the query guard refused it.
 *
 * Now each passes `memoryTenantPrimitive` first. A tenant's `put` is refused with `MemoryScopeError` in `multi-tenant` (as
 * before) and the boundary's `TypeError` in `single-org`; the administrator's writes and reads (`applyConsolidationWrite`,
 * `putExact`, a restore's blocks, the snapshot and projection reads) with the boundary's `TypeError` in either tenancy, before
 * the store reads or writes anything. Honest calls answer as before.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  FileMemoryStore,
  InMemoryMemoryStore,
  MemoryQueryValidationError,
  MemoryScopeError,
  MemorySnapshotBundleStore,
  SqliteVectorMemoryStore,
  TrajectDbMemoryStore,
  memoryCallerQuery,
  memoryCallerRecord,
  type MemoryQuery,
  type MemoryRecord,
  type MemorySnapshotBundle,
  type MemoryStore,
  type MemoryTenancy
} from "./index.js";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-write-paths-primitive-"));
  dirs.push(dir);
  return dir;
}

type RecordInput = Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">;
type Store = InMemoryMemoryStore | FileMemoryStore;
const NO_LEGS = { embedder: null, lexical: null } as const;
const MODES = ["multi-tenant", "single-org"] as const;
const ADMIN = { userId: "platform-admin" } as const;
const ADA = { ownerId: "ada", orgId: "acme" } as const;
const note = (extra: Record<string, unknown> = {}): RecordInput => ({ scope: "user", ...ADA, content: "ada wants refunds by card", tags: [], importance: 0.5, ...extra }) as unknown as RecordInput;

/** A record field given a value that is not a primitive: `[label, field, value]`. `["acme"]` is what JSON.parse gives. */
const FIELDS: ReadonlyArray<readonly [string, string, () => unknown]> = [
  ['orgId ["acme"] (as JSON.parse gives)', "orgId", () => ["acme"]],
  ['orgId new String("acme")', "orgId", () => new String("acme")],
  ['orgId a plain object { name: "acme" }', "orgId", () => ({ name: "acme" })],
  ['ownerId an object whose toJSON returns "ada"', "ownerId", () => ({ toJSON: () => "ada" })],
  ['workspaceId new String("ws")', "workspaceId", () => new String("ws")],
  ['agentId an object whose toString returns "bot"', "agentId", () => ({ toString: () => "bot" })],
  ['sessionId new String("s1")', "sessionId", () => new String("s1")],
  ['scope new String("user")', "scope", () => new String("user")],
  ['scope an object whose toJSON returns "user"', "scope", () => ({ toJSON: () => "user" })]
];

async function caught(call: () => unknown): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  return undefined;
}
function thrown(call: () => unknown): unknown {
  try {
    call();
  } catch (error) {
    return error;
  }
  return undefined;
}
/** The boundary's `TypeError`, not `MemoryScopeError`, its message matching `message`. */
function expectBoundaryTypeError(error: unknown, message: RegExp, label: string): void {
  expect(error, label).toBeInstanceOf(TypeError);
  expect(error, label).not.toBeInstanceOf(MemoryScopeError);
  expect((error as Error).message, label).toMatch(message);
}

interface Kind {
  readonly name: string;
  create(tenancy: MemoryTenancy): Promise<{ readonly store: Store; onDisk(): Promise<string>; reopen(): Store }>;
}
const KINDS: readonly Kind[] = [
  {
    name: "in-memory",
    async create(tenancy) {
      const store = new InMemoryMemoryStore({ ...NO_LEGS, tenancy });
      return { store, onDisk: async () => "", reopen: () => store };
    }
  },
  {
    name: "file",
    async create(tenancy) {
      const file = path.join(await scratchDir(), "memory.json");
      return { store: new FileMemoryStore(file, { ...NO_LEGS, tenancy }), onDisk: async () => readFile(file, "utf8").catch(() => "(no file)"), reopen: () => new FileMemoryStore(file, { ...NO_LEGS, tenancy }) };
    }
  }
];
const held = async (store: MemoryStore) => (await store.list(undefined, { allTenants: true })).map((record) => `${record.content}|${JSON.stringify(record.orgId ?? null)}`).sort();

describe.each(MODES)("%s: a tenant's put of a record whose scope or tenant id is not a primitive (HIGH 1)", (mode) => {
  const STORES: ReadonlyArray<readonly [string, () => Promise<MemoryStore>]> = [
    ["in-memory", async () => new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode })],
    ["file", async () => new FileMemoryStore(path.join(await scratchDir(), "memory.json"), { ...NO_LEGS, tenancy: mode })],
    ["sqlite-vector", async () => SqliteVectorMemoryStore.open(path.join(await scratchDir(), "memory.db"), { ...NO_LEGS, tenancy: mode })],
    ["trajectdb", async () => TrajectDbMemoryStore.open(path.join(await scratchDir(), "memory.tedge"), { ...NO_LEGS, tenancy: mode })]
  ];
  it.each(STORES)("the %s store refuses it before it writes (single-org: the boundary's TypeError; multi-tenant: MemoryScopeError)", async (_name, open) => {
    const store = await open();
    for (const [label, field, value] of FIELDS) {
      const error = await caught(() => store.put(note({ [field]: value() })));
      if (mode === "multi-tenant") expect(error, label).toMatchObject({ name: "MemoryScopeError", code: "MEMORY_SCOPE", operation: "put" });
      else expectBoundaryTypeError(error, new RegExp(`^A memory put compares this record's ${field} as a string; it was given an object\\.$`), label);
    }
    expect(await held(store), "nothing written").toEqual([]);
    await store.put(note());
    expect(await held(store), "an honest put is written as before").toEqual(['ada wants refunds by card|"acme"']);
  });

  it("memoryCallerRecord: one checked copy in both modes, each field read once", () => {
    for (const [label, field, value] of FIELDS) {
      const error = thrown(() => memoryCallerRecord(note({ [field]: value() }), mode));
      if (mode === "multi-tenant") expect(error, label).toBeInstanceOf(MemoryScopeError);
      else expectBoundaryTypeError(error, /^A memory put compares this record's/, label);
    }
    let reads = 0;
    const flips = {
      ...note(),
      get orgId() {
        reads += 1;
        return reads === 1 ? "acme" : ["acme"];
      }
    } as unknown as RecordInput;
    const copy = memoryCallerRecord(flips, mode);
    expect([copy.orgId, copy.orgId, reads]).toEqual(["acme", "acme", 1]);
  });

  it.each(KINDS)("the $name store's own export restores after a put was refused (at c32ced013 single-org wrote it, and the export no longer restored)", async (kind) => {
    const { store, reopen } = await kind.create(mode);
    await store.put(note());
    await caught(() => store.put(note({ orgId: ["acme"], content: "an array orgId" })));
    if (mode === "single-org") {
      // A delete decision reads the same values: at c32ced013 ada (no orgId) deleted the ["acme"] record as one naming no organization.
      const ids = (await reopen().list(undefined, { allTenants: true })).map((record) => record.id);
      for (const id of ids) expect(await reopen().delete(id, { identity: { ownerId: "ada" } }), "ada names no orgId: no acme record is hers").toBe(false);
    }
    await expect(store.restoreSnapshot(await store.exportSnapshot(), { actor: ADMIN })).resolves.toBeDefined();
    expect(await held(store)).toEqual(['ada wants refunds by card|"acme"']);
  });
});

describe.each(MODES)("%s: applyConsolidationWrite checks its record through the boundary before it writes, in either tenancy (HIGH 1)", (mode) => {
  it.each(KINDS)("the $name store", async (kind) => {
    const { store, onDisk } = await kind.create(mode);
    const kept = await store.put(note());
    const diskBefore = await onDisk();
    const logBefore = (await store.listOperations()).length;
    const variants: ReadonlyArray<readonly [string, string, () => unknown]> = [...FIELDS, ['id an object whose toJSON returns "mem-x"', "id", () => ({ toJSON: () => "mem-x" })]];
    for (const [label, field, value] of variants) {
      for (const [path, id] of [["insert", "mem-new"], ["consolidate", kept.id]] as const) {
        const write = { ...note(), id, tags: ["consolidated"], [field]: value() } as unknown as Parameters<Store["applyConsolidationWrite"]>[0];
        const error = await caught(() => store.applyConsolidationWrite(write, { actor: ADMIN }));
        expectBoundaryTypeError(error, new RegExp(`^applyConsolidationWrite keeps a record's ${field} only as a primitive \\(a string\\), so it wrote nothing: this record's ${field} is not one; it was given an object\\.$`), `${label} (${path})`);
      }
    }
    expect(await held(store), "nothing written").toEqual(['ada wants refunds by card|"acme"']);
    expect(await onDisk(), "the file is unchanged").toEqual(diskBefore);
    expect((await store.listOperations()).length, "nothing logged").toBe(logBefore);
    // Honest writes, as before: a consolidation of the kept record, and an insert under the plan's id.
    await store.applyConsolidationWrite({ ...note(), id: kept.id, tags: ["consolidated"] }, { actor: ADMIN });
    await store.applyConsolidationWrite({ ...note({ content: "an inserted note" }), id: "mem-plan-1" }, { actor: ADMIN });
    expect((await store.list(undefined, { allTenants: true })).map((record) => [record.id, record.tags]).sort()).toEqual([[kept.id, ["consolidated"]], ["mem-plan-1", []]].sort());
    // The store's own export restores (at c32ced013 a consolidation write of orgId ["acme"] was kept, and the export did not restore).
    await expect(store.restoreSnapshot(await store.exportSnapshot(), { actor: ADMIN })).resolves.toBeDefined();
  });
});

describe.each(MODES)("%s: SQLite-vector's putExact checks its record through the boundary, in either tenancy (HIGH 2; every driver: memory-filter-scope-primitive-tenancy.test.ts)", (mode) => {
  it("refuses a record whose id, scope or tenant id is not a primitive, and writes nothing; an honest record is kept exactly", async () => {
    const store = await SqliteVectorMemoryStore.open(path.join(await scratchDir(), "memory.db"), { ...NO_LEGS, tenancy: mode });
    const honest = { ...note(), id: "mem-exact-1", createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z" } as MemoryRecord;
    for (const [label, field, value] of [...FIELDS, ['id new String("mem-x")', "id", () => new String("mem-x")]] as const) {
      const error = await caught(() => store.putExact({ ...honest, [field]: value() } as unknown as MemoryRecord));
      expectBoundaryTypeError(error, new RegExp(`^putExact keeps a record's ${field} only as a primitive \\(a string\\), so it wrote nothing: this record's ${field} is not one; it was given an object\\.$`), label);
    }
    expect(await store.list(undefined, { allTenants: true }), "nothing written").toEqual([]);
    expect(await store.putExact(honest)).toEqual(honest);
    expect(await store.list(undefined, { allTenants: true })).toEqual([honest]);
  });
});

/** A source bundle holding one record and one block. */
async function bundleWithBlock(): Promise<MemorySnapshotBundle> {
  const source = new InMemoryMemoryStore(NO_LEGS);
  await source.put(note());
  await source.createBlock({ label: "persona", content: "be brief", scope: "user", ownerId: "ada", workspaceId: "ws", agentIds: ["bot"] });
  return source.exportSnapshot();
}
const BLOCK_FIELDS: ReadonlyArray<readonly [string, string, (bundle: MemorySnapshotBundle) => MemorySnapshotBundle]> = [
  ['scope new String("global")', "scope", (bundle) => ({ ...bundle, blocks: bundle.blocks.map((block) => ({ ...block, scope: new String("global") })) }) as unknown as MemorySnapshotBundle],
  ['ownerId an object whose toJSON returns "ada"', "ownerId", (bundle) => ({ ...bundle, blocks: bundle.blocks.map((block) => ({ ...block, ownerId: { toJSON: () => "ada" } })) }) as unknown as MemorySnapshotBundle],
  ['workspaceId new String("ws")', "workspaceId", (bundle) => ({ ...bundle, blocks: bundle.blocks.map((block) => ({ ...block, workspaceId: new String("ws") })) }) as unknown as MemorySnapshotBundle],
  ['agentIds [new String("bot")]', "agentIds\\[0\\]", (bundle) => ({ ...bundle, blocks: bundle.blocks.map((block) => ({ ...block, agentIds: [new String("bot")] })) }) as unknown as MemorySnapshotBundle],
  ['id new String(id)', "id", (bundle) => ({ ...bundle, blocks: bundle.blocks.map((block) => ({ ...block, id: new String(block.id) })) }) as unknown as MemorySnapshotBundle]
];

describe.each(MODES)("%s: a restored bundle's blocks pass the same boundary (HIGH 2)", (mode) => {
  it.each(KINDS)("the $name store refuses a block whose scope, owner, workspace, agent or id is not a primitive, before any write, and its entry names it", async (kind) => {
    const bundle = await bundleWithBlock();
    for (const [label, field, tamper] of BLOCK_FIELDS) {
      const { store, onDisk } = await kind.create(mode);
      await store.put(note({ ownerId: "bob", orgId: "globex", content: "bob's own note" }));
      const diskBefore = await onDisk();
      for (const allowFingerprintMismatch of [true, false]) {
        const error = await caught(() => store.restoreSnapshot(tamper(bundle), { actor: ADMIN, metadata: { ticket: "OPS-9" }, allowFingerprintMismatch }));
        expectBoundaryTypeError(error, new RegExp(`^restoreSnapshot keeps a block's ${field} only as a primitive \\(a string\\), so it restored nothing: block 0's ${field} is not one; it was given an object\\.$`), `${label} (allowFingerprintMismatch ${allowFingerprintMismatch})`);
      }
      expect(await held(store), label).toEqual(['bob\'s own note|"globex"']);
      expect(await store.listBlocks(), label).toEqual([]);
      if (kind.name === "file") expect(JSON.parse(await onDisk()).records, label).toEqual(JSON.parse(diskBefore).records);
      const entries = (await store.listOperations({ kind: "snapshot.restore" })) as Array<{ actorUserId?: string; before?: unknown; after?: unknown; metadata?: Record<string, unknown> }>;
      expect(entries, label).toHaveLength(2);
      for (const entry of entries) {
        expect([entry.actorUserId, entry.before, entry.after], label).toEqual(["platform-admin", undefined, undefined]);
        expect(entry.metadata, label).toEqual({
          ticket: "OPS-9",
          restoreRefused: { bundleId: bundle.id, block: 0, field: field.replace("\\[0\\]", "[0]"), given: "an object", reason: expect.stringMatching(/^restoreSnapshot keeps a block's/) as unknown as string }
        });
      }
    }
  });

  it.each(KINDS)("the $name store restores an honest bundle with its block, as before", async (kind) => {
    const bundle = await bundleWithBlock();
    const { store } = await kind.create(mode);
    await store.restoreSnapshot(bundle, { actor: ADMIN });
    expect(await held(store)).toEqual(['ada wants refunds by card|"acme"']);
    expect((await store.listBlocks()).map((block) => [block.scope, block.ownerId, block.workspaceId, block.agentIds])).toEqual([["user", "ada", "ws", ["bot"]]]);
  });

  it.each(KINDS)("the $name store's importPortableState refuses such a block with the same TypeError, and appends nothing", async (kind) => {
    const bundle = await bundleWithBlock();
    for (const [label, field, tamper] of BLOCK_FIELDS) {
      const { store } = await kind.create(mode);
      const error = await caught(() => store.importPortableState({ records: [], blocks: tamper(bundle).blocks, links: [], operations: [] }));
      expectBoundaryTypeError(error, new RegExp(`^importPortableState keeps a block's ${field} only as a primitive \\(a string\\), so it imported nothing: block 0's ${field} is not one; it was given an object\\.$`), label);
      expect([await store.listBlocks(), await store.listOperations()], label).toEqual([[], []]);
    }
  });
});

describe.each(MODES)("%s: a restore of a bundle that is not one, or whose records is not an array (LOW)", (mode) => {
  it.each(KINDS)("the $name store refuses it with a named TypeError before anything, and logs nothing", async (kind) => {
    const bundle = await bundleWithBlock();
    const MALFORMED: ReadonlyArray<readonly [string, () => unknown]> = [
      ["null", () => null],
      ['a string "bundle"', () => "bundle"],
      ["records absent", () => ({ ...bundle, records: undefined })],
      ["records a Set of the records", () => ({ ...bundle, records: new Set(bundle.records) })],
      ["records an array-like object", () => ({ ...bundle, records: { ...Object.fromEntries(bundle.records.entries()), length: bundle.records.length } })],
      ['records a string "x"', () => ({ ...bundle, records: "x" })]
    ];
    for (const [label, make] of MALFORMED) {
      const { store } = await kind.create(mode);
      await store.put(note({ ownerId: "bob", orgId: "globex", content: "bob's own note" }));
      for (const allowFingerprintMismatch of [true, false]) {
        const error = await caught(() => store.restoreSnapshot(make() as MemorySnapshotBundle, { actor: ADMIN, allowFingerprintMismatch }));
        expectBoundaryTypeError(error, /^restoreSnapshot takes a snapshot bundle (whose records is an array|\(an object with a records array\)); it was given .+\. Nothing was restored\.$/, `${label} (allowFingerprintMismatch ${allowFingerprintMismatch})`);
      }
      expect(await held(store), label).toEqual(['bob\'s own note|"globex"']);
      expect(await store.listOperations({ kind: "snapshot.restore" }), label).toEqual([]);
    }
  });
});

describe.each(MODES)("%s: the administrator's reads filter only by primitives (MEDIUM)", (mode) => {
  const READS: ReadonlyArray<readonly [string, string, (store: Store | MemorySnapshotBundleStore, value: unknown) => Promise<unknown>]> = [
    ["exportSnapshot({ scope })", "exportSnapshot", (store, value) => store.exportSnapshot({ scope: value as "user" })],
    ["exportSnapshot({ ownerId })", "exportSnapshot", (store, value) => store.exportSnapshot({ ownerId: value as string })],
    ["snapshot({ agentId })", "snapshot", (store, value) => store.snapshot({ agentId: value as string })],
    ["snapshot({ scope })", "snapshot", (store, value) => store.snapshot({ scope: value as "user" })],
    ["project({ workspaceId })", "project", (store, value) => store.project({ workspaceId: value as string })],
    ["project({ scope })", "project", (store, value) => store.project({ scope: value as "user" })],
    ["listBlocks({ scope })", "listBlocks", (store, value) => store.listBlocks({ scope: value as "user" })],
    ["listBlocks({ ownerId })", "listBlocks", (store, value) => store.listBlocks({ ownerId: value as string })]
  ];
  const VALUES: ReadonlyArray<readonly [string, () => unknown]> = [
    ['new String("user")', () => new String("user")],
    ['an object whose toJSON returns "ada"', () => ({ toJSON: () => "ada" })]
  ];
  const field = (label: string) => /\{ (\w+) \}/.exec(label)![1]!;
  async function expectReadsRefused(store: Store | MemorySnapshotBundleStore, where: string): Promise<void> {
    const logBefore = (await store.listOperations()).length;
    for (const [label, call, read] of READS) {
      for (const [valueLabel, value] of VALUES) {
        expectBoundaryTypeError(await caught(() => read(store, value())), new RegExp(`^A memory ${call} compares its ${field(label)} as a string; it was given an object\\.$`), `${where}: ${label} ${valueLabel}`);
      }
    }
    expect((await store.listOperations()).length, `${where}: no snapshot.create was logged`).toBe(logBefore);
    // The controls: the same reads with strings answer as before.
    expect((await store.exportSnapshot({ scope: "user", ownerId: "ada" })).records.map((record) => record.content)).toEqual(["ada wants refunds by card"]);
    expect((await store.listBlocks({ scope: "user", ownerId: "ada" })).map((block) => block.label)).toEqual(["persona"]);
    expect((await store.project({ workspaceId: "ws" })).nodes.length).toBeGreaterThan(0);
  }
  it.each(KINDS)("the $name store", async (kind) => {
    const { store } = await kind.create(mode);
    await store.put(note());
    await store.createBlock({ label: "persona", content: "be brief", scope: "user", ownerId: "ada", workspaceId: "ws", agentIds: ["bot"] });
    await expectReadsRefused(store, kind.name);
  });
  it("the read-only snapshot bundle store", async () => {
    await expectReadsRefused(new MemorySnapshotBundleStore(await bundleWithBlock()), "bundle store");
  });
});

describe.each(MODES)("%s: a query whose scopes is not an array is the query guard's refusal, before the store is read (LOW)", (mode) => {
  const SCOPES: ReadonlyArray<readonly [string, unknown]> = [
    ["an object with an includes method", { includes: () => true }],
    ['a string "user"', "user"],
    ["absent", undefined],
    ["null", null]
  ];
  it("memoryCallerQuery throws MemoryQueryValidationError for it, and for a query that is not an object", () => {
    for (const [label, scopes] of SCOPES) {
      const error = thrown(() => memoryCallerQuery({ text: "refunds", scopes, ...ADA } as unknown as MemoryQuery, mode));
      expect(error, label).toBeInstanceOf(MemoryQueryValidationError);
      expect((error as Error).message, label).toMatch(/^A memory query needs `scopes` as an array of scope names/);
    }
    for (const query of [null, "refunds", 5]) {
      const error = thrown(() => memoryCallerQuery(query as unknown as MemoryQuery, mode));
      expect(error, String(query)).toBeInstanceOf(MemoryQueryValidationError);
      expect((error as Error).message, String(query)).toBe("A memory query must be an object with `text` and `scopes`.");
    }
  });
  it.each(KINDS)("the $name store's search refuses it before it reads (a load that would throw is never reached)", async (kind) => {
    const { store } = await kind.create(mode);
    await store.put(note());
    const reads = { count: 0 };
    const loaded = store as unknown as { load?: () => Promise<void>; records: Map<string, MemoryRecord> };
    if (kind.name === "file") {
      const load = loaded.load!.bind(store);
      loaded.load = async () => {
        reads.count += 1;
        return load();
      };
    }
    for (const [label, scopes] of SCOPES) {
      expect(await caught(() => store.search({ text: "refunds", scopes, ...ADA } as unknown as MemoryQuery)), label).toBeInstanceOf(MemoryQueryValidationError);
    }
    expect(reads.count, "the file was never read").toBe(0);
  });
});
