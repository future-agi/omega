/** The records of one erase leave the memory file in one write, with the receipts an erase one by one gives. */
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { asDreamWrite } from "./dreaming/dream-write.js";
import { ingestMemoryDocument } from "./ingest/pipeline.js";
import { inAnotherProgram, killedAtEachStep } from "./killed-write.test-support.js";
import {
  type MemoryDeletionReceipt,
  verifiablyDeleteMemories,
  verifiablyDeleteMemory,
} from "./memory-deletion.js";
import { FileSystemMediaVault, verifiablyEraseMultimodalMemory } from "./multimodal/vault.js";
import {
  eraseMemoryRecords,
  FileMemoryStore,
  MEMORY_TOMBSTONE_SIDECAR_SUFFIX,
  memoryChainReanchorVerifier,
  memoryOperationChain,
  verifyMemoryOperationChain,
} from "./index.js";
import { memoryEraseTogether } from "./stores/memory-shared-puts.js";

vi.setConfig({ testTimeout: 60_000 });

let dir = "";
let file = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omega-erase-one-write-"));
  file = join(dir, "memory.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const place = {
  scope: "workspace" as const,
  orgId: "org-a",
  workspaceId: "ws-a",
  ownerId: "user-a",
};
const about = (content: string, metadata = {}) => ({
  ...place,
  content,
  metadata,
  tags: ["note"],
  importance: 0.5,
});
const once = { verifyAttempts: 1 };
const writesOf = (store: FileMemoryStore): number =>
  (store as unknown as { publications: number }).publications;
const saved = async (store: FileMemoryStore, count: number, word = "shelf"): Promise<string[]> => {
  const records = Array.from({ length: count }, (_, at) =>
    about(`${word} ${at} holds ${at * 7} boxes`),
  );
  return (await Promise.all(records.map((record) => store.put(record)))).map(({ id }) => id);
};
/** The one write itself, without the receipts that follow it. */
const eraseTogether = (store: FileMemoryStore, ids: readonly string[]) =>
  memoryEraseTogether.get(store.delete)!(store, ids);
/** A store with a `delete` of its own: every record goes through it, one by one, as before. */
class OneByOne extends FileMemoryStore {
  readonly asked: string[] = [];
  override async delete(...given: Parameters<FileMemoryStore["delete"]>): Promise<boolean> {
    this.asked.push(given[0]);
    return super.delete(...given);
  }
}

/** The receipts without what differs between two stores in any case: the ids, the time, and the digest and the owner marks, which each store makes with its own key. */
function comparable(receipts: readonly MemoryDeletionReceipt[], ids: readonly string[]): unknown[] {
  return receipts.map((receipt) => ({
    ...receipt,
    recordId: ids.indexOf(receipt.recordId),
    deletedAt: "",
    cascadedLinkIds: receipt.cascadedLinkIds.length,
    ...(receipt.contentSha256 === undefined ? {} : { contentSha256: "" }),
    ...(receipt.ownerMark === undefined ? {} : { ownerMark: Object.keys(receipt.ownerMark) }),
  }));
}

describe("the erase of many records of a memory file", () => {
  it("is one write, however many there are, and nothing of them is left in the file", async () => {
    const store = new FileMemoryStore(file, { encryption: false });
    const kept = (await store.put(about("stays"))).id;
    const ids = await saved(store, 25);
    const before = writesOf(store);
    const receipts = await verifiablyDeleteMemories(store, ids, once);
    expect(writesOf(store) - before).toBe(1);
    expect(receipts.map((receipt) => receipt.recordId)).toEqual(ids);
    for (const receipt of receipts)
      expect(receipt).toMatchObject({
        found: true,
        deleted: true,
        verified: true,
        auditEntriesRedacted: 1,
        auditContentResidual: false,
      });
    expect(readFileSync(file, "utf8")).not.toContain("boxes");
    const again = new FileMemoryStore(file, { encryption: false });
    expect((await again.list()).map((record) => record.id)).toEqual([kept]);
    expect((await again.erasedIds()).toSorted()).toEqual(ids.toSorted());
  });
  it("is one write too where their files are erased with them", async () => {
    const store = new FileMemoryStore(file);
    const ids = await saved(store, 9);
    let before = writesOf(store);
    const vault = new FileSystemMediaVault(join(dir, "vault"));
    const erased = await verifiablyEraseMultimodalMemory(
      store,
      vault,
      place,
      [...ids, ids[0]!],
      once,
    );
    expect(writesOf(store) - before).toBe(1);
    expect(erased.allVerified).toBe(true);
    // An id that is given twice is gone at its second place.
    expect(erased.deletionReceipts.map((receipt) => receipt.found)).toEqual([
      ...ids.map(() => true),
      false,
    ]);
  });

  it("asks for the store's delete once for each record, for a guard that counts", async () => {
    let [asked, limit] = [0, Number.POSITIVE_INFINITY];
    const store = new Proxy(new FileMemoryStore(file), {
      get(target, property, self) {
        if (property === "delete" && ++asked > limit) throw new Error("no more than that");
        return Reflect.get(target, property, self);
      },
    });
    const vault = new FileSystemMediaVault(join(dir, "vault"));
    for (const erase of [
      (ids: string[]) => verifiablyDeleteMemories(store, ids, once),
      (ids: string[]) => verifiablyEraseMultimodalMemory(store, vault, place, ids, once),
    ]) {
      const [first, second] = [await saved(store, 9), await saved(store, 9, "crate")];
      const before = writesOf(store);
      [asked, limit] = [0, Number.POSITIVE_INFINITY];
      await erase(first);
      expect(writesOf(store) - before).toBe(1);
      expect(asked).toBe(first.length);
      [asked, limit] = [0, 5];
      await expect(erase(second)).rejects.toThrow("no more than that");
      limit = Number.POSITIVE_INFINITY;
      const left = new Set((await new FileMemoryStore(file).list()).map(({ id }) => id));
      expect(second.filter((id) => left.has(id))).toEqual(second); // it is asked before the write, so nothing is erased
      await erase(second);
    }
  });

  it("may allow one delete for each record and one deleteLink for each link, whoever's functions they are", async () => {
    for (const ownFunctions of [false, true]) {
      const files = new FileMemoryStore(file);
      const calls = { delete: 0, deleteLink: 0 };
      if (ownFunctions) {
        const { delete: erase, deleteLink } = files;
        files.delete = async (...given) => {
          calls.delete += 1;
          return erase.apply(files, given);
        };
        files.deleteLink = async (...given) => {
          calls.deleteLink += 1;
          return deleteLink.apply(files, given);
        };
      }
      const left: Record<string, number> = {};
      const store = new Proxy(files, {
        get(target, property, self) {
          const name = String(property);
          if (name in left && --left[name]! < 0) throw new Error(`no more ${name}`);
          return Reflect.get(target, property, self);
        },
      });
      const vault = new FileSystemMediaVault(join(dir, "vault"));
      for (const erase of [
        (ids: string[]) => verifiablyDeleteMemories(store, ids, once),
        async (ids: string[]) =>
          (await verifiablyEraseMultimodalMemory(store, vault, place, ids, once)).deletionReceipts,
      ]) {
        const ids = await saved(files, 6);
        for (const [from, to] of [
          [0, 1],
          [1, 2],
          [4, 0],
        ])
          await files.createLink({ sourceId: ids[from!]!, targetId: ids[to!]!, kind: "about" });
        Object.assign(calls, { delete: 0, deleteLink: 0 });
        Object.assign(left, { delete: 7, deleteLink: 3 }); // one of the ids is not there
        const receipts = await erase([...ids, "mem_not-there"]);
        expect(left).toEqual({ delete: 0, deleteLink: 0 });
        expect(receipts.map(({ verified }) => verified)).toEqual(receipts.map(() => true));
        expect(receipts.flatMap(({ cascadedLinkIds }) => cascadedLinkIds)).toHaveLength(3);
        if (ownFunctions) expect(calls).toEqual({ delete: 7, deleteLink: 3 });
        for (const name of Object.keys(left)) delete left[name];
      }
    }
  });

  it("calls the caller's own deleteLink also when the links could not be read at first", async () => {
    const store = new FileMemoryStore(file);
    const ids = await saved(store, 3);
    await store.createLink({ sourceId: ids[0]!, targetId: ids[1]!, kind: "about" });
    const cut = vi.spyOn(store, "deleteLink");
    vi.spyOn(store, "listLinks").mockRejectedValueOnce(new Error("busy"));
    const receipts = await verifiablyDeleteMemories(store, ids, once);
    expect(receipts.map(({ verified }) => verified)).toEqual([true, true, true]);
    expect(cut).toHaveBeenCalledTimes(1);
  });

  it("takes the records one by one where only deleteLink or redactMemoryOperations is the caller's own", async () => {
    for (const [name, liveAtEachCall] of [
      ["deleteLink", [3]], // before its record goes
      ["redactMemoryOperations", [2, 1, 0]], // after each record went
    ] as const) {
      const store = new FileMemoryStore(join(dir, name, "memory.json"));
      const ids = await saved(store, 3);
      await store.createLink({ sourceId: ids[0]!, targetId: ids[1]!, kind: "about" });
      const own = store[name] as (...given: unknown[]) => Promise<unknown>;
      const live: number[] = [];
      Object.assign(store, {
        [name]: async (...given: unknown[]) => {
          live.push((await store.list()).length);
          return await own.apply(store, given);
        },
      });
      const receipts = await verifiablyDeleteMemories(store, ids, once);
      expect(receipts.map(({ verified }) => verified)).toEqual([true, true, true]);
      expect(live).toEqual(liveAtEachCall);
    }
  });

  it("asks for the store's delete once for one record, and not at all for none", async () => {
    let left = Number.POSITIVE_INFINITY;
    const store = new Proxy(new FileMemoryStore(file), {
      get(target, property, self) {
        if (property === "delete" && --left < 0) throw new Error("no more than that");
        return Reflect.get(target, property, self);
      },
    });
    const vault = new FileSystemMediaVault(join(dir, "vault"));
    for (const erase of [
      (ids: string[]) => verifiablyDeleteMemories(store, ids, once),
      async (ids: string[]) =>
        (await verifiablyEraseMultimodalMemory(store, vault, place, ids, once)).deletionReceipts,
    ]) {
      left = 0;
      expect(await erase([])).toEqual([]);
      const ids = await saved(store, 1);
      left = 1;
      expect((await erase(ids)).map(({ verified }) => verified)).toEqual([true]);
    }
  });

  /** Records that have to do with one another in each of the ways an erase looks at, and some that do not. */
  const mixed = async (store: FileMemoryStore) => {
    const alone = await saved(store, 4);
    const text = "the red car is parked in lot four";
    const same = [
      await store.put(about(text)),
      await store.put(about(text)),
      await store.put(about(`${text}, says Ann`)),
    ];
    const source = await store.put(about("Ann likes green tea"));
    const fact = await store.put(
      about("likes tea", {
        fact: { sourceRecordIds: [source.id], relation: "likes", object: "tea" },
      }),
    );
    const linked = [
      await store.put(about("the north office")),
      await store.put(about("the south office")),
    ];
    await store.createLink({ sourceId: linked[0]!.id, targetId: linked[1]!.id, kind: "about" });
    const parked = await store.put(about("an old price list"));
    await store.tombstone(parked.id, { reason: "old" });
    const changed = await store.put(about("budget of the north region"));
    await store.update(changed.id, { content: "budget of the west region" });
    const now = await store.put(about("budget of the north region"));
    const outside = [
      await store.put(about("delivery moves to monday")),
      await store.put(about("delivery moves to monday")),
    ];
    return [
      ...[...alone, ...same.map(({ id }) => id), source.id, fact.id, ...linked.map(({ id }) => id)],
      ...[parked.id, changed.id, now.id, outside[0]!.id, "mem_not-there", alone[0]!],
    ];
  };
  /**
   * What the receipts of {@link mixed} say in one write where an erase one by one says something else. All records are gone when the first receipt is
   * verified, so a receipt cannot say that a later record of the set still holds the text, or that an earlier one took this one with it.
   */
  const inOneWrite = (oneByOne: readonly unknown[]): unknown[] => {
    const receipts = oneByOne as readonly Partial<MemoryDeletionReceipt>[];
    const alike = {
      verified: true,
      setErase: true,
      auditContentResidual: false,
      auditVerificationReason: undefined,
    };
    const instead: Record<number, object> = {
      4: alike, // a file that is not sealed has no key for the second look, so one by one these two are not verified
      5: alike,
      8: { ...receipts[7], recordId: 8 }, // the fact drawn from record 7 is erased as itself, not as a part of 7
    };
    return receipts.map((receipt, at) => ({ ...receipt, ...instead[at] }));
  };
  it.each([true, false])(
    "gives the receipts an erase one by one gives, sealed: %s",
    async (sealed) => {
      const options = sealed ? {} : { encryption: false as const };
      const seen: unknown[] = [];
      const writes: number[] = [];
      for (const store of [
        new OneByOne(join(dir, "a", "memory.json"), options),
        new FileMemoryStore(file, options),
      ]) {
        const ids = await mixed(store);
        const before = writesOf(store);
        const receipts = await verifiablyDeleteMemories(store, ids, once);
        writes.push(writesOf(store) - before);
        seen.push(comparable(receipts, ids));
        if (store instanceof OneByOne) for (const id of ids) expect(store.asked).toContain(id);
      }
      expect(seen[1]).toEqual(inOneWrite(seen[0] as unknown[]));
      expect(writes[1]).toBeLessThan(writes[0]!);
    },
  );
  it("loses nothing another store object of the file saves at the same time, and each record is erased once", async () => {
    const [one, two, other] = [
      new FileMemoryStore(file),
      new FileMemoryStore(file),
      new FileMemoryStore(file),
    ];
    const ids = await saved(one, 12);
    const [first, second, added] = await Promise.all([
      verifiablyDeleteMemories(one, ids, once),
      verifiablyDeleteMemories(two, ids, once),
      saved(other, 5, "crate"),
    ]);
    ids.forEach((_, at) =>
      expect([first[at]!.deleted, second[at]!.deleted].filter(Boolean)).toHaveLength(1),
    );
    for (const receipt of [...first, ...second]) expect(receipt.verified).toBe(true);
    expect((await new FileMemoryStore(file).list()).map(({ id }) => id).toSorted()).toEqual(
      added.toSorted(),
    );
  });
  it("asks a Proxy around the store's delete about each of them, also when a document is added again", async () => {
    const store = new FileMemoryStore(file);
    const ids = await saved(store, 6);
    const held = new Set([ids[3]]);
    store.delete = new Proxy(store.delete, {
      apply(erase, self, given) {
        if (held.has(given[0])) throw new Error("this one is on hold");
        return Reflect.apply(erase, self, given);
      },
    });
    await expect(verifiablyDeleteMemories(store, ids, once)).rejects.toThrow("this one is on hold");
    const vault = new FileSystemMediaVault(join(dir, "vault"));
    await expect(verifiablyEraseMultimodalMemory(store, vault, place, ids, once)).rejects.toThrow(
      "this one is on hold",
    );
    expect((await new FileMemoryStore(file).list()).map(({ id }) => id)).toEqual(ids.slice(3));

    const document = (word: string) => ({
      id: "doc",
      text: `The ${word} is here.`,
      binding: place,
      provenance: { sourceUri: "file:///note.txt", channel: "upload", actor: "user-a" },
    });
    const [first] = (await ingestMemoryDocument(document("shelf"), { store })).recordIds;
    held.add(first);
    await expect(ingestMemoryDocument(document("crate"), { store })).rejects.toThrow(
      "this one is on hold",
    );
    expect((await new FileMemoryStore(file).list()).map(({ id }) => id)).toContain(first);
  });
  it("is one call of the store's delete for each where a test spies on it", async () => {
    for (const on of ["the store", "the class"]) {
      const store = new FileMemoryStore(file);
      const ids = await saved(store, 6);
      const spy = vi.spyOn(on === "the store" ? store : FileMemoryStore.prototype, "delete");
      const receipts = await verifiablyDeleteMemories(store, ids, once);
      expect(receipts.every(({ verified }) => verified)).toBe(true);
      expect(spy.mock.calls.map(([id]) => id)).toEqual(ids);
      spy.mockRestore();
    }
  });
  it("changes nothing when the write fails, and says why", async () => {
    const store = new FileMemoryStore(file);
    const ids = await saved(store, 6);
    const before = readFileSync(file, "utf8");
    const { cipher } = store as unknown as { cipher: { seal: (text: string) => Promise<string> } };
    vi.spyOn(cipher, "seal").mockRejectedValueOnce(new Error("the disk is full"));
    await expect(verifiablyDeleteMemories(store, ids, once)).rejects.toThrow("the disk is full");
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(await store.list()).toHaveLength(6);
    expect(
      (await verifiablyDeleteMemories(store, ids, once)).every((receipt) => receipt.verified),
    ).toBe(true);
  });
  it("vouches for none of them where the file has a second name, which still holds them all", async () => {
    const seen: (readonly MemoryDeletionReceipt[])[] = [];
    for (const store of [new OneByOne(join(dir, "a", "memory.json")), new FileMemoryStore(file)]) {
      const ids = await saved(store, 3);
      linkSync(store.filePath, `${store.filePath}.second-name`);
      const vault = new FileSystemMediaVault(join(dir, "vault"));
      const erased = await verifiablyEraseMultimodalMemory(store, vault, place, ids, once);
      expect(erased.allVerified).toBe(false);
      expect(await store.list()).toEqual([]);
      seen.push(erased.deletionReceipts);
    }
    const linked = { verified: false, physicalResidualReason: "hardlinked_store_file" };
    // One by one only the first write leaves the second name behind, so only its receipt says so.
    expect(seen[0]![0]).toMatchObject(linked);
    expect(seen[1]).toEqual(seen[1]!.map(() => expect.objectContaining(linked)));
  });
  it("leaves a log that still verifies against a head recorded before it", async () => {
    const store = new FileMemoryStore(file);
    const ids = await saved(store, 7);
    const chain = memoryOperationChain(await store.listOperations());
    await verifiablyDeleteMemories(store, ids, once);
    const now = new FileMemoryStore(file);
    const reanchor = await memoryChainReanchorVerifier(now);
    expect(
      verifyMemoryOperationChain(await now.listOperations(), chain, { prefix: true, reanchor }),
    ).toMatchObject({ ok: true, reanchor: "keyed" });
  });
  it("leaves an id that has no record to the erase of that id", async () => {
    const store = new FileMemoryStore(file);
    const ids = await saved(store, 2);
    expect(await eraseTogether(store, [...ids, "mem_not-there"])).toEqual(new Set(ids));
    expect((await store.erasedIds()).toSorted()).toEqual(ids.toSorted());
  });
  it("takes them out of the read log as soon as they are gone", async () => {
    const store = new FileMemoryStore(file, { encryption: false });
    const ids = await saved(store, 2);
    await store.get(ids[1]!);
    expect(readFileSync(`${file}.reads.jsonl`, "utf8")).toContain(ids[1]);
    expect(await eraseTogether(store, ids)).toEqual(new Set(ids));
    expect(readFileSync(`${file}.reads.jsonl`, "utf8")).not.toContain(ids[1]);
  });
  it("leaves no text in the folder where an old parked copy of one of them is back", async () => {
    const store = new FileMemoryStore(file, { encryption: false });
    const ids = await saved(store, 4);
    const [parkedFile, old] = [`${file}${MEMORY_TOMBSTONE_SIDECAR_SUFFIX}`, join(dir, "old")];
    await store.tombstone(ids[0]!, { reason: "old" });
    copyFileSync(parkedFile, old);
    await store.restore(ids[0]!);
    renameSync(old, parkedFile); // the record is live, with an older parked copy beside it
    expect(readFileSync(parkedFile, "utf8")).toContain("boxes");
    const receipts = await verifiablyDeleteMemories(store, ids, once);
    expect(receipts.map(({ verified }) => verified)).toEqual(ids.map(() => true));
    for (const name of readdirSync(dir))
      expect(readFileSync(join(dir, name), "utf8")).not.toContain("boxes");
  });
  it("without receipts goes through a delete of the caller's own too, and leaves no old parked copy", async () => {
    const own = new OneByOne(join(dir, "own", "memory.json"));
    const ofOwn = await saved(own, 3);
    expect(await eraseMemoryRecords(own, ofOwn)).toEqual(ofOwn);
    expect(own.asked).toEqual(ofOwn);

    const store = new FileMemoryStore(file, { encryption: false });
    const ids = await saved(store, 3);
    const spy = vi.spyOn(FileMemoryStore.prototype, "delete");
    expect(await eraseMemoryRecords(store, [ids[2]!])).toEqual([ids[2]]);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    const [parkedFile, old] = [`${file}${MEMORY_TOMBSTONE_SIDECAR_SUFFIX}`, join(dir, "old")];
    await store.tombstone(ids[0]!, { reason: "old" });
    copyFileSync(parkedFile, old);
    await store.restore(ids[0]!);
    renameSync(old, parkedFile);
    expect(await eraseMemoryRecords(store, ids.slice(0, 2))).toEqual(ids.slice(0, 2));
    for (const name of [file, parkedFile])
      if (existsSync(name)) expect(readFileSync(name, "utf8")).not.toContain("boxes");
  });
  it("without receipts takes out of the read log what an earlier erase was killed before it did", async () => {
    const reads = { encryption: false, readLog: true } as const;
    const store = new FileMemoryStore(file, reads);
    const ids = await saved(store, 3);
    await store.get(ids[0]!);
    const readLog = `${file}.reads.jsonl`;
    const before = readFileSync(readLog, "utf8");
    expect(before).toContain(ids[0]);
    await store.delete(ids[0]!, { redactContent: true });
    writeFileSync(readLog, before);
    expect(await eraseMemoryRecords(new FileMemoryStore(file, reads), ids.slice(1))).toEqual(
      ids.slice(1),
    );
    expect(readFileSync(readLog, "utf8")).not.toContain(ids[0]);
  });
  it("leaves a record that is not as the running dream saw it", async () => {
    const store = new FileMemoryStore(file);
    const ids = await saved(store, 3);
    const dream = { change: (_kind: string, now?: { id: string }) => now?.id !== ids[1] };
    expect(await asDreamWrite(dream, () => eraseTogether(store, ids))).toEqual(
      new Set([ids[0], ids[2]]),
    );
    expect((await store.list()).map(({ id }) => id)).toEqual([ids[1]]);
  });
  it("reads the file again for each receipt", async () => {
    const store = new FileMemoryStore(file, { encryption: false });
    const ids = await saved(store, 4);
    const third = [...ids].sort()[2]!; // the receipts are made in the order of the ids
    let asked = 0;
    // Once two receipts are given, the third record's text is back in the file, in a place that only the check of the file looks at.
    const now = () => {
      asked += 1;
      if (asked === 2) {
        const at = ids.indexOf(third);
        const left = { memoryId: third, content: `shelf ${at} holds ${at * 7} boxes` };
        writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), left }));
      }
      return new Date().toISOString();
    };
    const receipts = await verifiablyDeleteMemories(store, ids, { ...once, now });
    expect(receipts.map(({ verified }) => verified)).toEqual(ids.map((id) => id !== third));
  });
  it("calls the caller's own delete for each record it is answered for, also when the first answer is the store's", async () => {
    const store = new FileMemoryStore(file);
    const ids = await saved(store, 3);
    const own = store.delete;
    const seen: string[] = [];
    const guard: typeof own = async (id, options) => {
      seen.push(id);
      return await own.call(store, id, options);
    };
    let asked = 0;
    Object.defineProperty(store, "delete", {
      configurable: true,
      get: () => ((asked += 1) === 1 ? own : guard),
    });
    const receipts = await verifiablyDeleteMemories(store, ids, once);
    expect(receipts.map(({ verified }) => verified)).toEqual([true, true, true]);
    expect(seen).toEqual(ids.slice(1));
  });
  it("vouches for an id that a plain delete removed before, once its text is gone", async () => {
    const store = new FileMemoryStore(file, { encryption: false });
    const ids = await saved(store, 3);
    await store.delete(ids[0]!);
    expect(readFileSync(file, "utf8")).toContain("shelf 0 holds");
    const receipts = await verifiablyDeleteMemories(store, ids, once);
    expect(receipts.map(({ verified }) => verified)).toEqual([true, true, true]);
    expect(readFileSync(file, "utf8")).not.toContain("shelf 0 holds");
  });
  it("vouches for an id that was erased while another record held its text, once that one is gone too", async () => {
    const store = new FileMemoryStore(file);
    const text = "the red car is in lot four";
    const ids: string[] = [];
    for (const content of [text, text, "ann drinks green tea"])
      ids.push((await store.put(about(content))).id);
    expect((await verifiablyDeleteMemory(store, ids[0]!, once)).verified).toBe(false);
    const receipts = await verifiablyDeleteMemories(store, ids, once);
    expect(receipts.map(({ verified }) => verified)).toEqual([true, true, true]);
    const now = new FileMemoryStore(file);
    expect(JSON.stringify([await now.list(), await now.listOperations()])).not.toContain(text);
  });
  it("of a store that has no delete is nothing when nothing is asked", async () => {
    const store = { list: async () => [] } as unknown as FileMemoryStore;
    const vault = new FileSystemMediaVault(join(dir, "vault"));
    expect(await verifiablyDeleteMemories(store, [])).toEqual([]);
    const erased = await verifiablyEraseMultimodalMemory(store, vault, place, []);
    expect(erased.deletionReceipts).toEqual([]);
  });
  it("does not say verified when one of them is back in the file at the check", async () => {
    const store = new FileMemoryStore(file, { encryption: false });
    const ids = await saved(store, 3);
    const old = readFileSync(file, "utf8");
    const { readLog } = store as unknown as {
      readLog: { erase: (ids: ReadonlySet<string>) => Promise<unknown> };
    };
    const real = readLog.erase.bind(readLog);
    // Between the erase and its check another program puts the old file back.
    vi.spyOn(readLog, "erase").mockImplementation(async (gone) => {
      writeFileSync(`${file}.old`, old);
      renameSync(`${file}.old`, file);
      return real(gone);
    });
    const receipts = await verifiablyDeleteMemories(store, ids, once);
    for (const receipt of receipts) {
      expect(receipt.verified).toBe(false);
      expect(receipt.physicalResidualReasons).toContain("document_identity_changed");
    }
    expect(
      (
        await verifiablyDeleteMemory(
          new FileMemoryStore(file, { encryption: false }),
          ids[0]!,
          once,
        )
      ).found,
    ).toBe(true);
  });
});

const source = `export * from "./src/stores/memory.ts"; export { verifiablyDeleteMemories } from "./src/memory-deletion.ts";`;

it("loses nothing that another program saves in the file at the same time, and erases what both ask for once", {
  timeout: 60_000,
}, async () => {
  const store = new FileMemoryStore(file);
  const mine = [
    await saved(store, 8),
    await saved(store, 8, "crate"),
    await saved(store, 8, "sack"),
  ];
  const notes = Array.from({ length: 12 }, (_, at) => about(`note ${at}`));
  const work =
    "for (const note of given.notes) await store.put(note); await memory.verifiablyDeleteMemories(store, given.ids);";
  const erase = async () => {
    const receipts: MemoryDeletionReceipt[] = [];
    for (const ids of mine) receipts.push(...(await verifiablyDeleteMemories(store, ids, once)));
    return receipts;
  };
  const [receipts] = await Promise.all([
    erase(),
    inAnotherProgram(dir, source, file, work, { notes, ids: mine[2] }),
  ]);
  expect(receipts).toHaveLength(24);
  // The other program wrote just before this one, or had its temporary file there at the check: the receipt then does not vouch for the file, as in an
  // erase one by one.
  for (const { verified, physicalResidualReasons } of receipts)
    if (!verified)
      for (const reason of physicalResidualReasons ?? ["none"])
        expect(["document_identity_changed", "store_temp_present"]).toContain(reason);
  const now = new FileMemoryStore(file);
  expect((await now.list()).map(({ content }) => content).toSorted()).toEqual(
    notes.map(({ content }) => content).toSorted(),
  );
  expect((await now.erasedIds()).toSorted()).toEqual(mine.flat().toSorted());
});

it.skipIf(process.platform === "win32")(
  "killed at any step, an erase has left all of its records in the file or none",
  { timeout: 300_000 },
  async () => {
    const store = new FileMemoryStore(join(dir, "start", "memory.json"));
    const ids = await saved(store, 3);
    const kept = (await store.put(about("stays"))).id;
    const { killed, whole } = await killedAtEachStep(
      dir,
      source,
      "await memory.verifiablyDeleteMemories(store, given, { verifyAttempts: 1 });",
      ids,
      async (left) => {
        const now = new FileMemoryStore(left);
        const live = (await now.list()).map((record) => record.id);
        expect(live).toContain(kept);
        expect(await now.erasedIds()).toHaveLength(4 - live.length);
        return live.length;
      },
    );
    expect(whole).toBe(1);
    expect(new Set(killed)).toEqual(new Set([4, 1]));
  },
);
