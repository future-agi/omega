/**
 * What a restore writes in the operation log. Up to 1.9.0 its `snapshot.restore` entry held the whole bundle, with every earlier
 * log entry in it, so each restore about doubled the store. The entry now names the snapshot: its id and fingerprint, and the id
 * and place of each record. Entries of the earlier shape are read, exported and erased as before.
 */
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileMemoryStore,
  InMemoryMemoryStore,
  createMemorySnapshotBundle,
  memorySnapshotBundleToJson,
  verifiablyDeleteMemory,
  type MemoryConnector,
} from "../index.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});
const newFile = async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-restore-entry-"));
  dirs.push(dir);
  return path.join(dir, "memory.json");
};
const note = (
  n: number,
  content = `Note ${n}: the parcel for the north office leaves on day ${n}.`,
) =>
  ({
    scope: "user",
    ownerId: "ana",
    orgId: "acme",
    kind: "semantic",
    content,
    tags: ["parcel"],
    importance: 0.5,
  }) as const;
const restores = (store: MemoryConnector) =>
  store.listOperations({ kind: "snapshot.restore", limit: 100 });

const stores: Array<[string, () => Promise<MemoryConnector>]> = [
  ["in-memory", async () => new InMemoryMemoryStore({ embedder: null })],
  ["file", async () => new FileMemoryStore(await newFile(), { embedder: null })],
];

describe.each(stores)("the log entry of a restore: %s store", (_name, open) => {
  it("names the snapshot and its records, and holds no text, link, block or log entry of it", async () => {
    const store = await open();
    const ids = [(await store.put(note(1))).id, (await store.put(note(2))).id].sort();
    const bundle = await store.exportSnapshot({ label: "before the move" });
    expect(bundle.operations.length).toBeGreaterThan(0);
    await store.restoreSnapshot(bundle, { actor: { userId: "admin" } });
    const entry = (await restores(store)).at(-1)!;
    const place = { scope: "user", orgId: "acme", ownerId: "ana" };
    expect(entry).toMatchObject({
      actorUserId: "admin",
      after: {
        id: bundle.id,
        fingerprint: bundle.fingerprint,
        fingerprintVersion: "sha256-v3",
        exportedAt: bundle.exportedAt,
      },
    });
    const after = entry.after as {
      records: Array<{ id: string }>;
      snapshot: { id: string; label?: string; records: unknown[] };
    };
    expect([...after.records].sort((a, b) => (a.id < b.id ? -1 : 1))).toEqual(
      ids.map((id) => ({ id, ...place })),
    );
    expect(after.snapshot).toMatchObject({ id: bundle.snapshot.id, label: "before the move" });
    expect(after.snapshot.records).toEqual(
      bundle.snapshot.records.map(({ kind, id }) => ({ kind, id })),
    );
    for (const gone of ["operations", "links", "blocks"])
      expect(after, gone).not.toHaveProperty(gone);
    expect(JSON.stringify(entry)).not.toContain("the parcel for");
  });

  it("is as large after five restores as after one", async () => {
    const store = await open(),
      sizes: number[] = [];
    for (let n = 0; n < 20; n += 1) await store.put(note(n));
    for (let round = 0; round < 5; round += 1) {
      await store.restoreSnapshot(await store.exportSnapshot());
      sizes.push(JSON.stringify((await restores(store)).at(-1)!.after).length);
    }
    expect(Math.max(...sizes)).toBeLessThan(sizes[0]! * 1.05); // at 1.9.0 the fifth is about sixteen times the first
  });

  it("a restore is undone by restoring the snapshot taken before it", async () => {
    const store = await open();
    await store.put(note(1));
    const old = await store.exportSnapshot();
    await store.put(note(2));
    const before = await store.exportSnapshot();
    await store.restoreSnapshot(old);
    expect((await store.list()).map(({ content }) => content)).toEqual([note(1).content]);
    await store.restoreSnapshot(before);
    expect((await store.list()).map(({ content }) => content).sort()).toEqual([
      note(1).content,
      note(2).content,
    ]);
    expect(await restores(store)).toHaveLength(2);
  });

  it("an erase after a restore finds no copy to leave: the entry keeps the id with a redacted mark and not the snapshot's fingerprint", async () => {
    const store = await open();
    const { id } = await store.put(note(1));
    const other = await store.put(note(2));
    const link = await store.createLink({
      sourceId: id,
      targetId: other.id,
      kind: "supports",
      label: "leaves first",
    });
    const bundle = await store.exportSnapshot();
    await store.restoreSnapshot(bundle);
    await store.deleteLink(link.id);
    expect(await verifiablyDeleteMemory(store, id, { actor: { userId: "admin" } })).toMatchObject({
      found: true,
      verified: true,
      auditContentResidual: false,
    });
    const entry = (await restores(store)).at(-1)!,
      after = entry.after as {
        fingerprint?: string;
        records: unknown[];
        snapshot: { records: unknown[] };
      };
    for (const list of [after.records, after.snapshot.records])
      expect(list).toContainEqual({ id, redacted: true });
    expect(after.fingerprint).not.toBe(bundle.fingerprint);
    expect(JSON.stringify(entry)).not.toMatch(/parcel for|leaves first/u);
  });

  it("a record deleted before the export leaves no text in the store the snapshot is restored into", async () => {
    const source = await open(),
      store = await open();
    const { id } = await source.put(note(1));
    await source.put(note(2));
    await source.delete(id);
    await store.restoreSnapshot(await source.exportSnapshot());
    expect(JSON.stringify(await store.listOperations({ limit: 100 }))).not.toContain(
      note(1).content,
    );
  });

  it("says so when it is given the log entry in place of a bundle, and changes nothing", async () => {
    const store = await open();
    await store.put(note(1));
    await store.restoreSnapshot(await store.exportSnapshot());
    const entry = (await restores(store)).at(-1)!;
    await expect(store.restoreSnapshot(entry.after as never)).rejects.toThrow(
      /whole snapshot bundle.*does not hold it: restore the bundle itself\. Nothing was restored\.$/u,
    );
    expect((await store.list()).map(({ content }) => content)).toEqual([note(1).content]);
    expect(await restores(store)).toHaveLength(1);
  });

  it("an entry of 1.9.0, with the whole bundle in it, is read, exported and erased", async () => {
    const source = await open();
    const { id } = await source.put(note(1));
    await source.put(note(2));
    const held = await source.exportSnapshot();
    await source.restoreSnapshot(held);
    const now = await source.exportSnapshot();
    const operations = now.operations.map((entry) =>
      entry.kind === "snapshot.restore"
        ? { ...entry, after: memorySnapshotBundleToJson(held) }
        : entry,
    );
    const store = await open();
    await store.restoreSnapshot(createMemorySnapshotBundle({ ...now, operations }), {
      replaceOperations: true,
    });
    expect(
      (await restores(store)).filter(
        ({ after }) => (after as { operations?: unknown }).operations !== undefined,
      ),
    ).toHaveLength(1);
    expect(JSON.stringify((await store.exportSnapshot()).operations)).toContain(note(1).content);
    expect(await verifiablyDeleteMemory(store, id, { actor: { userId: "admin" } })).toMatchObject({
      found: true,
      verified: true,
    });
    const log = JSON.stringify(await store.listOperations({ limit: 100 }));
    expect([log.includes(note(1).content), log.includes(note(2).content)]).toEqual([false, true]);
  });
});

it("the file of a store grows by the same amount with each restore", async () => {
  const file = await newFile(),
    store = new FileMemoryStore(file, { embedder: null, encryption: false }),
    sizes: number[] = [];
  for (let n = 0; n < 20; n += 1) await store.put(note(n));
  for (let round = 0; round < 6; round += 1) {
    await store.restoreSnapshot(await store.exportSnapshot());
    sizes.push((await stat(file)).size);
  }
  const growth = sizes.slice(1).map((size, i) => size - sizes[i]!);
  expect(Math.max(...growth)).toBeLessThan(growth[0]! * 1.1);
});
