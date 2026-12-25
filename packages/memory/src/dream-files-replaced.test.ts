/**
 * What a dream keeps beside the memory file (receipts, undo copies, the notes of a running dream) is read and changed only while the
 * directory is the one it was opened in. Synthetic values only.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DreamChanges,
  type DreamChangesFiles,
  dropDreamChanges,
  eraseFromDreamChanges,
  openDreamChanges,
  readDreamChanges,
} from "./dreaming/dream-changes.js";
import { DreamingEngine, FileDreamReceiptStore } from "./dreaming/engine.js";
import type { DreamReceipt } from "./dreaming/types.js";
import { treeOf } from "./pinned-stores.test-support.js";
import { StoreFolderCheck } from "./store-folder-check.js";
import { registerMemoryErasedDigestBacking } from "./stores/memory-audit-digests.js";
import { FileMemoryStore } from "./stores/memory.js";
import type { MemoryRecord } from "./types.js";

const REFUSED = expect.objectContaining({ code: "MEM_STORE_FILE_REFUSED" }) as never;

let top = "";
let ana = "";
let bo = "";
let away = "";
beforeEach(() => {
  top = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-dream-files-")));
  [ana, bo, away] = ["ana", "bo", "away"].map((name) => path.join(top, name)) as [
    string,
    string,
    string,
  ];
  mkdirSync(ana);
  mkdirSync(bo);
});
afterEach(() => rmSync(top, { recursive: true, force: true }));

const file = (directory: string): string => path.join(directory, "memory.json");
const openStore = (directory: string): FileMemoryStore =>
  new FileMemoryStore(file(directory), { encryption: false, readLog: false } as never);
const receipts = (directory: string): FileDreamReceiptStore =>
  new FileDreamReceiptStore(`${file(directory)}.dreams.json`);
const receipt = (dreamId: string): DreamReceipt =>
  ({
    dreamId,
    status: "applied",
    applied: true,
    reversible: true,
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:00.000Z",
    undo: { priorRecords: [{ id: "one", content: `kept by ${dreamId}` }] },
  }) as never;
/** The undo copy of a dream that changed `saved`. */
const undoOf = (saved: unknown): object => ({
  capturedAt: "2026-01-01T00:00:00.000Z",
  priorStateSha256: "0".repeat(64),
  priorRecords: [saved],
  addedRecordIds: [],
  updatedRecordIds: [],
  tombstonedRecordIds: [],
  purgedRecordIds: [],
});
const record = (id: string): MemoryRecord => ({ id, content: `note ${id}` }) as never;
const notes = (directory: string): DreamChangesFiles => {
  const folder = new StoreFolderCheck(`${file(directory)}.dreams.json`);
  return {
    dir: `${folder.filePath}.undo`,
    refuseMoved: (operation) => folder.refuseMovedSync(operation),
    sealer: async () => (plain) => plain,
    unseal: async (raw) => JSON.parse(raw) as unknown,
  };
};
const dream = (files: DreamChangesFiles, dreamId: string): DreamChanges =>
  new DreamChanges(
    { dreamId, startedAt: "2026-01-01T00:00:00.000Z" } as never,
    [record("one"), record("two")],
    (each) => each.content,
    files,
  );
const forget = (store: FileDreamReceiptStore, id: string): Promise<void> =>
  (store as unknown as Record<symbol, (ids: ReadonlySet<string>) => Promise<void>>)[
    Symbol.for("omega.memory.dreamReceiptStore.forgetTrimmed")
  ]!(new Set([id]));
const scrub = (store: FileDreamReceiptStore, id: string): Promise<void> =>
  (store as unknown as Record<symbol, (id: string) => Promise<void>>)[
    Symbol.for("omega.memory.dreamReceiptStore.scrub")
  ]!(id);

/** Bo's directory takes the path of Ana's. Each call has to be refused, and leaves both as they are. */
async function refusedEach(
  calls: Record<string, () => unknown>,
  openedAgain: boolean,
): Promise<void> {
  renameSync(ana, away);
  renameSync(bo, ana);
  if (openedAgain) openStore(ana);
  const [bos, anas] = [treeOf(ana), treeOf(away)];
  for (const [name, call] of Object.entries(calls)) {
    await expect((async () => call())(), name).rejects.toEqual(REFUSED);
    expect(treeOf(ana), name).toEqual(bos);
  }
  expect(treeOf(away)).toEqual(anas);
  openStore(ana); // opened again: what is there now is used
}

for (const openedAgain of [false, true])
  describe(`after the directory was replaced${openedAgain ? " and a store was opened there" : ""}`, () => {
    it("the receipts and the undo copies are refused", async () => {
      openStore(ana);
      const own = receipts(ana);
      await own.save(receipt("dream_1"));
      await receipts(bo).save(receipt("dream_1"));
      await refusedEach(
        {
          get: () => own.get("dream_1"),
          list: () => own.list(),
          save: () => own.save(receipt("dream_2")),
          "save one that is rolled back": () =>
            own.save({ ...receipt("dream_1"), status: "rolled_back" } as never),
          "remove an undo copy": () => own["deleteUndoPayload"]("dream_1"),
          "write an undo copy": () => own["writeUndoPayload"]("dream_1", receipt("other").undo!),
          "write the receipts": () => own["writeAll"]([]),
          erase: () => scrub(own, "one"),
          trim: () => forget(own, "one"),
        },
        openedAgain,
      );
      expect((await receipts(ana).get("dream_1"))?.undo).toBeDefined();
    });

    it("a store behind many wrappers is found, and its receipts are refused", async () => {
      let wrapped: object = openStore(ana);
      for (let depth = 0; depth < 40; depth += 1)
        wrapped = registerMemoryErasedDigestBacking(new Proxy(wrapped, {}), wrapped);
      for (const directory of [ana, bo]) await receipts(directory).save(receipt("dream_1"));
      await refusedEach(
        {
          get: () =>
            new FileDreamReceiptStore(`${file(ana)}.dreams.json`, { keyStore: wrapped }).get(
              "dream_1",
            ),
        },
        openedAgain,
      );
    });

    it("the notes of a running dream are refused", async () => {
      openStore(ana);
      const files = notes(ana);
      for (const each of [files, notes(bo)]) {
        const before = dream(each, "dream_1");
        await before.write(async () =>
          before.change("update", record("one"), undefined, new Map()),
        );
      }
      const running = dream(files, "dream_2");
      await running.write(async () => undefined);
      const starting = dream(files, "dream_1");
      await refusedEach(
        {
          open: () => openDreamChanges(files),
          read: () => readDreamChanges(files, "dream_1"),
          drop: () => dropDreamChanges(files, "dream_1"),
          erase: () => eraseFromDreamChanges(files, new Set(["one"])),
          note: () => running.change("update", record("two"), undefined, new Map()),
          end: () => running.drop(),
          start: () => starting.write(async () => undefined),
        },
        openedAgain,
      );
      expect((await openDreamChanges(notes(ana))).map(({ dreamId }) => dreamId)).toEqual([
        "dream_1",
      ]);
    });

    it("an erase says that the undo copies were not cleaned, also when there are none in the new directory", async () => {
      for (const empty of [false, true]) {
        const own = openStore(ana);
        const saved = await own.put({
          scope: "workspace",
          workspaceId: "ws",
          kind: "episodic",
          content: "only here",
          tags: [],
          importance: 0.5,
        } as never);
        const undo = undoOf(saved);
        await receipts(ana).save({ ...receipt("dream_1"), undo } as never);
        if (!empty) await receipts(bo).save({ ...receipt("dream_1"), undo } as never);
        let bos: Record<string, string> = {};
        // Called after the store has written, right before the files of the dreams are cleaned.
        Object.defineProperty(own, Symbol.for("omega.memory.erasureListeners"), {
          value: new Set([
            () => {
              renameSync(ana, away);
              renameSync(bo, ana);
              if (openedAgain) openStore(ana);
              bos = treeOf(ana);
            },
          ]),
        });
        await expect(
          own.delete(saved.id, {
            redactContent: true,
            allTenants: true,
            actor: { agentId: "test" },
          }),
        ).rejects.toMatchObject({
          code: "MEMORY_DREAM_RECEIPT_SCRUB_FAILED",
          errors: [REFUSED],
        });
        expect(treeOf(ana)).toEqual(bos);
        for (const directory of [ana, away]) rmSync(directory, { recursive: true });
        mkdirSync(ana);
        mkdirSync(bo);
      }
    });
  });

it("works as before in a directory that is a link, that no store has opened, or that is made later", async () => {
  const link = path.join(top, "link");
  symlinkSync(ana, link);
  openStore(link);
  openStore(path.join(top, "later"));
  for (const directory of [link, bo, path.join(top, "later")]) {
    const own = receipts(directory);
    await own.save(receipt("dream_1"));
    expect((await own.get("dream_1"))?.undo).toBeDefined();
    expect(own.filePath).toBe(`${file(directory)}.dreams.json`);
    const running = dream(notes(directory), "dream_3");
    await running.write(async () => running.change("update", record("one"), undefined, new Map()));
    expect((await readDreamChanges(notes(directory), "dream_3")).size).toBe(1);
    await running.drop();
  }
  // A directory without a record store may be replaced, as before.
  rmSync(bo, { recursive: true });
  mkdirSync(bo);
  expect(await receipts(bo).list()).toEqual([]);
});

it("follows a link that is turned to another directory where no store is, and starts anew where a directory was made again", async () => {
  const link = path.join(top, "link");
  symlinkSync(ana, link);
  const own = receipts(link);
  await own.save(receipt("dream_1"));
  unlinkSync(link);
  symlinkSync(bo, link);
  rmSync(ana, { recursive: true });
  await own.save(receipt("dream_2"));
  expect((await receipts(bo).list()).map(({ dreamId }) => dreamId)).toEqual(["dream_2"]);
  expect(existsSync(ana)).toBe(false);

  openStore(bo);
  const before = receipts(bo);
  rmSync(bo, { recursive: true });
  mkdirSync(bo);
  await expect(before.list()).rejects.toEqual(REFUSED);
  expect(await receipts(bo).list()).toEqual([]);
});

it("an erase cleans receipts under a name of their own, also when the link they were opened through is turned", async () => {
  const link = path.join(top, "link");
  for (const [named, turned] of [
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ]) {
    symlinkSync(ana, link);
    const store = openStore(link);
    const own = new FileDreamReceiptStore(path.join(link, "own.json"), { keyStore: store });
    new DreamingEngine({
      store,
      receiptStore: own,
      ...(named ? { storeFilePath: file(link) } : {}),
    });
    const saved = await store.put({
      scope: "workspace",
      workspaceId: "ws",
      kind: "episodic",
      content: "only here",
      tags: [],
      importance: 0.5,
    } as never);
    await own.save({ ...receipt("dream_1"), undo: undoOf(saved) } as never);
    const copies = (): string =>
      JSON.stringify(Object.entries(treeOf(ana)).filter(([name]) => name.includes(".undo")));
    expect(copies()).toContain("only here");
    unlinkSync(link);
    if (turned) symlinkSync(bo, link);
    else symlinkSync(ana, link);
    const erased = store.delete(saved.id, {
      redactContent: true,
      allTenants: true,
      actor: { agentId: "test" },
    });
    expect(await erased, `named: ${named}, turned: ${turned}`).toBe(true);
    expect(copies(), `named: ${named}, turned: ${turned}`).not.toContain("only here");
    expect(treeOf(bo)).toEqual({});
    unlinkSync(link);
    rmSync(ana, { recursive: true });
    mkdirSync(ana);
  }
});

it("writes nothing into another directory that takes the path right after a check", async () => {
  const kinds = {
    receipts: (after: (operation: string) => void): (() => Promise<unknown>) => {
      const own = receipts(ana);
      const folder = own["folder"];
      const check = folder.refuseMovedSync.bind(folder);
      folder.refuseMovedSync = (operation) => {
        check(operation);
        after(operation);
      };
      return () => own.save(receipt("dream_1"));
    },
    notes: (after: (operation: string) => void): (() => Promise<unknown>) => {
      const files = notes(ana);
      const running = dream(
        {
          ...files,
          refuseMoved: (operation) => {
            files.refuseMoved(operation);
            after(operation);
          },
        },
        "dream_1",
      );
      return () => running.write(async () => undefined);
    },
  };
  for (const [kind, prepare] of Object.entries(kinds)) {
    let swapped = true;
    for (let turn = 1; swapped; turn += 1) {
      openStore(ana);
      await receipts(bo).save(receipt("dream_of_bo"));
      const bos = treeOf(bo);
      let checks = 0;
      swapped = false;
      const write = prepare((operation) => {
        if (operation !== "write" || swapped) return;
        checks += 1;
        if (checks !== turn) return;
        swapped = true;
        renameSync(ana, away);
        renameSync(bo, ana);
      });
      const done = await write().then(
        () => "written",
        (error: { readonly code?: string }) => error.code,
      );
      expect(treeOf(swapped ? ana : bo), `${kind}, check ${turn}: ${done}`).toEqual(bos);
      if (!swapped) {
        expect(done).toBe("written");
        expect(turn).toBeGreaterThan(2);
      }
      for (const directory of [ana, bo, away]) rmSync(directory, { recursive: true, force: true });
      mkdirSync(ana);
      mkdirSync(bo);
    }
  }
});
