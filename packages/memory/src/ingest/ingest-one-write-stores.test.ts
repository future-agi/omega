/** The one write of a document (ingest-one-write.test.ts) with a tenant view, with functions of the caller's own, and when a program is killed in the middle. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inAnotherProgram, killedAtEachStep } from "../killed-write.test-support.js";
import { createTenantScopedMemoryStore } from "../memory-tenant-scoped-store.js";
import { FileMemoryStore } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";
import { ingestDocumentIdOf, ingestMemoryDocument } from "./pipeline.js";

vi.setConfig({ testTimeout: 60_000 });

let dir = "";
let file = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omega-ingest-one-write-"));
  file = join(dir, "memory.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const binding = {
  scope: "workspace" as const,
  orgId: "org-a",
  workspaceId: "ws-a",
  ownerId: "user-a",
};
const text = (parts: number, word = "shelf"): string =>
  Array.from(
    { length: parts },
    (_, part) =>
      `Part ${String(part).padStart(3, "0")}: the ${word} ${part} holds ${part * 7} boxes. ${`Sentence of part ${part}. `.repeat(12)}`,
  ).join("\n\n");
const chunking = { targetTokens: 64, maxTokens: 96, overlapTokens: 0 };
const document = (body = text(12), id = "doc") => ({
  id,
  text: body,
  binding,
  provenance: { sourceUri: "file:///note.txt", channel: "upload", actor: "user-a" },
});
const onDisk = async () => new FileMemoryStore(file).list();
const writesOf = (store: FileMemoryStore): number =>
  (store as unknown as { publications: number }).publications;
const passages = (records: readonly MemoryRecord[], id = "doc") =>
  records
    .filter((record) => ingestDocumentIdOf(record) === id)
    .map((record) => (record.metadata?.ingest as { chunkIndex: number }).chunkIndex);
const upTo = (count: number) => Array.from({ length: count }, (_, at) => at);

describe("an upload into a memory file", () => {
  it("is one write, however many passages it has, and on disk in the document's order when it returns", async () => {
    for (const parts of [4, 40]) {
      const store = new FileMemoryStore(file);
      const receipt = await ingestMemoryDocument(document(text(parts), `doc-${parts}`), {
        store,
        chunking,
      });
      expect(receipt.recordIds.length).toBeGreaterThanOrEqual(parts);
      expect(writesOf(store)).toBe(1);
      const saved = await onDisk();
      expect(passages(saved, `doc-${parts}`)).toEqual(upTo(receipt.recordIds.length));
      expect(
        saved
          .filter((record) => ingestDocumentIdOf(record) === `doc-${parts}`)
          .map((record) => record.id),
      ).toEqual(receipt.recordIds);
    }
  });
  it("is one write in a store that joins what it already holds", async () => {
    const joins = new FileMemoryStore(join(dir, "joins.json"), { deduplicateOnPut: true });
    const same = "The same words stand here twice.";
    const receipt = await ingestMemoryDocument(document(`# One\n\n${same}\n\n# Two\n\n${same}`), {
      store: joins,
      chunking,
    });
    expect(writesOf(joins)).toBe(1);
    expect(receipt.chunkCount).toBe(2);
    const listed = await joins.list();
    expect(receipt.recordIds.every((id) => listed.some((record) => record.id === id))).toBe(true);
    expect(listed.length).toBe(new Set(receipt.recordIds).size);
  });
  it("saves nothing when one passage cannot be saved, and says why", async () => {
    const store = new FileMemoryStore(file);
    await store.put({ ...binding, content: "was there", tags: [], importance: 0.5 });
    const before = readFileSync(file, "utf8");
    const record = store as unknown as { recordOperation: (...given: unknown[]) => void };
    const real = record.recordOperation;
    vi.spyOn(record, "recordOperation").mockImplementation(function (
      this: unknown,
      ...given: unknown[]
    ) {
      if (JSON.stringify(given).includes("Part 007")) throw new Error("not this one");
      return real.apply(this, given);
    });
    await expect(ingestMemoryDocument(document(), { store, chunking })).rejects.toThrow(
      "not this one",
    );
    expect(readFileSync(file, "utf8")).toBe(before);
    expect((await store.list()).map((one) => one.content)).toEqual(["was there"]);
  });
  it("saves no passage twice when a write that two uploads share fails after it landed", async () => {
    const twice = (word: string) =>
      `# One\n\nThe ${word} stands here twice.\n\n# Two\n\nThe ${word} stands here twice.`;
    const savedWhen = async (fails: boolean) => {
      const at = join(dir, `${fails}.json`);
      const store = new FileMemoryStore(at);
      const inside = store as unknown as {
        flush: (...given: unknown[]) => Promise<void>;
        sharedPuts: { waiting: unknown[] };
      };
      const flush = inside.flush;
      vi.spyOn(inside, "flush").mockImplementationOnce(async (...given) => {
        await vi.waitFor(() => expect(inside.sharedPuts.waiting).toHaveLength(2));
        await flush.apply(store, given);
        if (fails) throw new Error("after the write");
      });
      const uploads = ["lamp", "chair"].map((word) =>
        ingestMemoryDocument(document(twice(word), word), { store, chunking }),
      );
      await Promise.all(uploads);
      const now = new FileMemoryStore(at);
      return [(await now.list()).length, (await now.listOperations()).map(({ kind }) => kind)];
    };
    expect(await savedWhen(true)).toEqual(await savedWhen(false));
  });
  it("loses nothing that another store object of the file saves at the same time", async () => {
    const [one, other, third] = [
      new FileMemoryStore(file),
      new FileMemoryStore(file),
      new FileMemoryStore(file),
    ];
    const [a, b] = await Promise.all([
      ingestMemoryDocument(document(text(20), "a"), { store: one, chunking }),
      ingestMemoryDocument(document(text(20, "drawer"), "b"), { store: other, chunking }),
      third.put({ ...binding, content: "a note", tags: [], importance: 0.5 }),
      one.put({ ...binding, content: "a second note", tags: [], importance: 0.5 }),
    ]);
    const saved = await onDisk();
    expect(passages(saved, "a")).toEqual(upTo(a.recordIds.length));
    expect(passages(saved, "b")).toEqual(upTo(b.recordIds.length));
    expect(saved.map((record) => record.content)).toEqual(
      expect.arrayContaining(["a note", "a second note"]),
    );
  });
});

describe("a store around the memory file", () => {
  it("sees every passage its own put is answered for, also when the first answer is the store's", async () => {
    const store = new FileMemoryStore(file);
    const own = store.put;
    const seen: unknown[] = [];
    const guard: typeof own = async (record, options) => {
      seen.push(record.content);
      return await own.call(store, record, options);
    };
    let asked = 0;
    Object.defineProperty(store, "put", {
      configurable: true,
      get: () => ((asked += 1) === 1 ? own : guard),
    });
    const receipt = await ingestMemoryDocument(document(), { store, chunking });
    expect(seen.length).toBe(receipt.recordIds.length - 1);
    expect(passages(await onDisk())).toEqual(upTo(receipt.recordIds.length));
  });
  it("still sees every passage in its own put", async () => {
    const store = new FileMemoryStore(file);
    const seen: unknown[] = [];
    const wrapped = new Proxy(store, {
      get(target, property) {
        if (property === "put")
          return async (record: Parameters<FileMemoryStore["put"]>[0]) => {
            seen.push(record.content);
            return target.put({ ...record, tags: [...record.tags, "seen"] });
          };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const receipt = await ingestMemoryDocument(document(), { store: wrapped, chunking });
    expect(seen.length).toBe(receipt.recordIds.length);
    expect((await onDisk()).every((record) => record.tags.includes("seen"))).toBe(true);
  });
  /** Each way to stand in front of the store's own `put`; `sees` is called for every record and may refuse it. */
  const guards = {
    "a Proxy around the function": (store: FileMemoryStore, sees: () => void) => {
      store.put = new Proxy(store.put, {
        apply(put, self, given) {
          sees();
          return Reflect.apply(put, self, given);
        },
      });
    },
    "a function with every property of the store's own": (
      store: FileMemoryStore,
      sees: () => void,
    ) => {
      const { put } = store;
      const own: typeof put = function (this: FileMemoryStore, ...given) {
        sees();
        return put.apply(this, given);
      };
      store.put = Object.defineProperties(own, Object.getOwnPropertyDescriptors(put));
    },
    "a spy": (store: FileMemoryStore, sees: () => void) => {
      const { put } = store;
      vi.spyOn(store, "put").mockImplementation(function (this: FileMemoryStore, ...given) {
        sees();
        return put.apply(this, given);
      });
    },
    "a spy on the class": (_store: FileMemoryStore, sees: () => void) => {
      const { put } = FileMemoryStore.prototype;
      vi.spyOn(FileMemoryStore.prototype, "put").mockImplementation(function (
        this: FileMemoryStore,
        ...given
      ) {
        sees();
        return put.apply(this, given);
      });
    },
  };
  it.each(Object.entries(guards))("sees every passage through %s", async (_name, guard) => {
    const { scope: _scope, ...identity } = binding;
    for (const viewed of [false, true]) {
      const own = new FileMemoryStore(file);
      const store = viewed ? createTenantScopedMemoryStore(own, identity) : own;
      let seen = 0;
      let limit = Number.POSITIVE_INFINITY;
      guard(own, () => {
        seen += 1;
        if (seen > limit) throw new Error("no more than that");
      });
      const receipt = await ingestMemoryDocument(document(), { store, chunking });
      expect(receipt.recordIds.length).toBeGreaterThan(5);
      expect(seen).toBe(receipt.recordIds.length);
      [seen, limit] = [0, 5];
      const next = document(text(12, "drawer"), "next");
      await expect(ingestMemoryDocument(next, { store, chunking })).rejects.toThrow(
        "no more than that",
      );
      expect(seen).toBe(6);
      expect(passages(await onDisk(), "next")).toEqual([]);
      vi.restoreAllMocks();
      rmSync(file);
    }
  });
  it("may count how often its put is asked for: once for each passage", async () => {
    const { scope: _scope, ...identity } = binding;
    for (const viewed of [false, true]) {
      let [asked, limit] = [0, Number.POSITIVE_INFINITY];
      const own = new Proxy(new FileMemoryStore(file), {
        get(target, property, self) {
          if (property === "put" && ++asked > limit) throw new Error("no more than that");
          return Reflect.get(target, property, self);
        },
      });
      const store = viewed ? createTenantScopedMemoryStore(own, identity) : own;
      asked = 0;
      const { recordIds } = await ingestMemoryDocument(document(), { store, chunking });
      expect(asked).toBe(recordIds.length);
      [asked, limit] = [0, 5];
      const next = document(text(12, "drawer"), "next");
      await expect(ingestMemoryDocument(next, { store, chunking })).rejects.toThrow(
        "no more than that",
      );
      expect(passages(await onDisk(), "next")).toEqual([]);
      rmSync(file);
    }
  });
  it("may count how often its delete is asked for when a document is replaced: once for each old passage", async () => {
    let [asked, limit] = [0, Number.POSITIVE_INFINITY];
    const store = new Proxy(new FileMemoryStore(file), {
      get(target, property, self) {
        if (property === "delete" && ++asked > limit) throw new Error("no more than that");
        return Reflect.get(target, property, self);
      },
    });
    const { recordIds } = await ingestMemoryDocument(document(), { store, chunking });
    [asked, limit] = [0, 5];
    const next = document(text(12, "drawer"));
    await expect(ingestMemoryDocument(next, { store, chunking })).rejects.toThrow(
      "no more than that",
    );
    const left = new Set((await onDisk()).map(({ id }) => id));
    expect(recordIds.filter((id) => left.has(id)).length).toBe(recordIds.length);
  });
  /** Stores whose `put` and `delete` are functions of the caller's own. */
  const ownFunctions = {
    "a store of the caller's own": (own: FileMemoryStore) => own,
    "a memory file": (own: FileMemoryStore) =>
      Object.assign(new FileMemoryStore(file), { put: own.put, delete: own.delete }),
    "a view of one tenant over such a file": (own: FileMemoryStore) => {
      const { scope: _scope, ...identity } = binding;
      return createTenantScopedMemoryStore(ownFunctions["a memory file"](own), identity);
    },
  };
  it.each(Object.entries(ownFunctions))(
    "may allow one put for each passage and one delete for each old one with functions of the caller's own: %s",
    async (_name, of) => {
      const files = new FileMemoryStore(file);
      const own = {
        list: () => files.list(),
        put: (...given: Parameters<FileMemoryStore["put"]>) => files.put(...given),
        delete: (...given: Parameters<FileMemoryStore["delete"]>) => files.delete(...given),
      } as unknown as FileMemoryStore;
      const left = { put: Number.POSITIVE_INFINITY, delete: 0 }; // a new document has nothing to erase
      const store = new Proxy(of(own), {
        get(target, property, self) {
          if ((property === "put" || property === "delete") && --left[property] < 0)
            throw new Error(`no more ${property}`);
          return Reflect.get(target, property, self);
        },
      });
      let before = await ingestMemoryDocument(document(), { store, chunking });
      expect(before.recordIds.length).toBeGreaterThan(5);
      left.delete = before.recordIds.length;
      before = await ingestMemoryDocument(document(text(12, "drawer")), { store, chunking });
      expect(left.delete).toBe(0);
      left.put = left.delete = before.recordIds.length;
      const after = await ingestMemoryDocument(document(text(12, "basket")), { store, chunking });
      expect(left).toEqual({ put: 0, delete: 0 });
      expect((await onDisk()).map(({ id }) => id)).toEqual(after.recordIds);
    },
  );
  it("may allow its put exactly once for each passage under a view, whose function it is, and its links stay when a document is replaced", async () => {
    const { scope: _scope, ...identity } = binding;
    for (const ownPut of [false, true]) {
      const files = new FileMemoryStore(file);
      if (ownPut) {
        const { put } = files;
        files.put = async (...given) => put.apply(files, given);
      }
      let left = Number.POSITIVE_INFINITY;
      const counted = new Proxy(files, {
        get(target, property, self) {
          if (property === "put" && --left < 0) throw new Error("no more put");
          return Reflect.get(target, property, self);
        },
      });
      const views = [
        createTenantScopedMemoryStore(counted, identity),
        createTenantScopedMemoryStore(createTenantScopedMemoryStore(counted, identity), identity),
      ];
      for (const [at, store] of views.entries()) {
        left = Number.POSITIVE_INFINITY;
        const first = await ingestMemoryDocument(document(text(12), `doc-${at}`), {
          store,
          chunking,
        });
        const [from, to] = first.recordIds;
        await files.createLink({ sourceId: from!, targetId: to!, kind: "about" });
        const links = await files.listLinks();
        left = first.recordIds.length;
        await ingestMemoryDocument(document(text(12, "drawer"), `doc-${at}`), { store, chunking });
        expect(left).toBe(0);
        expect(await files.listLinks()).toEqual(links);
      }
      const direct = await ingestMemoryDocument(document(), { store: files, chunking });
      const [from, to] = direct.recordIds;
      await files.createLink({ sourceId: from!, targetId: to!, kind: "about" });
      const links = await files.listLinks();
      await ingestMemoryDocument(document(text(12, "drawer")), { store: files, chunking });
      expect(await files.listLinks()).toEqual(links);
      expect((await files.list()).some(({ id }) => direct.recordIds.includes(id))).toBe(false);
      rmSync(file);
    }
  });
  it("that has no delete saves a new document once and answers its receipt", async () => {
    const records: MemoryRecord[] = [];
    const store = {
      list: async () => [...records],
      put: async (record: MemoryRecord) => {
        records.push({ ...record, id: `own-${records.length}` });
        return records.at(-1)!;
      },
    } as unknown as FileMemoryStore;
    const receipt = await ingestMemoryDocument(document(), { store, chunking });
    expect(receipt.recordIds.length).toBeGreaterThan(5);
    expect(receipt.recordIds).toEqual(records.map(({ id }) => id));
  });
  it("whose put answers nothing saves a new document once, and says why when it cannot", async () => {
    const contents: unknown[] = [];
    let room = Number.POSITIVE_INFINITY;
    const store = {
      list: async () => [],
      put: async (record: MemoryRecord) => {
        if (contents.length === room) throw new Error("the disk is full");
        contents.push(record.content);
      },
    } as unknown as FileMemoryStore;
    const options = { store, chunking };
    expect((await ingestMemoryDocument(document(), options)).recordIds).toEqual([]);
    const saved = contents.length;
    expect(saved).toBeGreaterThan(5);
    expect(new Set(contents).size).toBe(saved);
    room = saved + 2;
    await expect(ingestMemoryDocument(document(), options)).rejects.toThrow("the disk is full");
    // One record per statement needs the answers: it stops at the first one that is missing.
    [contents.length, room] = [0, Number.POSITIVE_INFINITY];
    await expect(
      ingestMemoryDocument(document(), { ...options, atomicRecords: true }),
    ).rejects.toThrow("reading 'id'");
    expect(contents).toHaveLength(1);
    // An answer that is null is a fault of the store, not a store without answers.
    const nulls = { list: async () => [], put: async () => null } as unknown as FileMemoryStore;
    await expect(ingestMemoryDocument(document(), { ...options, store: nulls })).rejects.toThrow(
      "reading 'id'",
    );
  });
  it("that can only be read still has a view of one tenant", async () => {
    const { scope: _scope, ...identity } = binding;
    const mine = await new FileMemoryStore(file).put({
      ...binding,
      content: "mine",
      tags: [],
      importance: 0.5,
    });
    const store = { list: async () => [mine] } as unknown as FileMemoryStore;
    expect(await createTenantScopedMemoryStore(store, identity).list()).toEqual([mine]);
  });
  it("of one tenant saves in one write as well, after it checked every passage", async () => {
    const store = new FileMemoryStore(file);
    const { scope: _scope, ...identity } = binding;
    const view = createTenantScopedMemoryStore(store, identity);
    const receipt = await ingestMemoryDocument(document(), { store: view, chunking });
    expect(writesOf(store)).toBe(1);
    expect((await view.list()).map((record) => record.id)).toEqual(receipt.recordIds);
    const foreign = { ...document(), binding: { ...binding, orgId: "org-b" } };
    await expect(ingestMemoryDocument(foreign, { store: view, chunking })).rejects.toMatchObject({
      code: "MEMORY_TENANT_SCOPE",
    });
    const other = (
      await store.put({
        ...binding,
        ownerId: "user-b",
        content: "theirs",
        tags: [],
        importance: 0.5,
      })
    ).id;
    await expect(
      ingestMemoryDocument(
        { ...document(), metadata: { supersedes: [other] } },
        { store: view, chunking },
      ),
    ).rejects.toMatchObject({ code: "MEMORY_TENANT_SCOPE" });
    expect(writesOf(store)).toBe(2);
  });
});

const source = `export * from "./src/stores/memory.ts"; export { ingestMemoryDocument } from "./src/ingest/pipeline.ts";`;

it("loses nothing that another program saves in the file at the same time, and takes nothing from it", {
  timeout: 60_000,
}, async () => {
  const store = new FileMemoryStore(file);
  await store.put({ ...binding, content: "was there", tags: [], importance: 0.5 });
  const notes = Array.from({ length: 15 }, (_, at) => ({
    ...binding,
    content: `note ${at}`,
    tags: [],
    importance: 0.5,
  }));
  const work = "for (const note of given) await store.put(note);";
  const uploads = async () => {
    const ids: string[] = [];
    for (let at = 0; at < 6; at += 1)
      ids.push(
        ...(
          await ingestMemoryDocument(document(text(12, `box${at}`), `doc-${at}`), {
            store,
            chunking,
          })
        ).recordIds,
      );
    return ids;
  };
  const [ids] = await Promise.all([uploads(), inAnotherProgram(dir, source, file, work, notes)]);
  const saved = await onDisk();
  expect(saved.map(({ content }) => content)).toEqual(
    expect.arrayContaining(["was there", ...notes.map(({ content }) => content)]),
  );
  expect(saved.map(({ id }) => id)).toEqual(expect.arrayContaining(ids));
  expect(saved).toHaveLength(1 + notes.length + ids.length);
});

it.skipIf(process.platform === "win32")(
  "killed at any step, an upload has left all of its passages in the file or none",
  { timeout: 300_000 },
  async () => {
    const store = new FileMemoryStore(join(dir, "start", "memory.json"));
    const kept = (await store.put({ ...binding, content: "was there", tags: [], importance: 0.5 }))
      .id;
    const { killed, whole } = await killedAtEachStep(
      dir,
      source,
      `await memory.ingestMemoryDocument(given, { store, chunking: ${JSON.stringify(chunking)} });`,
      document(),
      async (left) => {
        const saved = await new FileMemoryStore(left).list();
        expect(saved.map((record) => record.id)).toContain(kept);
        return passages(saved).length;
      },
    );
    expect(whole).toBeGreaterThan(5);
    expect(new Set(killed)).toEqual(new Set([0, whole])); // before and after the file was replaced, and nothing between
  },
);

it.skipIf(process.platform === "win32")(
  "killed at any step, a replace has left the old document whole or the new one, and the next upload leaves only its own",
  { timeout: 300_000 },
  async () => {
    const store = new FileMemoryStore(join(dir, "start", "memory.json"));
    const kept = (await store.put({ ...binding, content: "was there", tags: [], importance: 0.5 }))
      .id;
    const old = (await ingestMemoryDocument(document(), { store, chunking })).recordIds;
    const { killed, whole } = await killedAtEachStep(
      dir,
      source,
      `await memory.ingestMemoryDocument(given, { store, chunking: ${JSON.stringify(chunking)} });`,
      document(text(12, "drawer")),
      async (left) => {
        const files = new FileMemoryStore(left);
        const saved = (await files.list()).map(({ id }) => id);
        const [ofOld, ofNew] = [
          old.filter((id) => saved.includes(id)).length,
          saved.filter((id) => id !== kept && !old.includes(id)).length,
        ];
        const next = await ingestMemoryDocument(document(text(12, "basket")), {
          store: files,
          chunking,
        });
        const after = (await new FileMemoryStore(left).list()).map(({ id }) => id);
        expect(after).toEqual([kept, ...next.recordIds]);
        return `${ofOld} old, ${ofNew} new`;
      },
    );
    const all = old.length;
    expect(all).toBeGreaterThan(5);
    expect(whole).toBe(`0 old, ${all} new`);
    expect(new Set(killed)).toEqual(
      new Set([`${all} old, 0 new`, `${all} old, ${all} new`, `0 old, ${all} new`]),
    );
  },
);
