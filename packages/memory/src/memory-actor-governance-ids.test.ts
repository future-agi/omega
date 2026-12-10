/**
 * S4c polish (lead ruling 117(2) and (5)), red first at 586d556d1: the ids that name who acted.
 *
 * (2) An operation actor's `agentId` and `userId` are taken only as non-empty strings, or absent, in `memoryOperationActor`
 * (every logged write, the drivers', Vertex's, the view's and the CLI adapter's put), the gate's `frozenActor` (every delete)
 * and the restore's `checkedActor` (`memoryRestoreBundle`), as the repair's `checkActor` already took the id it needs. At
 * 586d556d1 the boundary refused only a value that is not a primitive: `5`, `null`, `true` and `""` were logged as given (a file
 * store then set the entry aside on reopen, "not a valid memory operation"), a bigint made every later export throw, and a
 * symbol, dropped by JSON, failed the export's fingerprint after a round trip. A file store that already holds such an entry
 * keeps it in its log on reopen and reports it by name, with the count (`MemoryHeldOperationActorWarning`), only when each such
 * id is `""` (polish 3, red first at aece53bee); one whose actor id is a number, a boolean, `null`, an array or an object is set
 * aside in `loadReport().unreadable` and kept in the file verbatim, as at 586d556d1 and e8b954dad. Either way the store's own
 * export restores with its log (`replaceOperations: true`) into an in-memory and a file store (core's census: into core SQLite),
 * and its portable export imports into an in-memory and a file store.
 *
 * (5) Every governance record builder (consolidation plans, receipts, rehearsals, applies, rollbacks, cycles, migration and
 * conflict-policy reviews, the rest-cycle pressure and the consolidation apply port's `applyConsolidation`) takes its `actorId`
 * and `reviewerId`, and the ones it falls back to, the same way: a bad value fails the governed action closed with the reason,
 * before anything is read or written, and no receipt is saved. At 586d556d1 each recorded the value as given.
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { afterAll, describe, expect, it, vi } from "vitest";

import * as memory from "./index.js";
import { FileMemoryStore, InMemoryMemoryConsolidationReceiptStore, InMemoryMemoryStore, createBitemporalEnvelope, createTenantScopedMemoryStore, type MemoryRecord, type MemoryStore } from "./index.js";
import { applyConsolidation, type ConsolidationApplyPort } from "./memory-consolidation-apply.js";
import * as consolidationApply from "./memory-consolidation-apply.js";

const fileStore = (file: string, options: ConstructorParameters<typeof FileMemoryStore>[1] = {}): FileMemoryStore => new FileMemoryStore(file, { ...options, encryption: false });

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function scratchFile(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-actor-governance-ids-"));
  dirs.push(dir);
  return path.join(dir, "memory.json");
}

const MODES = ["multi-tenant", "single-org"] as const;
type Mode = (typeof MODES)[number];
const NO_LEGS = { embedder: null, lexical: null } as const;
const ADA = { ownerId: "ada", orgId: "acme" } as const;
const ADMIN = { userId: "platform-admin" } as const;
const AT = "2026-10-01T00:00:00.000Z";
const note = (extra: Record<string, unknown> = {}) => ({ scope: "user" as const, ...ADA, content: "ada wants refunds by card", tags: [] as string[], importance: 0.5, ...extra });
const envelope = () => createBitemporalEnvelope({ validFrom: "2026-01-01T00:00:00.000Z", recordedAt: "2026-01-01T00:00:00.000Z" });

/** The values the ruling names, each with what the boundary's message says it was given. */
const BAD_IDS: ReadonlyArray<readonly [label: string, value: unknown, given: string]> = [
  ["5", 5, "a number"],
  ["null", null, "null"],
  ["true", true, "a boolean"],
  ["5n", 5n, "a bigint"],
  ['Symbol("a1")', Symbol("a1"), "a symbol"],
  ['{ name: "a1" }', { name: "a1" }, "an object"],
  ['""', "", "an empty string"]
];
/** The boundary's message for an id that names who acted: `what` is "A memory put compares its actor.agentId". */
const refusal = (what: string, given: string): string => (given === "an empty string" ? `${what} as a non-empty string; it was given an empty string.` : `${what} as a string; it was given ${given}.`);

/** An export this polish adds, read from the package as it is, so a tree without it fails an assertion, not its import. */
function api<T>(name: string): T {
  const value = (memory as unknown as Record<string, unknown>)[name];
  expect(typeof value, `@omega/memory exports ${name}`).not.toBe("undefined");
  return value as T;
}
async function caught(call: () => unknown): Promise<unknown> {
  try {
    await call();
  } catch (error) {
    return error;
  }
  return undefined;
}
type AnyStore = Record<string, (...args: unknown[]) => Promise<unknown>>;
/** What a store holds: its records, blocks (versions included), links and operation log; a bigint or a symbol a tree wrongly logged is shown, not thrown on. */
async function held(store: MemoryStore): Promise<string> {
  const s = store as unknown as AnyStore;
  const shown = (_key: string, value: unknown): unknown => (typeof value === "bigint" ? `<bigint ${value}>` : typeof value === "symbol" ? `<${String(value)}>` : value);
  return JSON.stringify({ records: await s["list"]!(undefined, { allTenants: true }), blocks: await s["listBlocks"]!(), links: await s["listLinks"]!(), operations: await s["listOperations"]!() }, shown);
}
async function seeded(kind: "in-memory" | "file", mode: Mode): Promise<{ store: InMemoryMemoryStore | FileMemoryStore; file?: string; recordId: string; blockId: string; linkId: string }> {
  const file = kind === "file" ? await scratchFile() : undefined;
  const store = file !== undefined ? fileStore(file, { ...NO_LEGS, tenancy: mode }) : new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode });
  const record = await store.put(note(), { actor: ADMIN });
  const block = await store.createBlock({ label: "core", content: "ada's block", scope: "user", ownerId: "ada", agentIds: ["a1", "a2"] }, ADMIN);
  const link = await store.createLink({ sourceId: record.id, targetId: block.id, kind: "supports" }, ADMIN);
  return { store, ...(file !== undefined ? { file } : {}), recordId: record.id, blockId: block.id, linkId: link.id };
}

/** Each logged write of the in-memory and file stores, called with `actor` in the position it takes one. */
const LOGGED_WRITES: ReadonlyArray<readonly [string, (store: InMemoryMemoryStore | FileMemoryStore, actor: never, ids: { recordId: string; blockId: string; linkId: string }) => Promise<unknown>]> = [
  ["put", (s, actor) => s.put(note(), { actor })],
  ["delete", (s, actor, ids) => s.delete(ids.recordId, { identity: ADA, actor })],
  ["applyTemporalEnvelope", (s, actor, ids) => s.applyTemporalEnvelope(ids.recordId, envelope(), { actor })],
  ["applyConsolidationWrite", (s, actor, ids) => s.applyConsolidationWrite({ ...note(), id: ids.recordId, tags: ["consolidated"] } as never, { actor })],
  ["createBlock", (s, actor) => s.createBlock({ label: "c", content: "x", scope: "user" }, actor)],
  ["updateBlock", (s, actor, ids) => s.updateBlock(ids.blockId, { label: "renamed" }, actor)],
  ["attachBlock", (s, actor, ids) => s.attachBlock(ids.blockId, "a3", actor)],
  ["detachBlock", (s, actor, ids) => s.detachBlock(ids.blockId, "a1", actor)],
  ["createLink", (s, actor, ids) => s.createLink({ sourceId: ids.recordId, targetId: ids.blockId, kind: "supports" }, actor)],
  ["deleteLink", (s, actor, ids) => s.deleteLink(ids.linkId, actor)],
  ["rewriteHeldTenantIds", (s, actor, ids) => s.rewriteHeldTenantIds(ids.recordId, { orgId: "acme" }, { actor })]
];

describe.each(MODES)("%s: (2) an operation actor's agentId and userId are non-empty strings, or absent", (mode: Mode) => {
  it.each(["in-memory", "file"] as const)("%s: each logged write refuses 5, null, true, 5n, a Symbol, an object and the empty string, writing and logging nothing; the store's own export still restores with its log", async (kind) => {
    const { store, file, ...ids } = await seeded(kind, mode);
    let cells = 0;
    for (const [call, write] of LOGGED_WRITES) {
      for (const field of ["agentId", "userId"] as const) {
        for (const [label, value, given] of BAD_IDS) {
          const before = await held(store);
          const error = await caught(() => write(store, { ...(field === "agentId" ? { userId: "platform-admin" } : { agentId: "a1" }), [field]: value } as never, ids));
          expect(error, `${call} ${field} ${label}`).toBeInstanceOf(TypeError);
          expect((error as Error).message, `${call} ${field} ${label}`).toBe(refusal(`A memory ${call} compares its actor.${field}`, given));
          expect(await held(store), `${call} ${field} ${label}: nothing written, no version bump, no log entry`).toBe(before);
          cells += 1;
        }
      }
    }
    expect(cells).toBe(154);
    // A restore refused for its actor writes no entry at all, before it reads the bundle.
    const bundle = await store.exportSnapshot();
    const before = await held(store);
    for (const [label, value, given] of BAD_IDS) {
      expect(await caught(() => store.restoreSnapshot(bundle, { actor: { agentId: value } as never })), label).toMatchObject({ name: "TypeError", message: refusal("A memory restoreSnapshot compares its actor.agentId", given) });
    }
    expect(await held(store), "no restore entry").toBe(before);
    await store.restoreSnapshot(await store.exportSnapshot(), { replaceOperations: true, actor: ADMIN });
    JSON.parse(JSON.stringify(await store.exportSnapshot()));
    if (file !== undefined) {
      const reopened = fileStore(file, { ...NO_LEGS, tenancy: mode });
      await reopened.list(undefined, { allTenants: true });
      expect(reopened.loadReport()?.unreadable ?? []).toEqual([]);
    }
  });

  it("memoryOperationActor, memoryActorOptions, the gate's delete call, memoryDeleteAuditEntry, memoryRestoreBundle and the repair refuse each value; an absent id and a non-empty string pass", async () => {
    const restoreBundle = api<typeof memory.memoryRestoreBundle>("memoryRestoreBundle");
    for (const field of ["agentId", "userId"] as const) {
      for (const [label, value, given] of BAD_IDS) {
        const actor = { [field]: value } as never;
        expect(() => memory.memoryOperationActor(actor, "createBlock"), `${field} ${label}`).toThrow(refusal(`A memory createBlock compares its actor.${field}`, given));
        expect(() => memory.memoryActorOptions({ actor }, "put"), `${field} ${label}`).toThrow(refusal(`A memory put compares its actor.${field}`, given));
        expect(() => memory.memoryAuditedDeleteCall({ actor }, "single-org", "mem-1"), `${field} ${label}`).toThrow(refusal(`A memory delete compares its actor.${field}`, given));
        let logged = 0;
        expect(await caught(() => restoreBundle({ records: [] } as never, { actor }, () => void (logged += 1))), `${field} ${label}`).toMatchObject({ name: "TypeError", message: refusal(`A memory restoreSnapshot compares its actor.${field}`, given) });
        expect(logged, "no refusal entry").toBe(0);
        for (const apply of [false, true]) {
          const store = new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode });
          expect(await caught(() => memory.repairMemoryHeldTenantIds(store, { apply, actor: { userId: "platform-admin", agentId: "a1", [field]: value } as never })), `${field} ${label} apply=${apply}`).toMatchObject({ name: "TypeError", message: refusal(`A memory repairMemoryHeldTenantIds compares its actor.${field}`, given) });
        }
      }
    }
    expect(memory.memoryOperationActor({ agentId: "a1", metadata: { why: "x" } }, "put")).toEqual({ agentId: "a1", metadata: { why: "x" } });
    expect(memory.memoryOperationActor({ userId: undefined, agentId: "a1" }, "put")).toEqual({ agentId: "a1" });
    expect(memory.memoryDeleteAuditEntry(memory.memoryAuditedDeleteCall({ actor: { userId: "u1" } }, "single-org", "mem-1"))).toEqual({ actor: { userId: "u1" } });
  });

  it("a tenant view refuses each value on put and delete before its store is called", async () => {
    const { store, recordId } = await seeded("in-memory", mode);
    const view = createTenantScopedMemoryStore(store, ADA);
    const before = await held(store);
    let reached = 0;
    const inner = store as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const method of ["put", "delete", "list"]) {
      const original = inner[method]!.bind(store);
      inner[method] = (...args: unknown[]) => {
        reached += 1;
        return original(...args);
      };
    }
    for (const [label, value, given] of BAD_IDS) {
      expect(await caught(() => view.put(note(), { actor: { agentId: value } as never })), label).toMatchObject({ name: "TypeError", message: refusal("A memory put compares its actor.agentId", given) });
      expect(await caught(() => view.delete(recordId, { actor: { userId: value } as never })), label).toMatchObject({ name: "TypeError", message: refusal("A memory delete compares its actor.userId", given) });
    }
    expect(reached, "the store was never called").toBe(0);
    expect(await held(store)).toBe(before);
  });

  /** A file store's document written as a store before this polish could hold it: one honest record and these log entries. */
  async function heldLogFile(operations: ReadonlyArray<Record<string, unknown>>): Promise<string> {
    const file = await scratchFile();
    const record = { ...note(), id: "mem-1", createdAt: AT, updatedAt: AT };
    writeFileSync(file, `${JSON.stringify({ version: 2, records: [record], blocks: [], links: [], operations }, null, 2)}\n`);
    return file;
  }
  const heldEntry = (id: string, actor: Record<string, unknown>) => ({ id, kind: "record.put", createdAt: AT, memoryId: "mem-1", ...actor });
  const honestEntry = heldEntry("op-honest", { actorAgentId: "a1", actorUserId: "u1" });
  type Warn = { mock: { calls: unknown[][] } };
  const heldActorWarnings = (warn: Warn): unknown[][] => warn.mock.calls.filter((call) => (call[1] as { code?: string } | undefined)?.code === "MEMORY_HELD_OPERATION_ACTOR");
  /** The ids of a store's log, and each entry's actor ids, as `listOperations` returns them. */
  const logOf = async (store: InMemoryMemoryStore | FileMemoryStore) => (await store.listOperations()).map((operation) => ({ id: operation.id, kind: operation.kind, actorAgentId: operation.actorAgentId, actorUserId: operation.actorUserId }));
  /** The warning text for `count` kept entries, each held actor id `""`, `shown` naming the first five. */
  const heldActorWarning = (file: string, count: number, shown: string): string =>
    `${file} holds ${count} memory operation-log entr${count === 1 ? "y" : "ies"} whose actor's agentId or userId is an empty string: ${shown}. ` +
    `The store keeps ${count === 1 ? "it" : "them"} in its log as written; a new write takes an actor's agentId and userId only as non-empty strings, or none.`;
  /**
   * The store's portable bundle: its records, blocks, links and log. A multi-tenant store's own `list` names no tenant, so there
   * the administrator's list is passed to `exportPortableMemoryBundle`, with the log, blocks and links the store-level export takes.
   */
  const portableOf = async (store: FileMemoryStore) =>
    mode === "single-org"
      ? memory.exportPortableMemoryBundleFromStore(store, { exporterId: "actor-governance-ids" })
      : memory.exportPortableMemoryBundle(await store.list(undefined, { allTenants: true }), { exporterId: "actor-governance-ids", operations: await store.listOperations(), blocks: await store.listBlocks(), links: await store.listLinks() });
  /** Import a portable bundle, through JSON, into a fresh in-memory and a fresh file store (ids preserved): what each imported and its log. */
  async function importedEverywhere(portable: unknown) {
    const results = [];
    for (const [where, into] of [
      ["in-memory", new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode })],
      ["file", fileStore(await scratchFile(), { ...NO_LEGS, tenancy: mode })]
    ] as const) {
      const result = await memory.importPortableMemoryBundle(JSON.parse(JSON.stringify(portable)), into, { preserveIds: true });
      results.push({ where, refused: result.refused, imported: result.imported, violations: result.verification.violations, log: await logOf(into) });
    }
    return results;
  }

  it("a file store keeps on reopen a held log entry only when each held actor id is the empty string, and reports it by name, with the count; one whose actor id is a number, a boolean, null, an array or an object is set aside in loadReport().unreadable and kept in the file verbatim, as at 586d556d1 and e8b954dad", async () => {
    const operations = [
      heldEntry("op-number", { actorAgentId: 5 }),
      heldEntry("op-empty", { actorAgentId: "" }),
      heldEntry("op-null", { actorAgentId: null }),
      heldEntry("op-user-empty", { actorAgentId: "a1", actorUserId: "" }),
      heldEntry("op-boolean", { actorAgentId: true }),
      heldEntry("op-both-empty", { actorAgentId: "", actorUserId: "" }),
      heldEntry("op-array", { actorAgentId: ["a1"] }),
      heldEntry("op-empty-user-u1", { actorAgentId: "", actorUserId: "u1" }),
      heldEntry("op-object", { actorAgentId: { name: "a1" } }),
      heldEntry("op-user-only-empty", { actorUserId: "" }),
      heldEntry("op-user-zero", { actorUserId: 0 }),
      heldEntry("op-empty-6", { actorAgentId: "" }),
      heldEntry("op-user-false", { actorAgentId: "a1", actorUserId: false }),
      heldEntry("op-empty-7", { actorUserId: "" }),
      heldEntry("op-number-user-array", { actorAgentId: 5, actorUserId: ["u1"] }),
      heldEntry("op-empty-user-number", { actorAgentId: "", actorUserId: 5 }),
      honestEntry
    ];
    const setAside = [0, 2, 4, 6, 8, 10, 12, 14, 15];
    const kept = operations.filter((_operation, index) => !setAside.includes(index));
    const file = await heldLogFile(operations);
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    try {
      const store = fileStore(file, { ...NO_LEGS, tenancy: mode });
      expect((await store.listOperations()).map((operation) => operation.id), "only the entries whose held actor ids are each the empty string stay in the log").toEqual(kept.map((operation) => operation.id));
      expect(store.loadReport()?.unreadable, "a number, boolean, null, array or object one is set aside, by name").toEqual(
        setAside.map((index) => ({ list: "operations", index, id: operations[index]!.id, reason: "not a valid memory operation" }))
      );
      const reported = heldActorWarnings(warn);
      expect(reported.length, "one warning").toBe(1);
      expect(reported[0]![1]).toEqual({ type: "MemoryHeldOperationActorWarning", code: "MEMORY_HELD_OPERATION_ACTOR" });
      expect(reported[0]![0], "the warning names only the kept entries").toBe(
        heldActorWarning(file, 7, 'op-empty (actorAgentId ""), op-user-empty (actorUserId ""), op-both-empty (actorAgentId "", actorUserId ""), op-empty-user-u1 (actorAgentId ""), op-user-only-empty (actorUserId ""), and 2 more')
      );
      expect(api<{ type: string; code: string }>("MEMORY_HELD_OPERATION_ACTOR_WARNING")).toEqual({ type: "MemoryHeldOperationActorWarning", code: "MEMORY_HELD_OPERATION_ACTOR" });
      // Read again, and by a second handle: nothing new to report. A write keeps every entry in the file: the log as it reads,
      // the new entry, then the set-aside entries verbatim.
      await fileStore(file, { ...NO_LEGS, tenancy: mode }).listOperations();
      await store.put(note(), { actor: ADMIN });
      expect(heldActorWarnings(warn).length).toBe(1);
      const written = JSON.parse(readFileSync(file, "utf8")) as { operations: Array<Record<string, unknown>> };
      expect(written.operations.slice(0, kept.length)).toEqual(kept);
      expect(written.operations[kept.length]).toMatchObject({ kind: "record.put", actorUserId: "platform-admin" });
      expect(written.operations.slice(kept.length + 1), "the set-aside entries, verbatim, after the log").toEqual(setAside.map((index) => operations[index]));
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    ["actor.agentId 5", { actorAgentId: 5 }],
    ["actor.agentId 1.5", { actorAgentId: 1.5 }],
    ["actor.agentId null", { actorAgentId: null }],
    ["actor.agentId true", { actorAgentId: true }],
    ["actor.userId 0", { actorUserId: 0 }],
    ["actor.userId false", { actorUserId: false }],
    ['actor.agentId ["a1"]', { actorAgentId: ["a1"] }],
    ['actor.agentId { id: "a1" }', { actorAgentId: { id: "a1" } }],
    ['actor.userId ["u1"]', { actorUserId: ["u1"] }],
    ['actor.agentId "" with actor.userId 5', { actorAgentId: "", actorUserId: 5 }]
  ] as const)("a file store whose log holds an entry with %s sets it aside in loadReport().unreadable, as at 586d556d1 and e8b954dad; its own export restores with replaceOperations: true, directly, through JSON and into a file store, and its portable export imports into an in-memory and a file store, each without the entry", async (_label, actor) => {
    const file = await heldLogFile([heldEntry("op-held", actor), honestEntry]);
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    try {
      const store = fileStore(file, { ...NO_LEGS, tenancy: mode });
      expect((await store.listOperations()).map((operation) => operation.id), "set aside").toEqual(["op-honest"]);
      expect(store.loadReport()?.unreadable, "named").toEqual([{ list: "operations", index: 0, id: "op-held", reason: "not a valid memory operation" }]);
      expect(heldActorWarnings(warn), "not reported as kept").toEqual([]);
      const bundle = await store.exportSnapshot({ includeOperationChain: true });
      const exported = bundle.operations.map((operation) => operation.id);
      expect(exported[0]).toBe("op-honest");
      expect(exported, "the set-aside entry is not exported").not.toContain("op-held");
      const restoredFile = await scratchFile();
      for (const [where, target, given] of [
        ["in-memory, its own bundle", new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode }), bundle],
        ["in-memory, through JSON", new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode }), JSON.parse(JSON.stringify(bundle))],
        ["file, through JSON", fileStore(restoredFile, { ...NO_LEGS, tenancy: mode }), JSON.parse(JSON.stringify(bundle))]
      ] as const) {
        expect(await caught(() => target.restoreSnapshot(given, { replaceOperations: true, actor: ADMIN })), `${where}: the restore with replaceOperations: true succeeds`).toBeUndefined();
        const log = await logOf(target);
        expect(log.map((operation) => operation.id).slice(0, exported.length), where).toEqual(exported);
        expect(log.map((operation) => operation.kind).slice(exported.length), where).toEqual(["snapshot.restore"]);
        expect((await target.list(undefined, { allTenants: true })).map((record) => record.id), where).toEqual(["mem-1"]);
      }
      const reopened = fileStore(restoredFile, { ...NO_LEGS, tenancy: mode });
      expect((await reopened.listOperations()).map((operation) => operation.id).slice(0, exported.length)).toEqual(exported);
      expect(reopened.loadReport()?.unreadable).toEqual([]);
      // The portable bundle carries the log as listOperations returns it, without the set-aside entry, so it imports.
      const portable = await portableOf(store);
      expect(portable.operations.map((operation) => operation.id), "the portable bundle's log").not.toContain("op-held");
      for (const imported of await importedEverywhere(portable)) {
        expect([imported.refused, imported.imported, imported.violations], `${imported.where}: the portable import imports`).toEqual([false, 1, []]);
        expect(imported.log.map((operation) => operation.id), `${imported.where}: without the set-aside entry`).not.toContain("op-held");
        expect(imported.log.map((operation) => operation.id), `${imported.where}: with the honest one`).toContain("op-honest");
      }
    } finally {
      warn.mockRestore();
    }
  });

  it('a file store whose log holds an entry with actor.agentId "" keeps it and reports it; its own export restores with replaceOperations: true holding the entry as written (directly, through JSON and into a file store, which keeps and reports it too), and without replaceOperations restores the records and keeps the target\'s log; its portable export imports into an in-memory and a file store, with the entry', async () => {
    const file = await heldLogFile([heldEntry("op-held", { actorAgentId: "" }), honestEntry]);
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => undefined);
    try {
      const store = fileStore(file, { ...NO_LEGS, tenancy: mode });
      expect((await logOf(store)).slice(0, 2)).toEqual([
        { id: "op-held", kind: "record.put", actorAgentId: "", actorUserId: undefined },
        { id: "op-honest", kind: "record.put", actorAgentId: "a1", actorUserId: "u1" }
      ]);
      expect(store.loadReport()?.unreadable).toEqual([]);
      expect(heldActorWarnings(warn).map((call) => call[0])).toEqual([heldActorWarning(file, 1, 'op-held (actorAgentId "")')]);
      const bundle = await store.exportSnapshot({ includeOperationChain: true });
      const exported = bundle.operations.map((operation) => operation.id);
      expect(exported.slice(0, 2)).toEqual(["op-held", "op-honest"]);
      const restoredFile = await scratchFile();
      for (const [where, target, given] of [
        ["in-memory, its own bundle", new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode }), bundle],
        ["in-memory, through JSON", new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode }), JSON.parse(JSON.stringify(bundle))],
        ["file, through JSON", fileStore(restoredFile, { ...NO_LEGS, tenancy: mode }), JSON.parse(JSON.stringify(bundle))]
      ] as const) {
        await target.restoreSnapshot(given, { replaceOperations: true, actor: ADMIN });
        const log = await logOf(target);
        expect(log.map((operation) => operation.id).slice(0, exported.length), where).toEqual(exported);
        expect(log[0], where).toEqual({ id: "op-held", kind: "record.put", actorAgentId: "", actorUserId: undefined });
        expect(log.map((operation) => operation.kind).slice(exported.length), where).toEqual(["snapshot.restore"]);
      }
      const reopened = fileStore(restoredFile, { ...NO_LEGS, tenancy: mode });
      expect((await logOf(reopened))[0]).toEqual({ id: "op-held", kind: "record.put", actorAgentId: "", actorUserId: undefined });
      expect(reopened.loadReport()?.unreadable).toEqual([]);
      expect(heldActorWarnings(warn).map((call) => call[0])).toEqual([heldActorWarning(file, 1, 'op-held (actorAgentId "")'), heldActorWarning(restoredFile, 1, 'op-held (actorAgentId "")')]);
      // Without replaceOperations the records restore, and the target keeps its own log (here empty) and logs the restore.
      const plain = new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode });
      await plain.restoreSnapshot(JSON.parse(JSON.stringify(bundle)), { actor: ADMIN });
      expect((await plain.list(undefined, { allTenants: true })).map((record) => record.id)).toEqual(["mem-1"]);
      expect((await logOf(plain)).map((operation) => operation.kind)).toEqual(["snapshot.restore"]);
      // The portable bundle carries the log as listOperations returns it; its import checks each entry (isMemoryOperation), which
      // takes "" as a string, so it imports with the entry as written.
      const portable = await portableOf(store);
      expect(portable.operations.map((operation) => operation.id).slice(0, 2)).toEqual(["op-held", "op-honest"]);
      for (const imported of await importedEverywhere(portable)) {
        expect([imported.refused, imported.imported, imported.violations], `${imported.where}: the portable import imports`).toEqual([false, 1, []]);
        expect(imported.log[0], `${imported.where}: with the entry as written`).toEqual({ id: "op-held", kind: "record.put", actorAgentId: "", actorUserId: undefined });
      }
    } finally {
      warn.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
// (5) Governance record builders.
// ---------------------------------------------------------------------------------------------------------------------------

const SRC = path.dirname(fileURLToPath(import.meta.url));
/** Every exported function of the memory package's sources that writes a property named actorId or reviewerId (the builders and their serializers). */
function governanceWriters(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.endsWith(".d.ts")) {
        const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
        for (const statement of source.statements) {
          if (!ts.isFunctionDeclaration(statement) || statement.name === undefined || statement.body === undefined) continue;
          if (!(ts.getModifiers(statement) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) continue;
          let writes = false;
          const visit = (node: ts.Node): void => {
            if ((ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && /^(actorId|reviewerId)$/.test(node.name.getText(source))) writes = true;
            ts.forEachChild(node, visit);
          };
          visit(statement.body);
          if (writes) found.push(statement.name.text);
        }
      }
    }
  };
  walk(SRC);
  return found.sort();
}

/** A store with one record, its export, and honest governance records built from it. */
async function governanceWorld() {
  const store = new InMemoryMemoryStore(NO_LEGS);
  await store.put(note(), { actor: ADMIN });
  const bundle = await store.exportSnapshot();
  const plan = memory.createMemoryConsolidationPlanFromBundle(bundle, { reviewerId: "r1", now: AT });
  const receipt = memory.createMemoryConsolidationReceipt(plan, { actorId: "a1", reviewerId: "r1", now: AT });
  const rehearsal = memory.rehearseMemoryConsolidationApply(receipt, { actorId: "a1", reviewerId: "r1", now: AT });
  const receiptStore = new InMemoryMemoryConsolidationReceiptStore();
  const port: ConsolidationApplyPort & { calls: number } = {
    calls: 0,
    async takePriorBundle() { port.calls += 1; return bundle; },
    async restoreFromBundle() { port.calls += 1; },
    async putRecord(record: unknown) { port.calls += 1; return record as MemoryRecord; },
    async deleteRecord() { port.calls += 1; return true; }
  } as never;
  return { store, bundle, plan, receipt, rehearsal, receiptStore, port };
}
type World = Awaited<ReturnType<typeof governanceWorld>>;
/** Each builder: the ids it records, by what its refusal names, and one call that hands it `value` there. */
const GOVERNANCE_PROBES: Readonly<Record<string, ReadonlyArray<readonly [what: string, call: (w: World, value: unknown) => unknown]>>> = {
  captureConsolidationBatchPlan: [["reviewerId", (w, v) => api<typeof memory.captureConsolidationBatchPlan>("captureConsolidationBatchPlan")({ ...w.plan, reviewerId: v } as unknown as memory.MemoryConsolidationPlan)]],
  createMemorySnapshotMigrationReview: [["reviewerId", (w, v) => memory.createMemorySnapshotMigrationReview(memory.diffMemorySnapshotBundles(w.bundle, w.bundle), { reviewerId: v as string })]],
  createMemoryConsolidationPlanFromBundle: [["reviewerId", (w, v) => memory.createMemoryConsolidationPlanFromBundle(w.bundle, { reviewerId: v as string })]],
  createMemoryConsolidationPlanForRecordWrite: [["reviewerId", (w, v) => memory.createMemoryConsolidationPlanForRecordWrite(w.bundle, note(), { reviewerId: v as string })]],
  createMemoryConsolidationReceipt: [
    ["actorId", (w, v) => memory.createMemoryConsolidationReceipt(w.plan, { actorId: v as string })],
    ["reviewerId", (w, v) => memory.createMemoryConsolidationReceipt(w.plan, { reviewerId: v as string })],
    ["plan.reviewerId", (w, v) => memory.createMemoryConsolidationReceipt({ ...w.plan, reviewerId: v as string })]
  ],
  rehearseMemoryConsolidationApply: [
    ["actorId", (w, v) => memory.rehearseMemoryConsolidationApply(w.receipt, { actorId: v as string })],
    ["reviewerId", (w, v) => memory.rehearseMemoryConsolidationApply(w.receipt, { reviewerId: v as string })],
    ["receipt.reviewerId", (w, v) => memory.rehearseMemoryConsolidationApply({ ...w.receipt, reviewerId: v as string })]
  ],
  applyMemoryConsolidationReceipt: [
    ["actorId", (w, v) => memory.applyMemoryConsolidationReceipt({ memory: w.store, receipt: w.receipt, sourceBundle: w.bundle, actorId: v as string })],
    ["reviewerId", (w, v) => memory.applyMemoryConsolidationReceipt({ memory: w.store, receipt: w.receipt, sourceBundle: w.bundle, reviewerId: v as string })],
    ["rehearsal.actorId", (w, v) => memory.applyMemoryConsolidationReceipt({ memory: w.store, receipt: w.receipt, sourceBundle: w.bundle, rehearsal: { ...w.rehearsal, actorId: v as string } })],
    ["rehearsal.reviewerId", (w, v) => memory.applyMemoryConsolidationReceipt({ memory: w.store, receipt: w.receipt, sourceBundle: w.bundle, rehearsal: { ...w.rehearsal, reviewerId: v as string } })],
    ["receipt.actorId", (w, v) => memory.applyMemoryConsolidationReceipt({ memory: w.store, receipt: { ...w.receipt, actorId: v as string }, sourceBundle: w.bundle })],
    ["receipt.reviewerId", (w, v) => memory.applyMemoryConsolidationReceipt({ memory: w.store, receipt: { ...w.receipt, reviewerId: v as string }, sourceBundle: w.bundle })]
  ],
  rehearseMemoryConsolidationUndo: [
    ["actorId", (w, v) => memory.rehearseMemoryConsolidationUndo(w.receipt, { actorId: v as string })],
    ["reviewerId", (w, v) => memory.rehearseMemoryConsolidationUndo(w.receipt, { reviewerId: v as string })]
  ],
  applyMemoryConsolidationRollback: [
    ["actorId", (w, v) => memory.applyMemoryConsolidationRollback({ memory: w.store, receipt: w.receipt, rollbackBundle: w.bundle, actorId: v as string })],
    ["reviewerId", (w, v) => memory.applyMemoryConsolidationRollback({ memory: w.store, receipt: w.receipt, rollbackBundle: w.bundle, reviewerId: v as string })]
  ],
  createMemoryRestCyclePressureFromBundle: [["reviewerId", (w, v) => memory.createMemoryRestCyclePressureFromBundle(w.bundle, { reviewerId: v as string })]],
  runMemoryConsolidationCycle: [
    ["actorId", (w, v) => memory.runMemoryConsolidationCycle({ scheduleId: "nightly", memory: w.store, receiptStore: w.receiptStore, force: true, actorId: v as string })],
    ["reviewerId", (w, v) => memory.runMemoryConsolidationCycle({ scheduleId: "nightly", memory: w.store, receiptStore: w.receiptStore, force: true, reviewerId: v as string })],
    ["plan.reviewerId", (w, v) => memory.runMemoryConsolidationCycle({ scheduleId: "nightly", memory: w.store, receiptStore: w.receiptStore, force: true, plan: { reviewerId: v as string } } as never)],
    ["receipt.actorId", (w, v) => memory.runMemoryConsolidationCycle({ scheduleId: "nightly", memory: w.store, receiptStore: w.receiptStore, force: true, receipt: { actorId: v as string } } as never)],
    ["receipt.reviewerId", (w, v) => memory.runMemoryConsolidationCycle({ scheduleId: "nightly", memory: w.store, receiptStore: w.receiptStore, force: true, receipt: { reviewerId: v as string } } as never)]
  ],
  createMemoryConflictPolicyReview: [["reviewerId", (_w, v) => memory.createMemoryConflictPolicyReview(memory.createMemoryConflictReview({ records: [], blocks: [], links: [] }), { reviewerId: v as string })]],
  applyConsolidation: [["actorId", (w, v) => applyConsolidation({ plan: w.plan, store: w.port, apply: true, now: AT, actorId: v as string })]]
};
/** The serializers of a governance record a builder made (honest ids): each a pure function of the record it is given. */
const GOVERNANCE_SERIALIZERS: Readonly<Record<string, (w: World) => Promise<readonly [(record: never) => unknown, unknown]>>> = {
  memorySnapshotMigrationReviewToJson: async (w) => [memory.memorySnapshotMigrationReviewToJson as never, memory.createMemorySnapshotMigrationReview(memory.diffMemorySnapshotBundles(w.bundle, w.bundle), { reviewerId: "r1" })],
  memoryConsolidationPlanToJson: async (w) => [memory.memoryConsolidationPlanToJson as never, w.plan],
  memoryConsolidationReceiptToJson: async (w) => [memory.memoryConsolidationReceiptToJson as never, w.receipt],
  memoryConsolidationApplyRehearsalToJson: async (w) => [memory.memoryConsolidationApplyRehearsalToJson as never, w.rehearsal],
  memoryConsolidationApplyResultToJson: async (w) => [memory.memoryConsolidationApplyResultToJson as never, await memory.applyMemoryConsolidationReceipt({ memory: w.store, receipt: w.receipt, sourceBundle: w.bundle, rehearsal: w.rehearsal, actorId: "a1", reviewerId: "r1", now: AT })],
  memoryConsolidationUndoRehearsalToJson: async (w) => [memory.memoryConsolidationUndoRehearsalToJson as never, memory.rehearseMemoryConsolidationUndo(w.receipt, { actorId: "a1", reviewerId: "r1", now: AT })],
  memoryConsolidationRollbackApplyResultToJson: async (w) => [memory.memoryConsolidationRollbackApplyResultToJson as never, await memory.applyMemoryConsolidationRollback({ memory: w.store, receipt: w.receipt, rollbackBundle: w.bundle, mode: "dry_run", actorId: "a1", reviewerId: "r1", now: AT })],
  memoryConflictPolicyReviewToJson: async () => [memory.memoryConflictPolicyReviewToJson as never, memory.createMemoryConflictPolicyReview(memory.createMemoryConflictReview({ records: [], blocks: [], links: [] }), { reviewerId: "r1" })]
};

describe("(5) every governance record builder takes its actorId and reviewerId as a non-empty string, or absent", () => {
  it("the census: every exported function that writes an actorId or a reviewerId is a builder probed here or a serializer of what one built", () => {
    expect(governanceWriters()).toEqual([...Object.keys(GOVERNANCE_PROBES), ...Object.keys(GOVERNANCE_SERIALIZERS)].sort());
  });

  it.each(Object.keys(GOVERNANCE_PROBES))("%s refuses each value with the reason, before it reads or writes anything; no receipt is saved", async (name) => {
    for (const [what, call] of GOVERNANCE_PROBES[name]!) {
      for (const [label, value, given] of BAD_IDS) {
        const w = await governanceWorld();
        const before = await held(w.store);
        const error = await caught(() => call(w, value));
        expect(error, `${what} ${label}`).toBeInstanceOf(TypeError);
        expect((error as Error).message, `${what} ${label}`).toBe(refusal(`A memory ${name} compares its ${what}`, given));
        expect(await held(w.store), `${what} ${label}: the store was not read into a log entry or written`).toBe(before);
        expect(await w.receiptStore.list(), `${what} ${label}: no receipt saved`).toEqual([]);
        expect(w.port.calls, `${what} ${label}: the apply port was not called`).toBe(0);
      }
    }
  });

  it.each(Object.keys(GOVERNANCE_SERIALIZERS))("%s serializes a record a builder checked: a pure function of what it is given", async (name) => {
    const w = await governanceWorld();
    const [serialize, record] = await GOVERNANCE_SERIALIZERS[name]!(w);
    const seen = JSON.stringify(record);
    const json = serialize(record as never) as Record<string, unknown>;
    expect(JSON.stringify(record), "the record is unchanged").toBe(seen);
    expect(JSON.stringify(serialize(record as never)), "the same JSON each time").toBe(JSON.stringify(json));
    expect(json["reviewerId"], `${name} writes the reviewerId its builder checked`).toBe("r1");
  });

  it("honest ids are recorded as before, and an absent one is recorded as absent", async () => {
    const w = await governanceWorld();
    expect([w.plan.reviewerId, w.receipt.actorId, w.receipt.reviewerId, w.rehearsal.actorId, w.rehearsal.reviewerId]).toEqual(["r1", "a1", "r1", "a1", "r1"]);
    const cycle = await memory.runMemoryConsolidationCycle({ scheduleId: "nightly", memory: w.store, receiptStore: w.receiptStore, force: true, actorId: "a1", reviewerId: "r1", now: AT });
    expect((await w.receiptStore.list()).map((receipt) => [receipt.actorId, receipt.reviewerId])).toEqual([["a1", "r1"]]);
    expect(cycle.receipt?.id).toBe((await w.receiptStore.list())[0]!.id);
    const bare = memory.createMemoryConsolidationReceipt(memory.createMemoryConsolidationPlanFromBundle(w.bundle, { now: AT }), { now: AT });
    expect([bare.actorId, bare.reviewerId]).toEqual([undefined, undefined]);
    expect((await applyConsolidation({ plan: w.plan, store: w.port, apply: false, now: AT, actorId: "a1" })).applied, "an honest actorId: the dry run runs").toBe(false);
  });
});

// MEM20b: captureConsolidationBatchPlan is a new reviewerId writer, not a serializer exemption.
// applyFileMemoryConsolidationBatch logs operation actors through the existing boundary; the
// mismatch helper and capability predicate write neither governance field. Keep the full census.
type BatchPlan = memory.MemoryConsolidationPlan;
const BATCH_BAD_IDS: typeof BAD_IDS = [
  ...BAD_IDS,
  ["[]", [], "an object"],
  ['new String("r1")', new String("r1"), "an object"],
  ['{ toJSON: () => "r1" }', { toJSON: () => "r1" }, "an object"],
  ['() => "r1"', () => "r1", "a function"]
];
const REVIEWER_PLACEMENTS = ["own", "non-enumerable", "prototype"] as const;
type ReviewerPlacement = (typeof REVIEWER_PLACEMENTS)[number];
const ID_CASES = ["present", "omitted", "undefined"] as const;
const BATCH_ROUTES = ["direct", "runner"] as const;
const BATCH_STORE_OPTIONS = { ...NO_LEGS, graph: false, selector: null, vectorSource: null } as const;
const BATCH_RECORD: MemoryRecord = {
  ...note(), id: "mem-governance-batch", kind: "working", createdAt: AT, updatedAt: AT
};

/** Same ready, nonempty archive setup as the library batch pins; no age heuristic or provider. */
function batchGovernancePlan(): BatchPlan {
  return {
    id: "plan-governance-batch", fingerprint: "fp-governance-batch", generatedAt: AT,
    sourceBundleId: "bundle-governance-batch", sourceSnapshotId: "snapshot-governance-batch",
    status: "ready", summary: {}, gates: [],
    rollback: { bundleId: "bundle-governance-batch", snapshotId: "snapshot-governance-batch" },
    actions: [{
      id: "archive-governance-batch", kind: "archive_working_memory", phase: "mutate", priority: "high",
      label: "Archive governed memory", detail: "Exercise the real batch identity boundary.",
      dependsOnActionIds: [], recordIds: [BATCH_RECORD.id], blockIds: [], linkIds: [],
      evidenceRefs: ["review:governance-batch"], suggestedArtifactKinds: [],
      proposedMutation: { kind: "archive_record", recordId: BATCH_RECORD.id, fromKind: "working",
        targetKind: "episodic", preserveProvenance: false }
    }]
  };
}

/** A second read is deliberately invalid: validating one value must not copy a later answer. */
function declaredReviewer(plan: BatchPlan, value: unknown, placement: ReviewerPlacement) {
  const input = { ...plan };
  const holder = placement === "prototype" ? Object.create(null) as object : input;
  let reads = 0;
  Object.defineProperty(holder, "reviewerId", {
    enumerable: placement === "own",
    get() { reads += 1; return reads === 1 ? value : ""; }
  });
  if (placement === "prototype") Object.setPrototypeOf(input, holder);
  return { plan: input as unknown as BatchPlan, reads: () => reads };
}

const captureBatchPlan = (plan: BatchPlan): BatchPlan =>
  api<typeof memory.captureConsolidationBatchPlan>("captureConsolidationBatchPlan")(plan);
const applyFileBatch = (...args: Parameters<typeof memory.applyFileMemoryConsolidationBatch>) =>
  api<typeof memory.applyFileMemoryConsolidationBatch>("applyFileMemoryConsolidationBatch")(...args);

/** Call-through observations only: never a simulated batch success or an early throw. */
function governanceBatchPort(store: FileMemoryStore) {
  return {
    takePriorBundle: vi.fn((label: string) => store.exportSnapshot({ label })),
    restoreFromBundle: vi.fn(async (bundle: memory.MemorySnapshotBundle) => {
      await store.restoreSnapshot(bundle, { replaceOperations: true, actor: ADMIN });
    }),
    putRecord: vi.fn((record: Parameters<ConsolidationApplyPort["putRecord"]>[0]) => store.applyConsolidationWrite(record, { actor: ADMIN })),
    deleteRecord: vi.fn((id: string) => store.delete(id, { identity: ADA, actor: ADMIN })),
    listRecords: vi.fn(() => store.list(undefined, { allTenants: true })),
    applyBatch: vi.fn((given: BatchPlan, batchSteps: readonly memory.MemoryConsolidationBatchStep[], options: memory.MemoryConsolidationBatchOptions) =>
      applyFileBatch(store, given, batchSteps, options))
  } satisfies ConsolidationApplyPort;
}

/** Each real store is removed even if setup, an assertion, or the expected refusal fails. */
async function withGovernanceBatch(mode: Mode, run: (fixture: BatchWorld) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-governance-batch-"));
  try {
    const file = path.join(dir, "memory.json");
    writeFileSync(file, `${JSON.stringify({ version: 2, records: [BATCH_RECORD], blocks: [], links: [], operations: [] })}\n`);
    const store = fileStore(file, { ...BATCH_STORE_OPTIONS, tenancy: mode });
    const plan = batchGovernancePlan();
    expect(await store.list(undefined, { allTenants: true }), "valid persisted fixture, not a stale-plan refusal").toEqual([BATCH_RECORD]);
    expect(store.loadReport()?.unreadable ?? []).toEqual([]);
    expect(api<typeof memory.consolidationPlanMismatches>("consolidationPlanMismatches")(
      plan, (id) => id === BATCH_RECORD.id ? BATCH_RECORD : undefined
    )).toEqual([]);
    const steps: readonly memory.MemoryConsolidationBatchStep[] = [{
      actionId: plan.actions[0]!.id, kind: "archive_record", recordId: BATCH_RECORD.id,
      transform: (current) => ({ ...current, kind: "episodic" })
    }];
    const port = governanceBatchPort(store);
    expect(typeof consolidationApply.isConsolidationBatchApplyPort).toBe("function");
    expect(consolidationApply.isConsolidationBatchApplyPort(port)).toBe(true);
    const idFactory = vi.fn((prefix: string) => `${prefix}_governance_batch`);
    await run({ dir, file, store, plan, steps, port, idFactory });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
type BatchWorld = {
  dir: string;
  file: string;
  store: FileMemoryStore;
  plan: BatchPlan;
  steps: readonly memory.MemoryConsolidationBatchStep[];
  port: ReturnType<typeof governanceBatchPort>;
  idFactory: ReturnType<typeof vi.fn<(prefix: string) => string>>;
};

/** Refusal must precede the observer, lock/read/write path and audit staging, not merely publication. */
async function expectBatchIdentityRefusal(f: BatchWorld, call: () => unknown, what: string, given: string): Promise<void> {
  const before = await held(f.store);
  const bytes = readFileSync(f.file, "utf8");
  const entries = readdirSync(f.dir).sort();
  const internal = f.store as unknown as {
    load: () => Promise<void>;
    flush: (...args: unknown[]) => Promise<void>;
    recordOperation: (...args: unknown[]) => unknown;
  };
  const load = vi.spyOn(internal, "load");
  const flush = vi.spyOn(internal, "flush");
  const operation = vi.spyOn(internal, "recordOperation");
  try {
    let returned: unknown;
    const error = await caught(async () => { returned = await call(); });
    expect(error, what).toBeInstanceOf(TypeError);
    expect((error as Error).message, what).toBe(refusal(what, given));
    expect(returned, "no result/receipt returned").toBeUndefined();
    expect(load, "no store read").not.toHaveBeenCalled();
    expect(flush, "no lock, authoritative read or file write").not.toHaveBeenCalled();
    expect(operation, "no audit staging").not.toHaveBeenCalled();
    for (const method of Object.values(f.port)) expect(method, "no observer, batch or legacy port call").not.toHaveBeenCalled();
    expect(readFileSync(f.file, "utf8"), "byte-identical file").toBe(bytes);
    expect(readdirSync(f.dir).sort(), "no lock/temp artifact").toEqual(entries);
  } finally {
    operation.mockRestore();
    flush.mockRestore();
    load.mockRestore();
  }
  expect(await held(f.store), "records, blocks, links and complete operation log unchanged").toBe(before);
}

describe("MEM20b capture is a governance builder, including declared reviewer ids", () => {
  it.each(ID_CASES)("capture retains %s reviewerId without normalizing or rereading it", (ids) => {
    for (const placement of REVIEWER_PLACEMENTS) {
      const original = batchGovernancePlan();
      const declared = declaredReviewer(original, ids === "present" ? "reviewer-batch" : undefined, placement);
      const input = ids === "omitted" ? original : declared.plan;
      const captured = captureBatchPlan(input);
      // Vitest's .not.toBe still probes deep equality and can read input accessors.
      const readsAfterCapture = declared.reads();
      expect(captured).not.toBe(input);
      expect(Object.isFrozen(captured)).toBe(true);
      expect(captured.actions).not.toBe(original.actions);
      expect(captured).toEqual({ ...original, ...(ids === "present" ? { reviewerId: "reviewer-batch" } : {}) });
      expect(Object.hasOwn(captured, "reviewerId")).toBe(ids === "present");
      expect(readsAfterCapture, `${placement}: one captured answer, not a second validation read`).toBe(ids === "omitted" ? 0 : 1);
    }
  });

  it.each(REVIEWER_PLACEMENTS)("capture refuses every invalid %s reviewerId with the boundary's reason", async (placement) => {
    for (const [label, value, given] of BATCH_BAD_IDS) {
      const declared = declaredReviewer(batchGovernancePlan(), value, placement);
      const error = await caught(() => captureBatchPlan(declared.plan));
      expect(error, label).toBeInstanceOf(TypeError);
      expect((error as Error).message, label).toBe(refusal("A memory captureConsolidationBatchPlan compares its reviewerId", given));
      expect(declared.reads(), `${label}: the rejected declaration is read once`).toBe(1);
    }
  });
});

describe.each(MODES)("%s: MEM20b real batch governance identities", (mode: Mode) => {
  it.each(BATCH_ROUTES)("%s commits a real archive with honest or absent ids and preserves their recorded meaning", async (route) => {
    for (const ids of ID_CASES) {
      await withGovernanceBatch(mode, async (f) => {
        const plan = (ids === "omitted" ? f.plan : { ...f.plan, reviewerId: ids === "present" ? "reviewer-batch" : undefined }) as unknown as BatchPlan;
        const captured = captureBatchPlan(plan);
        expect(captured.reviewerId).toBe(ids === "present" ? "reviewer-batch" : undefined);
        expect(Object.hasOwn(captured, "reviewerId")).toBe(ids === "present");
        let prior: memory.MemorySnapshotBundle;
        if (route === "direct") {
          const options = {
            snapshotLabel: "governance-batch-prior",
            ...(ids === "omitted" ? {} : { actor: { agentId: ids === "present" ? "agent-batch" : undefined, userId: ids === "present" ? "user-batch" : undefined } })
          } as unknown as memory.MemoryConsolidationBatchOptions;
          const result = await applyFileBatch(f.store, plan, f.steps, options);
          expect(result.appliedActionIds).toEqual([f.plan.actions[0]!.id]);
          expect(result.archivedRecordIds).toEqual([BATCH_RECORD.id]);
          expect([result.promotedRecordIds, result.prunedRecordIds, result.replayedRecordIds, result.addedRecordIds]).toEqual([[], [], [], []]);
          prior = result.priorBundle;
          for (const method of Object.values(f.port)) expect(method).not.toHaveBeenCalled();
        } else {
          const receipt = await applyConsolidation({
            plan, store: f.port, apply: true, now: AT, idFactory: f.idFactory,
            ...(ids === "omitted" ? {} : { actorId: ids === "present" ? "actor-batch" : undefined })
          } as unknown as Parameters<typeof applyConsolidation>[0]);
          expect([receipt.outcome, receipt.applied, receipt.isDryRun]).toEqual(["applied", true, false]);
          expect(receipt.checks.map((check) => [check.name, check.status])).toEqual([
            ["plan_status_ready", "passed"], ["rollback_ref_present", "passed"],
            ["store_injected", "passed"], ["mutable_actions_present", "passed"]
          ]);
          expect(receipt.appliedActions.map((action) => action.id)).toEqual([f.plan.actions[0]!.id]);
          expect(receipt.archivedRecordIds).toEqual([BATCH_RECORD.id]);
          expect(receipt.skippedActionIds).toEqual([]);
          expect(receipt.summary["actorId"]).toBe(ids === "present" ? "actor-batch" : undefined);
          expect(Object.hasOwn(receipt.summary, "actorId")).toBe(ids === "present");
          expect(receipt.rollbackBundle).toBeDefined();
          prior = receipt.rollbackBundle!.priorBundle;
          expect(f.port.listRecords).toHaveBeenCalledTimes(1);
          expect(f.port.applyBatch).toHaveBeenCalledTimes(1);
          expect(f.idFactory).toHaveBeenCalledTimes(1);
          expect(f.idFactory).toHaveBeenCalledWith("cnapply");
          for (const legacy of [f.port.takePriorBundle, f.port.restoreFromBundle, f.port.putRecord, f.port.deleteRecord]) expect(legacy).not.toHaveBeenCalled();
        }
        expect(prior.records, "authoritative prior record from the real batch lock").toEqual([BATCH_RECORD]);
        for (const view of [f.store, fileStore(f.file, { ...BATCH_STORE_OPTIONS, tenancy: mode })]) {
          const records = await view.list(undefined, { allTenants: true });
          expect(records).toHaveLength(1);
          expect(records[0]).toMatchObject({ ...BATCH_RECORD, kind: "episodic", updatedAt: expect.any(String) });
          expect(view.loadReport()?.unreadable ?? []).toEqual([]);
          const operations = await view.listOperations();
          expect(operations.map((operation) => operation.kind)).toEqual(["snapshot.create", "record.consolidate"]);
          const archive = operations[1]!;
          expect(archive.memoryId).toBe(BATCH_RECORD.id);
          const logged = JSON.parse(JSON.stringify(archive)) as Record<string, unknown>;
          const actorPresent = route === "direct" && ids === "present";
          expect(logged["actorAgentId"]).toBe(actorPresent ? "agent-batch" : undefined);
          expect(logged["actorUserId"]).toBe(actorPresent ? "user-batch" : undefined);
          expect(Object.hasOwn(logged, "actorAgentId")).toBe(actorPresent);
          expect(Object.hasOwn(logged, "actorUserId")).toBe(actorPresent);
        }
      });
    }
  });

  it.each(BATCH_ROUTES)("%s refuses every invalid declared plan reviewerId before observing or writing the real store", async (route) => {
    await withGovernanceBatch(mode, async (f) => {
      for (const placement of REVIEWER_PLACEMENTS) {
        for (const [label, value, given] of BATCH_BAD_IDS) {
          const declared = declaredReviewer(f.plan, value, placement);
          await expectBatchIdentityRefusal(f, () => route === "direct"
            ? applyFileBatch(f.store, declared.plan, f.steps, { actor: ADMIN })
            : applyConsolidation({ plan: declared.plan, store: f.port, apply: true, now: AT, idFactory: f.idFactory, actorId: "actor-batch" }),
          "A memory captureConsolidationBatchPlan compares its reviewerId", given);
          expect(declared.reads(), `${route} ${placement} ${label}: one captured reviewer`).toBe(1);
        }
      }
    });
  });

  it("direct batch refuses each invalid operation actor.agentId and actor.userId before the store is touched", async () => {
    await withGovernanceBatch(mode, async (f) => {
      for (const field of ["agentId", "userId"] as const) {
        for (const [_label, value, given] of BATCH_BAD_IDS) {
          // The invalid runtime value stays intact; a cast is not a normalization or a test bypass.
          const options = { actor: { agentId: "agent-batch", userId: "user-batch", [field]: value } } as unknown as memory.MemoryConsolidationBatchOptions;
          await expectBatchIdentityRefusal(f, () => applyFileBatch(f.store, f.plan, f.steps, options),
            `A memory applyFileMemoryConsolidationBatch compares its actor.${field}`, given);
        }
      }
    });
  });

  it("runner refuses each invalid actorId before generating a receipt id or calling its real batch port", async () => {
    await withGovernanceBatch(mode, async (f) => {
      for (const [_label, value, given] of BATCH_BAD_IDS) {
        const input = { plan: f.plan, store: f.port, apply: true, now: AT, idFactory: f.idFactory, actorId: value } as unknown as Parameters<typeof applyConsolidation>[0];
        await expectBatchIdentityRefusal(f, () => applyConsolidation(input), "A memory applyConsolidation compares its actorId", given);
        expect(f.idFactory, "invalid actorId cannot even allocate a receipt id").not.toHaveBeenCalled();
      }
    });
  });
});

// MEM20b r3: the reviewer-only capture must not validate an ambient, unrelated actorId.
// These scopes restore exact descriptors before any assertion, including on the unfixed tree.
const AMBIENT_GOVERNANCE_IDS = [["number", 5], ["empty string", ""]] as const;

describe("MEM20b scoped Object.prototype identity controls", () => {
  it.each(AMBIENT_GOVERNANCE_IDS)("capture isolates ambient actorId (%s) from declared reviewer ids", (_label, ambient) => {
    const capture = api<typeof memory.captureConsolidationBatchPlan>("captureConsolidationBatchPlan");
    for (const ids of ID_CASES) {
      for (const placement of REVIEWER_PLACEMENTS) {
        for (const reviewerId of ids === "present" ? ["reviewer-batch", " \t\n"] : [undefined]) {
          const original = batchGovernancePlan();
          const declared = declaredReviewer(original, reviewerId, placement);
          const input = ids === "omitted" ? original : declared.plan;
          const actorDescriptor = Object.getOwnPropertyDescriptor(Object.prototype, "actorId");
          const reviewerDescriptor = Object.getOwnPropertyDescriptor(Object.prototype, "reviewerId");
          let captured: BatchPlan | undefined;
          let recaptured: BatchPlan | undefined;
          let error: unknown;
          try {
            Object.defineProperty(Object.prototype, "actorId", { value: ambient, enumerable: false, writable: true, configurable: true });
            Object.defineProperty(Object.prototype, "reviewerId", { value: ambient, enumerable: false, writable: true, configurable: true });
            captured = capture(input);
            recaptured = capture(captured);
          } catch (caughtError) {
            error = caughtError;
          } finally {
            if (actorDescriptor !== undefined) Object.defineProperty(Object.prototype, "actorId", actorDescriptor);
            else delete (Object.prototype as Record<string, unknown>)["actorId"];
            if (reviewerDescriptor !== undefined) Object.defineProperty(Object.prototype, "reviewerId", reviewerDescriptor);
            else delete (Object.prototype as Record<string, unknown>)["reviewerId"];
          }
          const readsAfterCapture = declared.reads();
          expect(Object.getOwnPropertyDescriptor(Object.prototype, "actorId")).toEqual(actorDescriptor);
          expect(Object.getOwnPropertyDescriptor(Object.prototype, "reviewerId")).toEqual(reviewerDescriptor);
          expect(error, `${ids} ${placement}: unrelated ambient actorId must not refuse capture`).toBeUndefined();
          expect(captured).toEqual({ ...original, ...(ids === "present" ? { reviewerId } : {}) });
          expect(recaptured).toEqual(captured);
          expect(Object.hasOwn(captured!, "reviewerId")).toBe(ids === "present");
          expect(captured!.reviewerId).toBe(reviewerId);
          expect(Object.getPrototypeOf(captured!)).toBeNull();
          expect([captured, captured!.actions, captured!.actions[0], captured!.actions[0]!.proposedMutation, captured!.gates, recaptured].every(Object.isFrozen)).toBe(true);
          expect(readsAfterCapture, "the caller's declaration is read once, including a custom prototype getter").toBe(ids === "omitted" ? 0 : 1);
        }
      }
    }
  });

  it.each(AMBIENT_GOVERNANCE_IDS)("capture ignores an Object.prototype-only reviewerId (%s)", (_label, ambient) => {
    const capture = api<typeof memory.captureConsolidationBatchPlan>("captureConsolidationBatchPlan");
    for (const ids of ID_CASES) {
      const original = batchGovernancePlan();
      const reviewerId = ids === "present" ? " \t\n" : undefined;
      const input = (ids === "omitted" ? original : { ...original, reviewerId }) as unknown as BatchPlan;
      const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "reviewerId");
      let captured: BatchPlan | undefined;
      let error: unknown;
      try {
        Object.defineProperty(Object.prototype, "reviewerId", { value: ambient, enumerable: false, writable: true, configurable: true });
        captured = capture(input);
      } catch (caughtError) {
        error = caughtError;
      } finally {
        if (descriptor !== undefined) Object.defineProperty(Object.prototype, "reviewerId", descriptor);
        else delete (Object.prototype as Record<string, unknown>)["reviewerId"];
      }
      expect(Object.getOwnPropertyDescriptor(Object.prototype, "reviewerId")).toEqual(descriptor);
      expect(error).toBeUndefined();
      expect(Object.isFrozen(captured)).toBe(true);
      expect(captured!.reviewerId).toBe(reviewerId);
      expect(Object.hasOwn(captured!, "reviewerId")).toBe(ids === "present");
    }
  });

  it.each(AMBIENT_GOVERNANCE_IDS)("runner retains its preexisting unshadowed caller reviewerId refusal (%s)", async (_label, ambient) => {
    // This is the old caller helper, not plan capture: it reads a missing options.reviewerId
    // through Object.prototype before allocating an id or reaching the absent store.
    const idFactory = vi.fn(() => "must-not-allocate");
    const input = { plan: batchGovernancePlan(), apply: true, now: AT, idFactory, actorId: undefined } as unknown as Parameters<typeof applyConsolidation>[0];
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "reviewerId");
    let error: unknown;
    try {
      Object.defineProperty(Object.prototype, "reviewerId", { value: ambient, enumerable: false, writable: true, configurable: true });
      await applyConsolidation(input);
    } catch (caughtError) {
      error = caughtError;
    } finally {
      if (descriptor !== undefined) Object.defineProperty(Object.prototype, "reviewerId", descriptor);
      else delete (Object.prototype as Record<string, unknown>)["reviewerId"];
    }
    expect(Object.getOwnPropertyDescriptor(Object.prototype, "reviewerId")).toEqual(descriptor);
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).message).toBe(refusal("A memory applyConsolidation compares its reviewerId", ambient === "" ? "an empty string" : "a number"));
    expect(idFactory).not.toHaveBeenCalled();
  });
});

describe.each(MODES)("%s: MEM20b real batch with scoped ambient identities", (mode: Mode) => {
  it.each(BATCH_ROUTES)("%s archives with omitted, undefined and declared reviewer ids despite ambient actorId", async (route) => {
    const batch = api<typeof memory.applyFileMemoryConsolidationBatch>("applyFileMemoryConsolidationBatch");
    for (const [_label, ambient] of AMBIENT_GOVERNANCE_IDS) {
      for (const ids of ID_CASES) {
        await withGovernanceBatch(mode, async (f) => {
          const reviewerId = ids === "present" ? (ambient === "" ? " \t\n" : "reviewer-batch") : undefined;
          const declared = declaredReviewer(f.plan, reviewerId, "prototype");
          const plan = ids === "omitted" ? f.plan : declared.plan;
          // Resolve the real function before pollution, avoiding api()'s assertion inside the scope.
          const port = {
            ...f.port,
            applyBatch: vi.fn((given: BatchPlan, steps: readonly memory.MemoryConsolidationBatchStep[], options: memory.MemoryConsolidationBatchOptions) =>
              batch(f.store, given, steps, options))
          } satisfies ConsolidationApplyPort;
          // Both own undefined fields isolate the NEW capture defect from the OLD caller helper.
          // reviewerId here is deliberately unused by the runner; the plan still omits/declares its own.
          const runnerInput = { plan, store: port, apply: true, now: AT, idFactory: f.idFactory, actorId: undefined, reviewerId: undefined } as unknown as Parameters<typeof applyConsolidation>[0];
          const actorDescriptor = Object.getOwnPropertyDescriptor(Object.prototype, "actorId");
          const reviewerDescriptor = Object.getOwnPropertyDescriptor(Object.prototype, "reviewerId");
          let result: Awaited<ReturnType<typeof memory.applyFileMemoryConsolidationBatch>> | undefined;
          let receipt: Awaited<ReturnType<typeof applyConsolidation>> | undefined;
          let error: unknown;
          try {
            Object.defineProperty(Object.prototype, "actorId", { value: ambient, enumerable: false, writable: true, configurable: true });
            Object.defineProperty(Object.prototype, "reviewerId", { value: ambient, enumerable: false, writable: true, configurable: true });
            if (route === "direct") result = await batch(f.store, plan, f.steps, { actor: ADMIN });
            else receipt = await applyConsolidation(runnerInput);
          } catch (caughtError) {
            error = caughtError;
          } finally {
            if (actorDescriptor !== undefined) Object.defineProperty(Object.prototype, "actorId", actorDescriptor);
            else delete (Object.prototype as Record<string, unknown>)["actorId"];
            if (reviewerDescriptor !== undefined) Object.defineProperty(Object.prototype, "reviewerId", reviewerDescriptor);
            else delete (Object.prototype as Record<string, unknown>)["reviewerId"];
          }
          const readsAfterApply = declared.reads();
          expect(Object.getOwnPropertyDescriptor(Object.prototype, "actorId")).toEqual(actorDescriptor);
          expect(Object.getOwnPropertyDescriptor(Object.prototype, "reviewerId")).toEqual(reviewerDescriptor);
          expect(error, `${route} ${ids}: a valid reviewer plan must reach the real batch`).toBeUndefined();
          expect(readsAfterApply).toBe(ids === "omitted" ? 0 : 1);
          let prior: memory.MemorySnapshotBundle;
          if (route === "direct") {
            expect(result!.appliedActionIds).toEqual([f.plan.actions[0]!.id]);
            expect(result!.archivedRecordIds).toEqual([BATCH_RECORD.id]);
            expect([result!.promotedRecordIds, result!.prunedRecordIds, result!.replayedRecordIds, result!.addedRecordIds]).toEqual([[], [], [], []]);
            prior = result!.priorBundle;
            for (const method of Object.values(port)) expect(method).not.toHaveBeenCalled();
            expect(f.idFactory).not.toHaveBeenCalled();
          } else {
            expect([receipt!.outcome, receipt!.applied, receipt!.isDryRun]).toEqual(["applied", true, false]);
            expect(receipt!.checks.map((check) => check.status)).toEqual(["passed", "passed", "passed", "passed"]);
            expect(receipt!.appliedActions.map((action) => action.id)).toEqual([f.plan.actions[0]!.id]);
            expect(receipt!.archivedRecordIds).toEqual([BATCH_RECORD.id]);
            expect(receipt!.skippedActionIds).toEqual([]);
            expect(Object.hasOwn(receipt!.summary, "actorId")).toBe(false);
            prior = receipt!.rollbackBundle!.priorBundle;
            expect(port.listRecords).toHaveBeenCalledTimes(1);
            expect(port.applyBatch).toHaveBeenCalledTimes(1);
            expect(f.idFactory).toHaveBeenCalledTimes(1);
            expect(f.idFactory).toHaveBeenCalledWith("cnapply");
            const passedPlan = port.applyBatch.mock.calls[0]![0];
            expect(Object.isFrozen(passedPlan)).toBe(true);
            expect(passedPlan.reviewerId).toBe(reviewerId);
            expect(Object.hasOwn(passedPlan, "reviewerId")).toBe(ids === "present");
            for (const legacy of [port.takePriorBundle, port.restoreFromBundle, port.putRecord, port.deleteRecord]) expect(legacy).not.toHaveBeenCalled();
          }
          expect(prior.records).toEqual([BATCH_RECORD]);
          for (const view of [f.store, fileStore(f.file, { ...BATCH_STORE_OPTIONS, tenancy: mode })]) {
            const records = await view.list(undefined, { allTenants: true });
            expect(records).toHaveLength(1);
            expect(records[0]).toMatchObject({ ...BATCH_RECORD, kind: "episodic", updatedAt: expect.any(String) });
            expect(view.loadReport()?.unreadable ?? []).toEqual([]);
            const operations = await view.listOperations();
            expect(operations.map((operation) => operation.kind)).toEqual(["snapshot.create", "record.consolidate"]);
            const archive = operations[1]!;
            expect(archive.memoryId).toBe(BATCH_RECORD.id);
            const logged = JSON.parse(JSON.stringify(archive)) as Record<string, unknown>;
            expect(logged["actorUserId"]).toBe(route === "direct" ? "platform-admin" : undefined);
            expect(Object.hasOwn(logged, "actorUserId")).toBe(route === "direct");
            expect(Object.hasOwn(logged, "actorAgentId")).toBe(false);
          }
        });
      }
    }
  });
});
