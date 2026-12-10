/**
 * S4c, item 3: the administrator's writes that keep a record as given meet the one boundary (`memoryTenantPrimitive`).
 *
 * `restoreSnapshot` refuses a bundle holding a record whose `id`, `scope` or one of its five tenant ids is not a primitive
 * (a boxed `String`, an object JSON or a template writes as a string), before it writes anything, in either tenancy, with a
 * `TypeError` naming the record and the field; the store's operation log gets one `snapshot.restore` entry naming the
 * refusal (`metadata.restoreRefused`), with the actor, and no `before` or `after`. At e8b954dad the in-memory store kept such
 * a record as given (an object scope that equals no scope string) and the file store wrote it as the string it stands for.
 * `importPortableState` refuses such a record the same way, before its copy, and appends nothing. An honest bundle restores
 * and imports as before. Here: the in-memory and file stores; core's `SqliteMemoryStore` is in core
 * `memory-filter-scope-primitive-tenancy.test.ts`.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  FileMemoryStore,
  InMemoryMemoryStore,
  MemoryScopeError,
  type MemoryRecord,
  type MemorySnapshotBundle,
  type MemoryTenancy
} from "./index.js";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});
async function scratchDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-restore-record-primitive-"));
  dirs.push(dir);
  return dir;
}

const NO_LEGS = { embedder: null, lexical: null } as const;
const ADMIN = { userId: "platform-admin" } as const;
type Store = InMemoryMemoryStore | FileMemoryStore;
interface Logged {
  readonly kind: string;
  readonly actorUserId?: string;
  readonly before?: unknown;
  readonly after?: unknown;
  readonly metadata?: Record<string, unknown>;
}

/** A source bundle: a global handbook line, and ada's note in acme. */
async function honestBundle(): Promise<MemorySnapshotBundle> {
  const source = new InMemoryMemoryStore(NO_LEGS);
  await source.put({ scope: "global", content: "invoices close on Fridays", tags: [], importance: 0.5 });
  await source.put({ scope: "user", ownerId: "ada", orgId: "acme", content: "ada wants refunds by card", tags: [], importance: 0.5 });
  return source.exportSnapshot();
}
/** Each field the boundary takes, given a value that is not a primitive in the bundle's second record. */
const TAMPER: ReadonlyArray<readonly [string, string, (record: MemoryRecord) => unknown]> = [
  ['scope new String("global")', "scope", () => new String("global")],
  ['scope an object whose toJSON returns "global"', "scope", () => ({ toJSON: () => "global" })],
  ['scope an object whose toString returns "user"', "scope", () => ({ toString: () => "user" })],
  ["scope a plain object (as JSON.parse gives)", "scope", () => ({ name: "global" })],
  ["id new String(id)", "id", (record) => new String(record.id)],
  ['id an object whose toJSON returns the id', "id", (record) => ({ toJSON: () => record.id })],
  ['orgId new String("acme")', "orgId", () => new String("acme")],
  ['ownerId an object whose toJSON returns "ada"', "ownerId", () => ({ toJSON: () => "ada" })]
];
const tampered = (bundle: MemorySnapshotBundle, field: string, value: (record: MemoryRecord) => unknown): MemorySnapshotBundle => ({
  ...bundle,
  records: bundle.records.map((record, index) => (index === 1 ? ({ ...record, [field]: value(record) } as unknown as MemoryRecord) : record))
});

interface Kind {
  readonly name: string;
  create(tenancy: MemoryTenancy): Promise<{ readonly store: Store; onDisk(): Promise<string> }>;
}
const KINDS: readonly Kind[] = [
  { name: "in-memory", create: async (tenancy) => ({ store: new InMemoryMemoryStore({ ...NO_LEGS, tenancy }), onDisk: async () => "" }) },
  {
    name: "file",
    async create(tenancy) {
      const file = path.join(await scratchDir(), "memory.json");
      return { store: new FileMemoryStore(file, { ...NO_LEGS, tenancy }), onDisk: async () => readFile(file, "utf8").catch(() => "(no file)") };
    }
  }
];
const held = async (store: Store) => (await store.list(undefined, { allTenants: true })).map((record) => `${String(record.scope)}:${record.content}`).sort();
/** The records part of the file, which a refused restore leaves byte for byte. */
const recordsOnDisk = (text: string) => (text.startsWith("{") ? JSON.stringify((JSON.parse(text) as { records?: unknown }).records) : text);

describe.each(["multi-tenant", "single-org"] as const)("%s", (tenancy) => {
  describe.each(KINDS)("the $name store's restoreSnapshot", (kind) => {
    it("refuses a bundle holding a record with an id, scope or tenant id that is not a primitive, before any write, and its snapshot.restore entry names the refusal", async () => {
      const bundle = await honestBundle();
      for (const [label, field, value] of TAMPER) {
        const { store, onDisk } = await kind.create(tenancy);
        await store.put({ scope: "user", ownerId: "bob", orgId: "globex", content: "bob's own note", tags: [], importance: 0.5 });
        const heldBefore = await held(store);
        const diskBefore = recordsOnDisk(await onDisk());
        for (const allowFingerprintMismatch of [true, false]) {
          const error = await store.restoreSnapshot(tampered(bundle, field, value), { actor: ADMIN, metadata: { ticket: "OPS-7" }, allowFingerprintMismatch }).then(
            () => undefined,
            (thrown: unknown) => thrown
          );
          expect(error, `${label}: refused`).toBeInstanceOf(TypeError);
          expect(error, label).not.toBeInstanceOf(MemoryScopeError);
          expect((error as Error).message, label).toMatch(new RegExp(`^restoreSnapshot keeps a record's ${field} only as a primitive .*record 1's ${field} is not one; it was given an object\\.$`));
        }
        expect(await held(store), `${label}: nothing restored`).toEqual(heldBefore);
        expect(recordsOnDisk(await onDisk()), `${label}: the file's records unchanged`).toEqual(diskBefore);
        const entries = (await store.listOperations({ kind: "snapshot.restore" })) as Logged[];
        expect(entries, `${label}: one entry per refused restore`).toHaveLength(2);
        for (const entry of entries) {
          expect(entry.actorUserId, label).toBe("platform-admin");
          expect([entry.before, entry.after], `${label}: no state recorded, as none changed`).toEqual([undefined, undefined]);
          expect(entry.metadata, label).toEqual({
            ticket: "OPS-7",
            restoreRefused: { bundleId: bundle.id, record: 1, field, given: "an object", reason: (expect.stringMatching(/^restoreSnapshot keeps a record's/) as unknown as string) }
          });
        }
      }
    });

    it("an honest bundle restores as before: its records replace the store's, and its entry records the state (the global ids in multi-tenant)", async () => {
      const bundle = await honestBundle();
      const { store } = await kind.create(tenancy);
      await store.put({ scope: "user", ownerId: "bob", orgId: "globex", content: "bob's own note", tags: [], importance: 0.5 });
      await store.restoreSnapshot(bundle, { actor: ADMIN });
      expect(await held(store)).toEqual(["global:invoices close on Fridays", "user:ada wants refunds by card"]);
      const [entry] = (await store.listOperations({ kind: "snapshot.restore" })) as Logged[];
      expect(entry?.after).toBeDefined();
      expect(entry?.before).toBeDefined();
      expect(entry?.metadata?.["restoreRefused"]).toBeUndefined();
      expect(entry?.metadata?.["globalRecordIds"]).toEqual(tenancy === "multi-tenant" ? [bundle.records[0]!.id] : undefined);
    });
  });

  describe.each(KINDS)("the $name store's importPortableState", (kind) => {
    it("refuses a record with an id, scope or tenant id that is not a primitive with the boundary's TypeError, before its copy, and appends nothing", async () => {
      const bundle = await honestBundle();
      for (const [label, field, value] of TAMPER) {
        const { store, onDisk } = await kind.create(tenancy);
        const diskBefore = await onDisk();
        const records = tampered(bundle, field, value).records;
        const error = await store.importPortableState({ records, blocks: [], links: [], operations: [] }).then(
          () => undefined,
          (thrown: unknown) => thrown
        );
        expect(error, label).toBeInstanceOf(TypeError);
        expect((error as Error).message, label).toMatch(new RegExp(`^importPortableState keeps a record's ${field} only as a primitive .*record 1's ${field} is not one; it was given an object\\.$`));
        expect(await held(store), label).toEqual([]);
        expect(await store.listOperations(), label).toEqual([]);
        expect(await onDisk(), label).toEqual(diskBefore);
      }
    });

    it("an honest state imports as before, ids kept", async () => {
      const bundle = await honestBundle();
      const { store } = await kind.create(tenancy);
      await store.importPortableState({ records: bundle.records, blocks: [], links: [], operations: [] });
      expect((await store.list(undefined, { allTenants: true })).map((record) => record.id).sort()).toEqual(bundle.records.map((record) => record.id).sort());
    });
  });
});
