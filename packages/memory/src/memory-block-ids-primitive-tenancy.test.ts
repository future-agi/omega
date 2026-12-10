/**
 * S4c round 2: one test per census row whose method, given a value that is not a primitive in place of a record, block or
 * link id, an agent id, or a block's owner, workspace or agents, answered as if it had done the call (a no-op returning
 * success), wrote the value, or answered wrongly, at 454c5d1c0. The census itself: `memory-store-census.test.ts`.
 *
 * The lead's ruling: every such method throws the boundary's error (`memoryTenantPrimitive`'s `TypeError`; a tenant call in
 * `multi-tenant`, `MemoryScopeError`) before anything is read or written. It never answers as if it had done the call, never
 * bumps a block's version and never writes a log line on refusal. Each test below asserts the throw, that the block (its
 * version and agents included), the records, the links and the operation log are as they were, and, for the file store,
 * that the file's bytes are. Honest calls are controls.
 *
 * At 454c5d1c0 (the S4c repair check, HIGH 1 and HIGH 2, LOW 1):
 * - `detachBlock(id, new String("a1"))` matched nothing (`item !== agentId`), bumped the block's version and logged a
 *   `block.detach` entry: the agent kept the block, so a revoke failed open;
 * - `attachBlock` stored a boxed agent id as its string (`uniqueStrings` trims), and threw "value.trim is not a function"
 *   for an array;
 * - `updateBlock` wrote a patch's boxed, array or `toJSON` owner or workspace as given, so the store's own export no longer
 *   restored, and the file store dropped the block on reopen;
 * - `createBlock` refused a non-primitive owner or workspace as "(unknown defect)", and stored a boxed agent id as its string;
 * - `delete`, `deleteLink`, `applyTemporalEnvelope`, `redactMemoryOperations` and `isDurable` answered `false`, `undefined`
 *   or `0` for a boxed id, and a driver's `delete` sent it to its service as the id it stands for;
 * - `listBlocks({ ids })`, `listOperations({ memoryId })` and the exported filters answered `[]`;
 * - a restore kept a boxed link end or log-entry id as given, and an import refused one with the link or log check's message;
 * - a lease review's `deniedRecordIds: [new String(id)]` denied nothing.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  FileMemoryStore,
  InMemoryMemoryStore,
  MemoryScopeError,
  PgVectorMemoryStore,
  SqliteVectorMemoryStore,
  admittedMemoryRecords,
  createBitemporalEnvelope,
  createMemoryBlock,
  createTenantScopedMemoryStore,
  evaluateSharedMemoryLease,
  filterMemoryRecordsForScopeIdentity,
  memoryRecordsVisibleToCaller,
  searchMemoryRecords,
  type MemoryQuery,
  type MemoryRecord
} from "./index.js";
import type { ContextLease } from "./context-lease.js";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-block-ids-primitive-"));
  dirs.push(dir);
  return dir;
}

const MODES = ["multi-tenant", "single-org"] as const;
type Mode = (typeof MODES)[number];
const NO_LEGS = { embedder: null, lexical: null } as const;
const ADA = { ownerId: "ada", orgId: "acme" } as const;
const ADMIN = { userId: "platform-admin" } as const;
const note = () => ({ scope: "user" as const, ...ADA, content: "ada wants refunds by card", tags: [], importance: 0.5 });

/** A value that is not a primitive standing for `s`: `[label, make]`. `[s]` is what JSON.parse gives for a request body. */
const VALUES: ReadonlyArray<readonly [string, (s: string) => unknown]> = [
  ["new String(s)", (s) => new String(s)],
  ["[s]", (s) => [s]],
  ["{ toJSON: () => s }", (s) => ({ toJSON: () => s })]
];

async function caught(call: () => unknown): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  return undefined;
}

type Connector = InMemoryMemoryStore | FileMemoryStore;
interface Built {
  readonly store: Connector;
  readonly file?: string;
  readonly record: MemoryRecord;
  readonly blockId: string;
  readonly linkId: string;
  readonly reopen?: () => Connector;
}
/** An in-memory or file store holding one record (ada's), a block attached to a1 and a2, and a link between them. */
async function built(kind: "in-memory" | "file", mode: Mode): Promise<Built> {
  const file = kind === "file" ? path.join(await scratchDir(), "memory.json") : undefined;
  const open = (): Connector => (file === undefined ? new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode }) : new FileMemoryStore(file, { ...NO_LEGS, tenancy: mode }));
  const store = open();
  const record = await store.put(note(), { actor: ADMIN });
  const block = await store.createBlock({ label: "core", content: "ada's runbook", scope: "user", ownerId: "ada", workspaceId: "w1", agentIds: ["a1", "a2"] });
  const link = await store.createLink({ sourceId: record.id, targetId: block.id, kind: "supports" });
  return { store, record, blockId: block.id, linkId: link.id, ...(file !== undefined ? { file, reopen: open } : {}) };
}
/** Everything a store holds, as JSON: records, blocks (versions and agents included), links and the operation log. */
async function held(store: Connector): Promise<string> {
  return JSON.stringify({ records: await store.list(undefined, { allTenants: true }), blocks: await store.listBlocks(), links: await store.listLinks(), operations: await store.listOperations() });
}
/**
 * The refusal of one call on `built`: it throws `pattern` (a `TypeError`, or the class given) and the store, and its file, are
 * as they were. Returns nothing; each failed expectation names the call.
 */
async function expectRefusedUnchanged(b: Built, label: string, call: () => unknown, pattern: RegExp, errorClass: new (...a: never[]) => Error = TypeError): Promise<void> {
  const before = await held(b.store);
  const bytes = b.file !== undefined ? await readFile(b.file, "utf8") : undefined;
  const error = await caught(call);
  expect(error, label).toBeInstanceOf(errorClass);
  expect((error as Error).message, label).toMatch(pattern);
  expect(await held(b.store), `${label}: nothing changed, no version bump, no log entry`).toBe(before);
  if (b.file !== undefined) expect(await readFile(b.file, "utf8"), `${label}: the file is unchanged`).toBe(bytes);
}
const STORES = ["in-memory", "file"] as const;

describe.each(MODES)("%s", (mode) => {
  describe.each(STORES)("%s store", (kind) => {
    it("detachBlock: an agent id that is not a primitive is refused; the block stays attached, its version and log unchanged", async () => {
      const b = await built(kind, mode);
      for (const [label, bad] of VALUES) {
        await expectRefusedUnchanged(b, label, () => b.store.detachBlock(b.blockId, bad("a1") as string), /^A memory detachBlock compares its agentId as a string; it was given an object\.$/);
      }
      const [block] = await b.store.listBlocks({ ids: [b.blockId] });
      expect([block!.agentIds, block!.version]).toEqual([["a1", "a2"], 1]);
      expect((await b.store.listBlocks({ agentId: "a1" })).map((found) => found.id)).toEqual([b.blockId]);
      // The control: an honest detach removes the agent and logs one entry.
      expect((await b.store.detachBlock(b.blockId, "a1")).agentIds).toEqual(["a2"]);
      expect((await b.store.listOperations({ blockId: b.blockId })).map((op) => op.kind)).toEqual(["block.create", "block.detach"]);
    });

    it("attachBlock: an agent id that is not a primitive is refused with the boundary's message (not stored as its string, not 'value.trim')", async () => {
      const b = await built(kind, mode);
      for (const [label, bad] of VALUES) {
        await expectRefusedUnchanged(b, label, () => b.store.attachBlock(b.blockId, bad("a3") as string), /^A memory attachBlock compares its agentId as a string; it was given an object\.$/);
      }
      expect((await b.store.attachBlock(b.blockId, "a3")).agentIds).toEqual(["a1", "a2", "a3"]);
    });

    it("attachBlock, detachBlock and updateBlock: a block id that is not a primitive is refused, not 'Unknown memory block'", async () => {
      const b = await built(kind, mode);
      for (const [label, bad] of VALUES) {
        await expectRefusedUnchanged(b, `attach ${label}`, () => b.store.attachBlock(bad(b.blockId) as string, "a3"), /^A memory attachBlock compares its block id as a string; it was given an object\.$/);
        await expectRefusedUnchanged(b, `detach ${label}`, () => b.store.detachBlock(bad(b.blockId) as string, "a1"), /^A memory detachBlock compares its block id as a string; it was given an object\.$/);
        await expectRefusedUnchanged(b, `update ${label}`, () => b.store.updateBlock(bad(b.blockId) as string, { label: "renamed" }), /^A memory updateBlock compares its block id as a string; it was given an object\.$/);
      }
    });

    it("updateBlock: a patch's ownerId, workspaceId or agentIds entry that is not a primitive is refused before the read", async () => {
      const b = await built(kind, mode);
      for (const [label, bad] of VALUES) {
        for (const [field, patch] of [
          ["ownerId", { ownerId: bad("bob") }],
          ["workspaceId", { workspaceId: bad("w2") }],
          ["agentIds[1]", { agentIds: ["a1", bad("a9")] }]
        ] as const) {
          await expectRefusedUnchanged(b, `${field} ${label}`, () => b.store.updateBlock(b.blockId, patch as never), new RegExp(`^updateBlock keeps a block's ${field.replace(/[[\]]/g, "\\$&")} only as a primitive \\(a string\\), so it updated nothing: this block's ${field.replace(/[[\]]/g, "\\$&")} is not one; it was given an object\\.$`));
        }
      }
      // The updated block is checked as a created one: a label that is not a string is refused, nothing written.
      await expectRefusedUnchanged(b, "label 42", () => b.store.updateBlock(b.blockId, { label: 42 as unknown as string }), /^Refusing to store a memory block the read path would reject \(label must be a string\)/, Error);
    });

    it("updateBlock: an honest update, then the store's own export, then a restore round-trips; a file reopen keeps the block", async () => {
      const b = await built(kind, mode);
      const updated = await b.store.updateBlock(b.blockId, { ownerId: "bob", workspaceId: "w2", agentIds: ["a1", "a9"] }, ADMIN);
      expect(updated).toMatchObject({ ownerId: "bob", workspaceId: "w2", agentIds: ["a1", "a9"], version: 2 });
      const bundle = await b.store.exportSnapshot();
      await b.store.restoreSnapshot(bundle, { actor: ADMIN });
      expect((await b.store.listBlocks()).map((block) => [block.id, block.ownerId, block.workspaceId, block.agentIds, block.version])).toEqual([[b.blockId, "bob", "w2", ["a1", "a9"], 2]]);
      if (b.reopen !== undefined) {
        const reopened = b.reopen();
        expect((await reopened.listBlocks()).map((block) => [block.id, block.ownerId, block.version])).toEqual([[b.blockId, "bob", 2]]);
        expect((reopened as FileMemoryStore).loadReport()?.unreadable).toEqual([]);
      }
    });

    it("createBlock: a scope, owner, workspace or agent that is not a primitive gets the boundary's message (not 'unknown defect'); a boxed agent is not stored", async () => {
      const b = await built(kind, mode);
      for (const [label, bad] of VALUES) {
        for (const [field, block] of [
          ["ownerId", { ownerId: bad("ada") }],
          ["workspaceId", { workspaceId: bad("w1") }],
          ["agentIds[0]", { agentIds: [bad("a3")] }],
          ["scope", { scope: bad("user") }]
        ] as const) {
          await expectRefusedUnchanged(b, `${field} ${label}`, () => b.store.createBlock({ label: "core", content: "x", scope: "user", ...block } as never), new RegExp(`^createBlock keeps a block's ${field.replace(/[[\]]/g, "\\$&")} only as a primitive \\(a string\\), so it wrote nothing: this block's ${field.replace(/[[\]]/g, "\\$&")} is not one; it was given an object\\.$`));
        }
      }
      await expectRefusedUnchanged(b, "agentIds an object", () => b.store.createBlock({ label: "core", content: "x", scope: "user", agentIds: { 0: "a1" } } as never), /^createBlock keeps a block's agentIds only as an array of primitives \(strings\), so it wrote nothing: this block's agentIds is not one; it was given an object\.$/);
    });

    it("delete: a record id that is not a primitive is refused (it answered false); the record is kept", async () => {
      const b = await built(kind, mode);
      for (const [label, bad] of VALUES) {
        const call = () => b.store.delete(bad(b.record.id) as string, { identity: ADA });
        if (mode === "multi-tenant") await expectRefusedUnchanged(b, label, call, /^A delete in a multi-tenant memory store compares the delete's id as a string, and it was given an object\./, MemoryScopeError);
        else await expectRefusedUnchanged(b, label, call, /^A memory delete compares the delete's id as a string; it was given an object\.$/);
        if (mode === "single-org") await expectRefusedUnchanged(b, `${label}, the administrator's`, () => b.store.delete(bad(b.record.id) as string), /^A memory delete compares the delete's id as a string; it was given an object\.$/);
      }
      expect(await b.store.delete(b.record.id, { identity: ADA })).toBe(true);
    });

    it("deleteLink: a link id that is not a primitive is refused (it answered false); the link is kept", async () => {
      const b = await built(kind, mode);
      for (const [label, bad] of VALUES) {
        await expectRefusedUnchanged(b, label, () => b.store.deleteLink(bad(b.linkId) as string), /^A memory deleteLink compares its link id as a string; it was given an object\.$/);
      }
      expect(await b.store.deleteLink(b.linkId)).toBe(true);
    });

    it("createLink: a source or target id that is not a primitive gets the boundary's message, not the link check's", async () => {
      const b = await built(kind, mode);
      for (const [label, bad] of VALUES) {
        await expectRefusedUnchanged(b, `source ${label}`, () => b.store.createLink({ sourceId: bad(b.record.id) as string, targetId: b.blockId, kind: "supports" }), /^createLink keeps a link's sourceId only as a primitive \(a string\), so it wrote nothing: this link's sourceId is not one; it was given an object\.$/);
        await expectRefusedUnchanged(b, `target ${label}`, () => b.store.createLink({ sourceId: b.record.id, targetId: bad(b.blockId) as string, kind: "supports" }), /^createLink keeps a link's targetId only as a primitive \(a string\), so it wrote nothing: this link's targetId is not one; it was given an object\.$/);
      }
    });

    it("listBlocks({ ids }) and listOperations({ memoryId, blockId, linkId, actorAgentId }): an id that is not a primitive is refused (they answered [])", async () => {
      const b = await built(kind, mode);
      for (const [label, bad] of VALUES) {
        await expectRefusedUnchanged(b, `ids ${label}`, () => b.store.listBlocks({ ids: [bad(b.blockId) as string] }), /^A memory listBlocks compares its ids\[0\] as a string; it was given an object\.$/);
        for (const [field, value] of [["memoryId", b.record.id], ["blockId", b.blockId], ["linkId", b.linkId], ["actorAgentId", "a1"]] as const) {
          await expectRefusedUnchanged(b, `${field} ${label}`, () => b.store.listOperations({ [field]: bad(value) } as never), new RegExp(`^A memory listOperations compares its ${field} as a string; it was given an object\\.$`));
        }
      }
      expect((await b.store.listBlocks({ ids: [b.blockId] })).length).toBe(1);
      expect((await b.store.listOperations({ memoryId: b.record.id })).map((op) => op.kind)).toEqual(["record.put"]);
    });

    it("applyTemporalEnvelope and redactMemoryOperations: a record id that is not a primitive is refused (they answered undefined and 0)", async () => {
      const b = await built(kind, mode);
      const envelope = createBitemporalEnvelope({ validFrom: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:00.000Z" });
      for (const [label, bad] of VALUES) {
        await expectRefusedUnchanged(b, `temporal ${label}`, () => b.store.applyTemporalEnvelope(bad(b.record.id) as string, envelope), /^A memory applyTemporalEnvelope compares its id as a string; it was given an object\.$/);
        await expectRefusedUnchanged(b, `redact ${label}`, () => b.store.redactMemoryOperations(bad(b.record.id) as string), /^A memory redactMemoryOperations compares its memoryId as a string; it was given an object\.$/);
      }
      expect(await b.store.applyTemporalEnvelope(b.record.id, envelope)).toMatchObject({ id: b.record.id });
    });

    it("vectorSearch: a record id or scope that is not a primitive is refused before the vector source is asked", async () => {
      const asked: unknown[] = [];
      const source = { vectorSearch: async (request: unknown) => (asked.push(request), undefined) };
      const file = kind === "file" ? path.join(await scratchDir(), "memory.json") : undefined;
      const store = file === undefined ? new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode, vectorSource: source }) : new FileMemoryStore(file, { ...NO_LEGS, tenancy: mode, vectorSource: source });
      for (const [label, bad] of VALUES) {
        for (const request of [{ text: "x", recordIds: [bad("mem-1")], scopes: ["user"] }, { text: "x", recordIds: ["mem-1"], scopes: [bad("user")] }]) {
          const error = await caught(() => store.vectorSearch(request as never));
          expect((error as Error | undefined)?.message ?? "answered without throwing", label).toMatch(/^A memory vectorSearch compares its (recordIds|scopes)\[0\] as a string; it was given an object\.$/);
        }
      }
      expect(asked).toEqual([]);
      await store.vectorSearch({ text: "x", recordIds: ["mem-1"], scopes: ["user"] });
      expect(asked).toEqual([{ text: "x", recordIds: ["mem-1"], scopes: ["user"] }]);
    });

    it("restoreSnapshot: a link end or (with replaceOperations) a log entry's id that is not a primitive is refused, with its one refusal entry", async () => {
      const b = await built(kind, mode);
      const bundle = await b.store.exportSnapshot();
      for (const [label, bad] of VALUES) {
        for (const [list, field, value, options] of [
          ["links", "sourceId", b.record.id, {}],
          ["links", "targetId", b.blockId, {}],
          ["operations", "memoryId", b.record.id, { replaceOperations: true }]
        ] as const) {
          const items = [...(bundle as unknown as Record<string, Array<Record<string, unknown>>>)[list]!];
          const at = items.findIndex((item) => item[field] === value);
          items[at] = { ...items[at], [field]: bad(value) };
          const before = await held(b.store);
          const error = await caught(() => b.store.restoreSnapshot({ ...bundle, [list]: items } as never, { allowFingerprintMismatch: true, actor: ADMIN, ...options }));
          const kindName = list === "links" ? "link" : "operation";
          expect((error as Error | undefined)?.message ?? "restored without throwing", `${list} ${field} ${label}`).toBe(`restoreSnapshot keeps ${kindName === "operation" ? "an" : "a"} ${kindName}'s ${field} only as a primitive (a string), so it restored nothing: ${kindName} ${at}'s ${field} is not one; it was given an object.`);
          const after = JSON.parse(await held(b.store)) as { operations: Array<{ kind: string; metadata?: Record<string, unknown> }> };
          const was = JSON.parse(before) as { operations: unknown[] };
          expect(after.operations.length, `${list} ${field}: exactly one entry`).toBe(was.operations.length + 1);
          expect(after.operations.at(-1)).toMatchObject({ kind: "snapshot.restore", metadata: { restoreRefused: { [kindName]: at, field, given: "an object" } } });
          expect(JSON.stringify({ ...after, operations: after.operations.slice(0, -1) })).toBe(JSON.stringify({ ...JSON.parse(before), operations: was.operations }));
        }
      }
      await b.store.restoreSnapshot(bundle, { actor: ADMIN });
      expect((await b.store.listLinks()).map((link) => link.id)).toEqual([b.linkId]);
    });

    it("importPortableState: a link end or a log entry's id that is not a primitive gets the boundary's message; nothing is imported", async () => {
      const b = await built(kind, mode);
      for (const [label, bad] of VALUES) {
        await expectRefusedUnchanged(b, `link ${label}`, () => b.store.importPortableState({ records: [], blocks: [], links: [{ id: "lnk-new", sourceId: bad(b.record.id), targetId: b.blockId, kind: "supports", weight: 0.5, createdAt: "2026-10-01T00:00:00.000Z" }], operations: [] } as never), /^importPortableState keeps a link's sourceId only as a primitive \(a string\), so it imported nothing: link 0's sourceId is not one; it was given an object\.$/);
        await expectRefusedUnchanged(b, `operation ${label}`, () => b.store.importPortableState({ records: [], blocks: [], links: [], operations: [{ id: "op-new", kind: "record.put", createdAt: "2026-10-01T00:00:00.000Z", memoryId: bad(b.record.id) }] } as never), /^importPortableState keeps an operation's memoryId only as a primitive \(a string\), so it imported nothing: operation 0's memoryId is not one; it was given an object\.$/);
      }
    });

    it("a tenant view's delete and redactMemoryOperations: an id that is not a primitive is refused (they answered false and 0)", async () => {
      const b = await built(kind, mode);
      const view = createTenantScopedMemoryStore(b.store, ADA) as typeof b.store & { redactMemoryOperations(id: string): Promise<number> };
      for (const [label, bad] of VALUES) {
        const pattern = mode === "multi-tenant" ? /^A delete in a multi-tenant memory store compares the delete's id as a string, and it was given an object\./ : /^A memory delete compares the delete's id as a string; it was given an object\.$/;
        await expectRefusedUnchanged(b, `delete ${label}`, () => view.delete(bad(b.record.id) as string), pattern, mode === "multi-tenant" ? MemoryScopeError : TypeError);
        await expectRefusedUnchanged(b, `redact ${label}`, () => view.redactMemoryOperations(bad(b.record.id) as string), /^A memory redactMemoryOperations compares its memoryId as a string; it was given an object\.$/);
      }
      expect(await view.delete(b.record.id)).toBe(true);
    });
  });

  it("FileMemoryStore.isDurable: a record id that is not a primitive is refused (it answered false)", async () => {
    const b = await built("file", mode);
    for (const [label, bad] of VALUES) {
      await expectRefusedUnchanged(b, label, () => (b.store as FileMemoryStore).isDurable(bad(b.record.id) as string), /^A memory isDurable compares its id as a string; it was given an object\.$/);
    }
    expect(await (b.store as FileMemoryStore).isDurable(b.record.id)).toBe(true);
  });

  it("a driver's delete: a record id that is not a primitive is refused before its service (pgvector sent it as the id it stands for)", async () => {
    const sent: unknown[] = [];
    const store = new (PgVectorMemoryStore as unknown as new (...a: unknown[]) => PgVectorMemoryStore)({ query: async (_sql: string, payload: unknown) => (sent.push(payload), []) }, { ...NO_LEGS, tenancy: mode });
    for (const [label, bad] of VALUES) {
      const error = await caught(() => store.delete(bad("mem-1") as string, { identity: ADA }));
      expect(error, label).toBeInstanceOf(mode === "multi-tenant" ? MemoryScopeError : TypeError);
      if (mode === "single-org") expect(await caught(() => store.delete(bad("mem-1") as string)), `${label}, the administrator's`).toBeInstanceOf(TypeError);
    }
    expect(sent).toEqual([]);
  });

  it("SqliteVectorMemoryStore.redactMemoryOperations: a record id that is not a primitive is refused (it answered 0)", async () => {
    const store = await SqliteVectorMemoryStore.open(path.join(await scratchDir(), "memory.db"), { ...NO_LEGS, tenancy: mode });
    for (const [label, bad] of VALUES) {
      expect(((await caught(() => store.redactMemoryOperations(bad("mem-1") as string))) as Error | undefined)?.message ?? "answered without throwing", label).toBe("A memory redactMemoryOperations compares its memoryId as a string; it was given an object.");
    }
    expect(await store.redactMemoryOperations("mem-1")).toBe(0);
    await store.close();
  });
});

describe("the exported helpers a custom store may call run the boundary (they answered [] or passed a denied id)", () => {
  const record = { ...note(), id: "mem-1", createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z" } as MemoryRecord;
  it("memoryRecordsVisibleToCaller and filterMemoryRecordsForScopeIdentity: an identity id that is not a primitive", () => {
    for (const [label, bad] of VALUES) {
      expect(() => memoryRecordsVisibleToCaller([record], { identity: { ...ADA, ownerId: bad("ada") as string } }), label).toThrow(/^A memory list compares the identity's ownerId as a string; it was given an object\.$/);
      expect(() => filterMemoryRecordsForScopeIdentity([record], { ...ADA, ownerId: bad("ada") as string }), label).toThrow(/^A memory list compares the identity's ownerId as a string; it was given an object\.$/);
    }
    expect(memoryRecordsVisibleToCaller([record], { identity: ADA })).toEqual([record]);
  });

  it("admittedMemoryRecords and searchMemoryRecords: a query's scope or id that is not a primitive", () => {
    for (const [label, bad] of VALUES) {
      for (const query of [{ text: "refunds", scopes: [bad("user")], ...ADA }, { text: "refunds", scopes: ["user"], ...ADA, orgId: bad("acme") }]) {
        expect(() => admittedMemoryRecords([record], query as unknown as MemoryQuery), label).toThrow(/^A memory search compares the query's (scope|orgId) as a string; it was given an object\.$/);
        expect(() => searchMemoryRecords([record], query as unknown as MemoryQuery), label).toThrow(/^A memory search compares the query's (scope|orgId) as a string; it was given an object\.$/);
      }
    }
    expect(admittedMemoryRecords([record], { text: "refunds", scopes: ["user"], ...ADA })).toEqual([record]);
  });

  it("evaluateSharedMemoryLease: a denied record id, a ref id or the actor that is not a primitive is refused (a denied boxed id denied nothing)", () => {
    const block = createMemoryBlock({ label: "runbook", content: "steps", scope: "workspace", workspaceId: "w1", agentIds: ["reviewer"] });
    const lease = (refs: ContextLease["refs"]): ContextLease => ({
      id: "lease_1",
      issuer: { id: "agent:planner", kind: "agent", agentId: "planner" },
      holder: { id: "agent:reviewer", kind: "agent", agentId: "reviewer" },
      refs,
      permissions: ["read"],
      createdAt: "2026-05-30T00:00:00.000Z"
    });
    const now = "2026-06-01T00:00:00.000Z";
    const honest = evaluateSharedMemoryLease({ lease: lease([{ kind: "memory", id: record.id }]), records: [record], operation: "read", policy: { deniedRecordIds: [record.id] }, now });
    expect(honest.passed).toBe(false);
    for (const [label, bad] of VALUES) {
      expect(() => evaluateSharedMemoryLease({ lease: lease([{ kind: "memory", id: record.id }]), records: [record], operation: "read", policy: { deniedRecordIds: [bad(record.id) as string] }, now }), label).toThrow(/^A memory evaluateSharedMemoryLease compares its policy\.deniedRecordIds\[0\] as a string; it was given an object\.$/);
      expect(() => evaluateSharedMemoryLease({ lease: lease([{ kind: "memory", id: bad(block.id) as string }]), blocks: [block], operation: "read", now }), label).toThrow(/^A memory evaluateSharedMemoryLease compares its lease\.refs\[0\]\.id as a string; it was given an object\.$/);
      expect(() => evaluateSharedMemoryLease({ lease: lease([{ kind: "memory", id: block.id }]), blocks: [block], actorAgentId: bad("reviewer") as string, operation: "read", now }), label).toThrow(/^A memory evaluateSharedMemoryLease compares its actorAgentId as a string; it was given an object\.$/);
    }
    expect(evaluateSharedMemoryLease({ lease: lease([{ kind: "memory", id: block.id }]), blocks: [block], operation: "read", now }).passed).toBe(true);
  });
});
