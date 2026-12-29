import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { verifiablyDeleteMemory } from "../memory-deletion.js";
import { runMemoryStoreConformance, seedMemoryStoreExact } from "../memory-store-conformance.js";
import type { MemoryStore } from "../stores/memory.js";
import { createForgeEmbedder } from "../testing/forge-embedder.js";
import { TrajectDbFile } from "../trajectdb/file.js";
import { filesWith, TEST_KEY } from "../trajectdb/file.test-support.js";
import type { MemoryRecord } from "../types.js";
import { TrajectDbMemoryStore, type TrajectDbStoreOptions } from "./memory-trajectdb.js";

const EMBEDDER = createForgeEmbedder(32);
const KEY = { encryption: { key: TEST_KEY } };
const PLAIN = { ...KEY, embedder: null, lexical: null } as const;
const NOTE = { scope: "user" as const, ownerId: "ada", tags: [], importance: 0.5 };
const ASK = { scopes: ["user" as const], ownerId: "ada" };

let scratch: string;
let folder: string;
let warnings: string[];
beforeEach(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "omega-trajectdb-store-"));
  folder = path.join(scratch, "library.tedge");
  warnings = [];
  vi.stubEnv("OMEGA_MEMORY_FILE_KEY", undefined);
  vi.spyOn(process, "emitWarning").mockImplementation((message: string | Error) => {
    warnings.push(String(message));
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(scratch, { recursive: true, force: true });
});

const open = (options: TrajectDbStoreOptions = PLAIN) => TrajectDbMemoryStore.open(folder, options);
const withVectors = () => open({ ...KEY, embedder: EMBEDDER });
const contents = async (store: MemoryStore) => (await store.list()).map(({ content }) => content);
const rowsNow = async () => (await TrajectDbFile.open(folder, { key: TEST_KEY })).rows;
/** Which of these records have a vector to answer with. */
const served = async (store: TrajectDbMemoryStore, ...records: MemoryRecord[]) =>
  (
    await store.vectorSearch({
      text: "what",
      scopes: ["user"],
      recordIds: records.map(({ id }) => id),
    })
  )?.matches.map(({ id }) => id);

describe("TrajectDbMemoryStore", () => {
  it.each(["single-org", "multi-tenant"] as const)(
    "meets the full conformance bar, %s: every leg answers as the in-memory store does",
    async (tenancy) => {
      const folders = new Map<MemoryStore, string>();
      const report = await runMemoryStoreConformance(
        {
          name: "trajectdb",
          legs: "options",
          create: async (legs, bundle) => {
            const own = path.join(scratch, `kit-${folders.size}.tedge`);
            const store = await TrajectDbMemoryStore.open(own, { ...legs, ...KEY });
            folders.set(store, own);
            await seedMemoryStoreExact(store, bundle);
            await store.indexVectors();
            return store;
          },
          // Not through the store: another program changes the row of one vector.
          perturbStoredVector: async (store, id) => {
            const file = await TrajectDbFile.open(folders.get(store) as string, { key: TEST_KEY });
            const row = JSON.stringify(["vector", id, EMBEDDER.id]);
            const [of, text] = JSON.parse(file.rows.get(row) as string) as [string, string];
            const numbers = Buffer.from(text, "base64");
            numbers.writeDoubleLE(numbers.readDoubleLE(0) + 1e-9, 0);
            await file.put([[row, JSON.stringify([of, numbers.toString("base64")])]]);
            return true;
          },
          dispose: (store) => (store as TrajectDbMemoryStore).close(),
        },
        { embedder: EMBEDDER, graph: true, lexical: true, tenancy },
      );
      expect(report.reasons).toEqual([]);
      expect(report.verdict).toBe("PASS");
      expect(report.legsMode).toBe("full");
      expect(report.arms).toHaveLength(15);
      expect(report.arms.filter((arm) => !arm.ok)).toEqual([]);
      expect(report.arms.find((arm) => arm.arm === "F-stored-perturb")?.identical).toBe(false);
      expect(report.canaryFired).toBe(true);
      for (const name of ["REAL", "CLAMP"])
        expect(report.worlds.find(({ world }) => world === name)?.leaks).toBe(0);
    },
    120_000,
  );

  it("gives a record back exactly as it was, in the order in which they came, after a new start too", async () => {
    const store = await open();
    const odd = `it's "q" \\ back\nnew\t\u0000 ü \u2028 \ud83d\ude00 \ud800 漢字 ?{}; DROP -- /*`;
    const given = [
      // The order of its fields is not the usual one.
      { content: odd, id: "z", scope: "agent", importance: 0.12345678901234568, agentId: "a" },
      { content: "second", id: "o'x\\y\ud800", scope: "agent", importance: 0.7, agentId: "a" },
      { content: "third", id: "a", scope: "agent", importance: 1e-9, agentId: "a" },
    ].map(
      (record) =>
        ({
          ...record,
          createdAt: "2026-08-08T00:00:00.000Z",
          updatedAt: "2026-08-08T00:00:00.000Z",
          tags: ["b", "a"],
        }) as MemoryRecord,
    );
    for (const record of given) await store.putExact(record);
    expect(JSON.stringify(await store.list())).toBe(JSON.stringify(given));
    await store.close();
    await expect(store.list()).rejects.toThrow("closed");
    const again = await open();
    expect(JSON.stringify(await again.list())).toBe(JSON.stringify(given));
    const changed = { ...given[1], content: "second, changed" } as MemoryRecord;
    await again.putExact(changed);
    expect(await contents(await open())).toEqual([odd, "second, changed", "third"]);
    const files = await readdir(folder);
    await again.putExact(changed); // nothing to save
    expect(await readdir(folder)).toEqual(files);
  });

  it("makes no file before the first save, and says what is wrong with an option", async () => {
    const store = await TrajectDbMemoryStore.open(folder);
    expect(await store.list()).toEqual([]);
    expect(await store.delete("nothing")).toBe(false);
    expect(await store.indexVectors()).toBe(0);
    expect(await readdir(scratch)).toEqual([]);
    const refused = (options: object) => TrajectDbMemoryStore.open(folder, options);
    await expect(refused({ encryption: false })).rejects.toThrow("always encrypted");
    await expect(refused({ tenancy: "hosted" })).rejects.toThrow(/single-org" or "multi-tenant/);
    for (const none of ["", undefined as never])
      await expect(TrajectDbMemoryStore.open(none)).rejects.toThrow("needs a path");
    await expect(TrajectDbMemoryStore.open(":memory:")).rejects.toThrow("InMemoryMemoryStore");
    const file = path.join(scratch, "memory.db");
    await writeFile(file, "of another store");
    await expect(TrajectDbMemoryStore.open(file)).rejects.toThrow(/is a folder, .* not changed/);
    expect(await readFile(file, "utf8")).toBe("of another store");
    const short = await open({ ...PLAIN, encryption: { key: "short" } });
    await expect(short.put({ ...NOTE, content: "x" })).rejects.toMatchObject({
      code: "key_invalid",
    });
  });

  it("makes a key beside the folder, shows no text in its files, and opens with that key only", async () => {
    const store = await TrajectDbMemoryStore.open(folder, { embedder: EMBEDDER });
    const { id } = await store.put({ ...NOTE, content: "the client codename is PELICAN-7741" });
    await store.indexVectors();
    expect((await readdir(scratch)).sort()).toEqual(["library.tedge", "library.tedge.key"]);
    for (const name of await readdir(folder)) {
      const bytes = await readFile(path.join(folder, name));
      for (const text of ["PELICAN-7741", id, "ada"]) expect(bytes.includes(text)).toBe(false);
    }
    await expect(open()).rejects.toMatchObject({ code: "key_mismatch" });
    const key = { keyFile: `${folder}.key` };
    expect(await contents(await open({ ...PLAIN, encryption: key }))).toHaveLength(1);
  });

  it("gives every record a place of its own when several programs save at once, and each sees all", async () => {
    const stores = await Promise.all([0, 1, 2, 3].map(() => open()));
    await Promise.all(
      stores.map(async (store, who) => {
        for (let n = 0; n < 15; n += 1) await store.put({ ...NOTE, content: `${who} ${n}` });
      }),
    );
    const seen = await Promise.all(stores.map(contents));
    expect(new Set(seen[0]).size).toBe(60);
    for (const one of seen) expect(one).toEqual(seen[0]);
    for (const who of [0, 1, 2, 3])
      expect(seen[0]?.filter((text) => text.startsWith(`${who} `))).toEqual(
        Array.from({ length: 15 }, (_, n) => `${who} ${n}`),
      );
    const rows = [...(await TrajectDbFile.open(folder, { key: TEST_KEY })).rows.values()];
    expect(new Set(rows.map((row) => Number.parseInt(row.slice(1), 10))).size).toBe(60);
    const [first, , , last] = stores as [TrajectDbMemoryStore, unknown, unknown, MemoryStore];
    const [record] = await first.list();
    expect(await first.delete(record!.id)).toBe(true);
    expect(await last.delete(record!.id)).toBe(false);
    expect(await contents(last)).toEqual(seen[0]?.slice(1));
    const [next] = await first.list();
    const answers = await Promise.all(stores.map((store) => store.delete(next!.id)));
    expect(answers.filter((deleted) => deleted)).toHaveLength(1); // one of them deleted it
  }, 60_000);

  describe("its saved vectors", () => {
    it("are embedded once, and are there after a new start", async () => {
      const embed = vi.fn(EMBEDDER.embed);
      const embedder = { id: "forge", embed };
      const store = await open({ ...KEY, embedder });
      const audit = await store.put({ ...NOTE, content: "supplier audit in May" });
      const lunch = await store.put({ ...NOTE, content: "lunch at noon" });
      expect(await served(store, audit)).toEqual([]);
      expect(await store.indexVectors()).toBe(2);
      expect(await store.indexVectors()).toBe(0);
      await store.close();
      const again = await open({ ...KEY, embedder });
      expect(await again.indexVectors()).toBe(0);
      expect(await served(again, audit, lunch)).toEqual([audit.id, lunch.id]);
      const texts = embed.mock.calls.filter(([, kind]) => kind === "document");
      expect(texts.map(([text]) => text)).toEqual(["supplier audit in May", "lunch at noon"]);
      const asked = await again.vectorSearch({
        text: "what",
        scopes: ["user"],
        recordIds: [audit.id],
      });
      const direct = await EMBEDDER.embed("supplier audit in May", "document");
      expect(asked?.matches[0]?.vector).toEqual(direct); // every number to its last bit
    });

    it("are not used for a record with a new text, and stay when only something else changed", async () => {
      const [store, other] = [await withVectors(), await withVectors()];
      const record = await store.put({ ...NOTE, content: "supplier audit in May" });
      await store.indexVectors();
      await other.putExact({ ...record, importance: 0.9 });
      expect(await served(store, record)).toEqual([record.id]);
      await other.putExact({ ...record, content: "supplier audit in June" });
      expect(await served(store, record)).toEqual([]);
      expect(await store.indexVectors()).toBe(1);
      expect(await served(store, record)).toEqual([record.id]);
    });

    it("are not used by another embedder", async () => {
      const store = await withVectors();
      const record = await store.put({ ...NOTE, content: "supplier audit" });
      await store.indexVectors();
      const other = await open({ ...KEY, embedder: { ...createForgeEmbedder(32), id: "other" } });
      expect(await served(other, record)).toEqual([]);
      expect(await other.indexVectors()).toBe(1);
      expect(await served(other, record)).toEqual([record.id]);
      expect(await store.indexVectors()).toBe(0);
    });

    it("are not saved for a record that changed or was deleted while the embedder worked", async () => {
      const other = await open();
      let meanwhile = async () => {};
      const embedder = {
        id: "slow",
        embed: async (text: string) => {
          await meanwhile();
          return EMBEDDER.embed(text);
        },
      };
      const store = await open({ ...KEY, embedder });
      const [stays, changes, goes] = [
        await store.put({ ...NOTE, content: "stays" }),
        await store.put({ ...NOTE, content: "changes" }),
        await store.put({ ...NOTE, content: "goes" }),
      ];
      meanwhile = async () => {
        meanwhile = async () => {};
        await other.putExact({ ...changes, content: "changed" });
        await other.delete(goes.id);
      };
      expect(await store.indexVectors()).toBe(1);
      expect(await served(store, stays, changes, goes)).toEqual([stays.id]);
      expect(await filesWith(folder, goes.id)).toEqual([]);
      expect([...(await rowsNow()).keys()].filter((row) => row.includes("vector"))).toHaveLength(1);
    });

    it("go with the text they were made of when the record gets another one", async () => {
      const store = await withVectors();
      const other = await open({ ...KEY, embedder: { ...EMBEDDER, id: "other" } });
      const record = await store.put({ ...NOTE, content: "supplier audit" });
      const keep = await store.put({ ...NOTE, content: "lunch at noon" });
      for (const one of [store, other]) await one.indexVectors();
      const vectors = async () =>
        [...(await rowsNow())].filter(([row]) => row.includes("vector")).map(([, text]) => text);
      expect((await vectors()).filter((text) => text.length > 300)).toHaveLength(4);
      await store.putExact({ ...record, content: "a new text" });
      expect((await vectors()).filter((text) => text.length > 300)).toHaveLength(2);
      expect(await served(store, record, keep)).toEqual([keep.id]);
      for (const one of [store, other]) expect(await one.indexVectors()).toBe(1);
      expect(await served(other, record, keep)).toEqual([record.id, keep.id]);
    });

    it("are saved in parts: those of a part that was saved stay when a later one fails", async () => {
      const asked: string[] = [];
      let fails = true;
      const embed = async (text: string) => {
        if (fails && asked.length === 100) throw new Error("no answer");
        asked.push(text);
        return [text.length, 1];
      };
      const store = await open({ ...KEY, embedder: { id: "x", embed } });
      for (let n = 0; n < 130; n += 1) await store.put({ ...NOTE, content: `note ${n}` });
      await expect(store.indexVectors()).rejects.toThrow("no answer");
      fails = false;
      asked.length = 0;
      expect(await store.indexVectors()).toBe(70);
      expect(asked).toHaveLength(70);
      expect(await served(store, ...(await store.list()))).toHaveLength(130);
    });

    it("are not saved when the embedder failed and sent a stand-in", async () => {
      const embedMany = async (texts: readonly string[]) =>
        texts.map((text) => ({ vector: [1, 0], degraded: text === "bad" }));
      const store = await open({
        ...KEY,
        embedder: { id: "x", embed: async () => [1, 0], embedMany },
      });
      const good = await store.put({ ...NOTE, content: "good" });
      const bad = await store.put({ ...NOTE, content: "bad" });
      expect(await store.indexVectors()).toBe(1);
      expect(await served(store, good, bad)).toEqual([good.id]);
    });
  });

  describe("a deletion", () => {
    const SECRET = "the client codename is PELICAN-7741";

    it("leaves the text, the id and the vectors in no file, also not an earlier text", async () => {
      const store = await withVectors();
      const keep = await store.put({ ...NOTE, content: "keep this" });
      const gone = await store.put({ ...NOTE, content: SECRET });
      await store.indexVectors();
      await store.putExact({ ...gone, content: "a new text" });
      expect(await filesWith(folder, "PELICAN-7741")).toHaveLength(1); // the search finds it while it is there
      expect((await filesWith(folder, gone.id)).length).toBeGreaterThan(1);
      const receipt = await verifiablyDeleteMemory(store, gone.id);
      expect(receipt).toMatchObject({ found: true, deleted: true, verified: true });
      expect(await readdir(folder)).toHaveLength(1);
      for (const text of ["PELICAN-7741", "a new text", gone.id])
        expect(await filesWith(folder, text)).toEqual([]);
      expect(await served(store, keep, gone)).toEqual([keep.id]);
    });

    it("is not reported while a file with the text is left, and the next try removes that file", async () => {
      const store = await open();
      await store.put({ ...NOTE, content: "keep this" });
      const gone = await store.put({ ...NOTE, content: SECRET });
      const stuck = path.join(folder, `1.${"0".repeat(16)}.tmp`);
      await mkdir(stuck); // removing a file does not remove a folder, on any system
      const ada = { identity: { ownerId: "ada" } };
      await expect(store.delete(gone.id, ada)).rejects.toThrow();
      expect(await filesWithout(stuck)).not.toEqual([]);
      await expect((await open()).delete(gone.id, ada)).rejects.toThrow();
      await rm(stuck, { recursive: true });
      expect(await (await open()).delete(gone.id, ada)).toBe(false); // it was gone from the records, now from the disk
      expect(await filesWith(folder, "PELICAN-7741")).toEqual([]);
      expect(await readdir(folder)).toHaveLength(1);
      expect(await contents(store)).toEqual(["keep this"]);
    });
    describe("of several records", () => {
      /** Six records of ada and one of bob, with vectors, in one file. */
      const filled = async () => {
        const store = await withVectors();
        const ids: string[] = [];
        for (let n = 0; n < 6; n += 1)
          ids.push((await store.put({ ...NOTE, content: `${SECRET} ${n}` })).id);
        const bob = await store.put({ ...NOTE, ownerId: "bob", content: "keep this" });
        await store.indexVectors();
        await store.delete(ids[0]!);
        return { store, ids: ids.slice(1), bob, file: await numberOfFile() };
      };
      /** The number of the only file. It is one higher after each file that was written. */
      const numberOfFile = async () => {
        const files = await readdir(folder);
        expect(files).toHaveLength(1);
        return Number(files[0]);
      };
      const nothingLeft = async (ids: readonly string[]) => {
        for (const text of ["PELICAN-7741", ...ids])
          expect(await filesWith(folder, text)).toEqual([]);
      };

      it("writes one file for all, says which were there, and leaves nothing of them", async () => {
        const { store, ids, bob, file } = await filled();
        expect(await filesWith(folder, "PELICAN-7741")).toHaveLength(1);
        expect(await store.deleteMany([])).toEqual([]);
        expect(await store.deleteMany(["nothing"])).toEqual([]);
        expect(await numberOfFile()).toBe(file);
        expect(await store.deleteMany([ids[1]!, "nothing", ...ids])).toEqual([
          ids[1],
          ids[0],
          ...ids.slice(2),
        ]);
        expect(await numberOfFile()).toBe(file + 1);
        await nothingLeft(ids);
        expect(await served(store, bob)).toEqual([bob.id]);
        expect(await contents(await open())).toEqual(["keep this"]);
      });

      it("takes only those that the caller may delete", async () => {
        const { store, ids, bob } = await filled();
        const identity = { ownerId: "ada" };
        expect(await store.deleteMany([bob.id, ...ids], { identity })).toEqual(ids);
        expect(await store.deleteMany([bob.id], { identity })).toEqual([]);
        expect(await contents(store)).toEqual(["keep this"]);
        const shared = await open({ ...PLAIN, tenancy: "multi-tenant" });
        await expect(shared.deleteMany([bob.id])).rejects.toThrow("identity");
      });
    });

    /** The files with the secret, without the folder that a file search cannot read. */
    const filesWithout = async (stuck: string) => {
      await rm(stuck, { recursive: true });
      const found = await filesWith(folder, "PELICAN-7741");
      await mkdir(stuck);
      return found;
    };

    it("of a record that belongs to somebody else changes nothing", async () => {
      const store = await open({ ...PLAIN, tenancy: "multi-tenant" });
      const { id } = await store.put({ ...NOTE, orgId: "acme", content: SECRET });
      const files = await readdir(folder);
      const bob = { ownerId: "bob", orgId: "acme" };
      expect(await store.delete(id, { identity: bob })).toBe(false);
      await expect(store.delete(id)).rejects.toThrow("identity");
      await expect(store.search({ text: "client", ...ASK })).rejects.toThrow("orgId");
      expect(await store.list(undefined, { identity: bob })).toEqual([]);
      expect(await readdir(folder)).toEqual(files);
      expect(await store.delete(id, { identity: { ownerId: "ada", orgId: "acme" } })).toBe(true);
    });
  });
});
