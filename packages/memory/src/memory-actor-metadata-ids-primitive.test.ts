/**
 * S4c round 3: the values the S4c repair-2 check found outside the census (HIGH-1, HIGH-2, MEDIUM-1, LOW-2), one test per row.
 * The census itself, with its actor and metadata positions: `memory-store-census.test.ts`.
 *
 * The lead's ruling: every census method throws on a non-primitive id before anything is read or written: never a no-op, a
 * version bump or a log line (a restore refused for its bundle keeps its one refusal entry, the earlier S4c ruling). At
 * 8e0cc0804:
 * - HIGH-1: every logged write took the operation actor's `agentId` and `userId` as given. The in-memory and file stores wrote
 *   `new String("a1")`, `["a1"]` or `{ toJSON }` into the log entry, so `listOperations({ actorAgentId: "a1" })` missed it, a
 *   file store set an array one aside on reopen, and the store's own export no longer restored with `replaceOperations`
 *   ("restoreSnapshot keeps an operation's actorAgentId only as a primitive"). A refused restore wrote its refusal entry with
 *   such an actor, a tenant view passed it to its store, and the repair kept the id it did not require.
 * - HIGH-2: `createMemoryRecord` (exported) kept a boxed or array `orgId`; the custom-backend page's example wrote through it.
 * - MEDIUM-1: a put's `metadata.supersedes: [new String(id)]` was kept: in-memory it superseded nothing until a JSON round trip
 *   of the store's export, after which it hid the record. A provenance header's `writerAgentId` was kept the same way.
 * - LOW-2: `applyTemporalEnvelope` checked its envelope's ids only after the record was read (`MemoryTemporalError`).
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import * as memory from "./index.js";
import { FileMemoryStore, InMemoryMemoryStore, createBitemporalEnvelope, createTenantScopedMemoryStore, type MemoryRecord, type MemoryStore } from "./index.js";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function scratchFile(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-actor-metadata-ids-"));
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
/** A value that is not a primitive standing for `s`: `[label, make]`. `[s]` is what JSON.parse gives for a request body. */
const VALUES: ReadonlyArray<readonly [string, (s: string) => unknown]> = [
  ["new String(s)", (s) => new String(s)],
  ["[s]", (s) => [s]],
  ["{ toJSON: () => s }", (s) => ({ toJSON: () => s })]
];

/** An export this round adds, read from the package as it is, so a tree without it fails an assertion, not its import. */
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
/** What a store holds: its records, blocks (versions included), links and operation log. */
async function held(store: MemoryStore): Promise<string> {
  const s = store as unknown as AnyStore;
  return JSON.stringify({ records: await s["list"]!(undefined, { allTenants: true }), blocks: await s["listBlocks"]!(), links: await s["listLinks"]!(), operations: await s["listOperations"]!() });
}
async function seeded(kind: "in-memory" | "file", mode: Mode): Promise<{ store: InMemoryMemoryStore | FileMemoryStore; file?: string; recordId: string; blockId: string; linkId: string }> {
  const file = kind === "file" ? await scratchFile() : undefined;
  const store = file !== undefined ? new FileMemoryStore(file, { ...NO_LEGS, tenancy: mode }) : new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode });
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
  ["restoreSnapshot", async (s, actor) => s.restoreSnapshot(await s.exportSnapshot(), { actor })]
];

describe.each(MODES)("%s: HIGH-1, the operation actor of every logged write passes the one boundary", (mode: Mode) => {
  it.each(["in-memory", "file"] as const)("%s: each logged write refuses an actor whose agentId or userId is not a primitive, writing and logging nothing; the store's own export still restores with its log", async (kind) => {
    const { store, file, ...ids } = await seeded(kind, mode);
    let cells = 0;
    for (const [call, write] of LOGGED_WRITES) {
      for (const field of ["agentId", "userId"] as const) {
        for (const [label, bad] of VALUES) {
          // A restore's export logs its own snapshot.create first: compare from after it.
          const bundle = call === "restoreSnapshot" ? await store.exportSnapshot() : undefined;
          const before = await held(store);
          const error = await caught(() => (bundle !== undefined ? store.restoreSnapshot(bundle, { actor: { [field]: bad("a1") } as never }) : write(store, { [field]: bad("a1") } as never, ids)));
          expect(error, `${call} ${field} ${label}`).toBeInstanceOf(TypeError);
          expect((error as Error).message, `${call} ${field} ${label}`).toBe(`A memory ${call} compares its actor.${field} as a string; it was given an object.`);
          expect(await held(store), `${call} ${field} ${label}: nothing written, no version bump, no log entry`).toBe(before);
          cells += 1;
        }
      }
    }
    expect(cells).toBe(66);
    // The store's own export restores with its log, and a file store reopens with no entry set aside.
    await store.restoreSnapshot(await store.exportSnapshot(), { replaceOperations: true, actor: ADMIN });
    if (file !== undefined) {
      const reopened = new FileMemoryStore(file, { ...NO_LEGS, tenancy: mode });
      await reopened.list(undefined, { allTenants: true });
      expect(reopened.loadReport()?.unreadable ?? []).toEqual([]);
    }
  });

  it.each(["in-memory", "file"] as const)("%s: honest actors are recorded as before, and listOperations by actor finds them", async (kind) => {
    const { store, ...ids } = await seeded(kind, mode);
    for (const [call, write] of LOGGED_WRITES) {
      if (call === "restoreSnapshot") continue;
      await write(store, { agentId: "a1", userId: "u1", metadata: { why: call } } as never, ids);
    }
    const entries = await store.listOperations({ actorAgentId: "a1" });
    expect(entries.map((entry) => [entry.kind, entry.actorUserId, entry.metadata?.["why"]])).toEqual([
      ["record.put", "u1", "put"],
      ["record.delete", "u1", "delete"],
      ["record.put", "u1", "applyConsolidationWrite"],
      ["block.create", "u1", "createBlock"],
      ["block.update", "u1", "updateBlock"],
      ["block.attach", "u1", "attachBlock"],
      ["block.detach", "u1", "detachBlock"],
      ["link.create", "u1", "createLink"],
      ["link.delete", "u1", "deleteLink"]
    ]);
    await store.restoreSnapshot(await store.exportSnapshot(), { replaceOperations: true, actor: ADMIN });
    expect((await store.listOperations({ actorAgentId: "a1" })).length).toBe(9);
  });

  it("a refused restore given such an actor writes no entry at all; one refused for its bundle keeps its one refusal entry, with the checked actor", async () => {
    const { store, recordId } = await seeded("in-memory", mode);
    const bundle = await store.exportSnapshot();
    const before = (await store.listOperations()).length;
    for (const [label, bad] of VALUES) {
      expect(await caught(() => store.restoreSnapshot(bundle, { allowFingerprintMismatch: true, actor: { agentId: bad("a1") } as never })), label).toMatchObject({ name: "TypeError", message: "A memory restoreSnapshot compares its actor.agentId as a string; it was given an object." });
      const tampered = { ...bundle, records: [{ ...bundle.records[0]!, orgId: ["acme"] }] } as never;
      expect(await caught(() => store.restoreSnapshot(tampered, { allowFingerprintMismatch: true, actor: { agentId: bad("a1"), userId: "platform-admin" } as never })), label).toBeInstanceOf(TypeError);
    }
    expect((await store.listOperations()).length, "no refusal entry was written with such an actor").toBe(before);
    await caught(() => store.restoreSnapshot({ ...bundle, records: [{ ...bundle.records[0]!, orgId: ["acme"] }] } as never, { allowFingerprintMismatch: true, actor: ADMIN }));
    const added = (await store.listOperations()).slice(before);
    expect(added.map((entry) => [entry.kind, entry.actorUserId, (entry.metadata?.["restoreRefused"] as { field?: string } | undefined)?.field])).toEqual([["snapshot.restore", "platform-admin", "orgId"]]);
    expect((await store.list(undefined, { allTenants: true })).map((record) => record.id)).toEqual([recordId]);
  });

  it("a tenant view refuses such an actor on put and delete before its store is read or written", async () => {
    const { store, recordId } = await seeded("in-memory", mode);
    const view = createTenantScopedMemoryStore(store, ADA);
    const before = await held(store);
    for (const [label, bad] of VALUES) {
      expect(await caught(() => view.put(note(), { actor: { agentId: bad("a1") } as never })), label).toMatchObject({ message: "A memory put compares its actor.agentId as a string; it was given an object." });
      expect(await caught(() => view.delete(recordId, { actor: { userId: bad("u1") } as never })), label).toMatchObject({ message: "A memory delete compares its actor.userId as a string; it was given an object." });
    }
    expect(await held(store)).toBe(before);
    expect(await view.delete(recordId, { actor: { agentId: "a1" } })).toBe(true);
    expect((await store.listOperations({ actorAgentId: "a1" })).map((entry) => entry.kind)).toEqual(["record.delete"]);
  });

  it("the repair refuses an actor whose other id is not a primitive, dry run or not, before the store is read", async () => {
    const { store } = await seeded("in-memory", mode);
    const repair = api<typeof memory.repairMemoryHeldTenantIds>("repairMemoryHeldTenantIds");
    const before = await held(store);
    for (const [label, bad] of VALUES) {
      for (const apply of [false, true]) {
        const error = await caught(() => repair(store, { apply, actor: { userId: "platform-admin", agentId: bad("x") as string } }));
        expect(error, `${label} apply=${apply}`).toMatchObject({ name: "TypeError", message: "A memory repairMemoryHeldTenantIds compares its actor.agentId as a string; it was given an object." });
      }
      expect(await caught(() => store.rewriteHeldTenantIds("mem-none", { orgId: "acme" }, { actor: { userId: "platform-admin", agentId: bad("x") as string } })), label).toMatchObject({ name: "TypeError", message: "A memory rewriteHeldTenantIds compares its actor.agentId as a string; it was given an object." });
    }
    expect(await held(store)).toBe(before);
  });

  it("memoryAuditedDeleteCall reads the delete's actor through the boundary, and memoryDeleteAuditEntry takes only a call it read", () => {
    for (const [label, bad] of VALUES) {
      expect(() => memory.memoryAuditedDeleteCall({ actor: { agentId: bad("a1") as string } }, mode === "multi-tenant" ? "single-org" : mode, "mem-1"), label).toThrow("A memory delete compares its actor.agentId as a string; it was given an object.");
    }
    const call = memory.memoryAuditedDeleteCall({ actor: { agentId: "a1", userId: "u1", metadata: { why: "erase" } } }, "single-org", "mem-1");
    expect(memory.memoryDeleteAuditEntry(call)).toEqual({ actor: { agentId: "a1", userId: "u1", metadata: { why: "erase" } } });
    expect(() => memory.memoryDeleteAuditEntry({ identity: undefined, acrossTenants: false, actor: { agentId: new String("a1") as unknown as string }, tenancy: "single-org" })).toThrow(TypeError);
  });
});

describe.each(MODES)("%s: HIGH-2, createMemoryRecord runs the record boundary, as createMemoryBlock and createMemoryLink do", (mode: Mode) => {
  it("a scope or tenant id that is not a primitive is refused, in either tenancy; an honest record is minted as before", () => {
    for (const [label, bad] of VALUES) {
      for (const field of ["scope", "orgId", "ownerId", "workspaceId", "agentId", "sessionId"] as const) {
        expect(() => memory.createMemoryRecord(note({ [field]: bad(field === "scope" ? "user" : "x") }) as never), `${field} ${label}`).toThrow(
          `createMemoryRecord keeps a record's ${field} only as a primitive (a string), so it wrote nothing: this record's ${field} is not one; it was given an object.`
        );
      }
      expect(() => memory.createMemoryRecord(note({ metadata: { supersedes: [bad("mem-1")] } }) as never), label).toThrow("A memory createMemoryRecord compares its metadata.supersedes[0] as a string; it was given an object.");
    }
    const minted = memory.createMemoryRecord(note({ metadata: { supersedes: ["mem-1"] } }));
    expect([typeof minted.id, minted.orgId, minted.metadata]).toEqual(["string", "acme", { supersedes: ["mem-1"] }]);
    expect(mode).toBeDefined(); // createMemoryRecord takes no tenancy: the same in both
  });
});

describe.each(MODES)("%s: MEDIUM-1, the ids a record's metadata holds pass the one boundary", (mode: Mode) => {
  it("a boxed supersedes id is refused at put, so it no longer changes recall after an export, JSON and restore round trip", async () => {
    const store = new InMemoryMemoryStore({ ...NO_LEGS, tenancy: mode });
    const tea = await store.put(note({ content: "ada likes tea" }));
    const query = { text: "what does ada like", scopes: ["user" as const], ...ADA, limit: 10 };
    const recall = async () => (await store.search(query)).map((hit) => hit.record.content).sort();
    for (const [label, bad] of VALUES) {
      const error = await caught(() => store.put(note({ content: "ada likes coffee", metadata: { supersedes: [bad(tea.id)] } })));
      expect(error, label).toMatchObject({ name: "TypeError", message: "A memory put compares its metadata.supersedes[0] as a string; it was given an object." });
    }
    const before = await recall();
    await store.restoreSnapshot(JSON.parse(JSON.stringify(await store.exportSnapshot())), { actor: ADMIN });
    expect(await recall(), "recall is the same after the round trip").toEqual(before);
    expect(before).toEqual(["ada likes tea"]);
    // The honest link supersedes before and after the round trip alike.
    await store.put(note({ content: "ada likes coffee", metadata: { supersedes: [tea.id] } }));
    expect(await recall()).toEqual(["ada likes coffee"]);
    await store.restoreSnapshot(JSON.parse(JSON.stringify(await store.exportSnapshot())), { actor: ADMIN });
    expect(await recall()).toEqual(["ada likes coffee"]);
  });

  it("put, putExact and a consolidation apply refuse each metadata id position; createLink a link's alsoRejectedRecordId", async () => {
    const positions = api<ReadonlyArray<{ path: readonly string[]; list?: boolean }>>("MEMORY_RECORD_METADATA_ID_POSITIONS");
    expect(positions.length).toBeGreaterThanOrEqual(14);
    for (const kind of ["in-memory", "file"] as const) {
      const { store, recordId, blockId } = await seeded(kind, mode);
      const before = await held(store);
      for (const position of positions) {
        const label = `metadata${position.path.map((key) => key === "[]" ? "[0]" : `.${key}`).join("")}${position.list === true ? "[0]" : ""}`;
        const metadata = position.path.reduceRight<unknown>((inner, key) => key === "[]" ? [inner] : ({ [key]: inner }), position.list === true ? [new String("mem-other")] : new String("mem-other")) as Record<string, unknown>;
        expect(await caught(() => store.put(note({ metadata }))), `${kind} put ${label}`).toMatchObject({ message: `A memory put compares its ${label} as a string; it was given an object.` });
        expect(await caught(() => store.applyConsolidationWrite({ ...note({ metadata }), id: recordId } as never)), `${kind} consolidation ${label}`).toMatchObject({ message: `A memory applyConsolidationWrite compares its ${label} as a string; it was given an object.` });
        expect(() => memory.memoryAdministratorRecord({ ...note({ metadata }), id: "mem-x", createdAt: AT, updatedAt: AT }, "putExact"), `putExact ${label}`).toThrow(`A memory putExact compares its ${label} as a string; it was given an object.`);
      }
      expect(await caught(() => store.createLink({ sourceId: recordId, targetId: blockId, kind: "contradicts", metadata: { alsoRejectedRecordId: new String(recordId) as unknown as string } }))).toMatchObject({ message: "A memory createLink compares its metadata.alsoRejectedRecordId as a string; it was given an object." });
      expect(await held(store), `${kind}: nothing written`).toBe(before);
      // Honest metadata ids are written as before.
      const honest = await store.put(note({ metadata: { supersedes: [recordId], provenance: { protocol: "omega-memory-provenance/v1", source: "unknown", writtenAt: AT, writerAgentId: "a1" } } }));
      expect(honest.metadata).toEqual({ supersedes: [recordId], provenance: { protocol: "omega-memory-provenance/v1", source: "unknown", writtenAt: AT, writerAgentId: "a1" } });
    }
  });
});

describe.each(MODES)("%s: LOW-2, applyTemporalEnvelope checks its envelope's ids before the record is read", (mode: Mode) => {
  it.each(["in-memory", "file"] as const)("%s: supersedes, supersededBy and openDecisionId that are not primitives get the boundary's TypeError, and the store is not read", async (kind) => {
    const { store, file, recordId } = await seeded(kind, mode);
    const before = await held(store);
    const bytes = file !== undefined ? await readFile(file, "utf8") : "";
    let reads = 0;
    const target = store as unknown as Record<string, unknown>;
    if (kind === "in-memory") {
      const records = target["records"] as Map<string, MemoryRecord>;
      target["records"] = new Proxy(records, { get: (map, key) => { if (key === "get") reads += 1; const value: unknown = Reflect.get(map, key, map); return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(map) : value; } });
    } else {
      const load = target["load"] as (...a: unknown[]) => unknown;
      target["load"] = function (this: unknown, ...args: unknown[]) { reads += 1; return load.apply(this, args); };
    }
    for (const [label, bad] of VALUES) {
      for (const field of ["supersedes", "supersededBy", "openDecisionId"] as const) {
        const error = await caught(() => store.applyTemporalEnvelope(recordId, { ...envelope(), [field]: bad("mem-other") } as never));
        expect(error, `${field} ${label}`).toMatchObject({ name: "TypeError", message: `A memory applyTemporalEnvelope compares its envelope.${field} as a string; it was given an object.` });
      }
    }
    expect(reads, "no read").toBe(0);
    expect(await held(store)).toBe(before);
    if (file !== undefined) expect(await readFile(file, "utf8")).toBe(bytes);
  });
});

describe("the conflict review's filter passes the one boundary, as a projection's does", () => {
  it("createMemoryConflictReview refuses an options scope or tenant id that is not a primitive", () => {
    for (const [label, bad] of VALUES) {
      expect(() => memory.createMemoryConflictReview({ records: [], blocks: [], links: [], options: { ownerId: bad("ada") as string } }), label).toThrow("A memory createMemoryConflictReview compares its ownerId as a string; it was given an object.");
    }
    expect(memory.createMemoryConflictReview({ records: [], blocks: [], links: [], options: { ownerId: "ada" } }).conflicts).toEqual([]);
  });
});
