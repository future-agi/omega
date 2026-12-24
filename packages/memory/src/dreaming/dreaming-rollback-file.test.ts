import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "../stores/memory.js";
import { DreamingEngine, FileDreamReceiptStore, InMemoryDreamReceiptStore } from "./engine.js";
import type { DreamReceipt, DreamReceiptStore } from "./types.js";
import type { MemoryStore } from "../types.js";

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(
    folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })),
  );
});

async function folder(): Promise<string> {
  const made = await realpath(await mkdtemp(path.join(tmpdir(), "omega-dream-rollback-file-")));
  folders.push(made);
  await mkdir(path.join(made, "project", ".omega"), { recursive: true });
  await mkdir(path.join(made, "other"));
  await writeFile(path.join(made, "other", "memory.json"), "another file\n");
  return made;
}

/** Every name under `root` with its size, change time and text, so a file that was made, removed, rewritten or touched shows. */
async function tree(root: string): Promise<readonly string[]> {
  const names = (await readdir(root, { recursive: true })).sort();
  const rows = await Promise.all(
    names.map(async (name) => {
      const at = path.join(root, name);
      const info = await lstat(at);
      return `${name} ${info.isFile() ? `${info.ctimeMs} ${await readFile(at, "utf8")}` : `folder ${info.ctimeMs}`}`;
    }),
  );
  return [`. ${(await lstat(root)).ctimeMs}`, ...rows];
}

async function seed(store: MemoryStore): Promise<void> {
  for (const day of ["Monday", "Tuesday", "Wednesday"]) {
    await store.put({
      kind: "episodic",
      scope: "workspace",
      workspaceId: "w",
      content: `The api deploy on ${day} went to the west region after review`,
      importance: 0.5,
      tags: ["deploy", "api"],
    });
  }
}

async function contents(store: MemoryStore): Promise<readonly string[]> {
  return (await store.list(undefined, { allTenants: true }))
    .map((record) => JSON.stringify(record))
    .sort();
}

const kinds = [
  {
    name: "a store kept in the file",
    open: (file: string): MemoryStore => new FileMemoryStore(file, { encryption: false }),
  },
  {
    name: "a store the file is a copy of",
    open: (_file: string): MemoryStore => new InMemoryMemoryStore(),
  },
] as const;

async function dreamt(
  kind: (typeof kinds)[number],
  file: string,
  receiptStore: DreamReceiptStore = new InMemoryDreamReceiptStore(),
) {
  const store = kind.open(file);
  await seed(store);
  if (store instanceof InMemoryMemoryStore) await writeFile(file, "the file before the dream\n");
  const before = await contents(store);
  const engine = new DreamingEngine({ store, receiptStore, storeFilePath: file });
  const { dreamId } = await engine.runDreamCycle();
  const receipt = (await receiptStore.get(dreamId))!;
  expect(receipt.reversible).toBe(true);
  const naming = async (storeFilePath: unknown): Promise<void> => {
    await receiptStore.save({
      ...receipt,
      undo: { ...receipt.undo!, storeFilePath: storeFilePath as string },
    } satisfies DreamReceipt);
  };
  return { store, before, engine, dreamId, receipt, naming };
}

describe.each(kinds)("a dream rollback works on the memory file that is open: $name", (kind) => {
  it.each([
    ["another file", (root: string) => path.join(root, "other", "memory.json")],
    [
      "a file in a folder that does not exist",
      (root: string) => path.join(root, "other", "a", "b", "memory.json"),
    ],
    ["the folder the memory file is in", (root: string) => path.join(root, "project", ".omega")],
    ["something that is not a path", () => 7],
  ])("refuses a receipt that does not match it (%s) and changes nothing", async (_name, named) => {
    const root = await folder();
    const file = path.join(root, "project", ".omega", "memory.json");
    const { store, engine, dreamId, naming } = await dreamt(kind, file);
    await naming(named(root));
    const dreamed = await contents(store);
    const files = await tree(root);
    await expect(engine.rollbackDreamCycle(dreamId)).rejects.toMatchObject({
      code: "DREAM_NOT_REVERSIBLE",
      message: expect.stringContaining("its receipt does not match the memory file that is open"),
    });
    expect(await tree(root)).toEqual(files);
    expect(await contents(store)).toEqual(dreamed);
    expect((await engine.getReceipt(dreamId))?.status).toBe("applied");
  });

  it("rolls back a receipt that gives the file as an earlier release did", async () => {
    const root = await folder();
    await symlink(path.join(root, "project"), path.join(root, "link"));
    const file = path.join(root, "link", ".omega", "memory.json"); // earlier receipts hold the path as it was typed
    for (const written of [
      file,
      path.join(root, "project", ".omega", "memory.json"),
      `${root}/link/.omega/../.omega/memory.json`,
      undefined,
    ]) {
      const { store, before, engine, dreamId, naming } = await dreamt(kind, file);
      await naming(written);
      expect(await engine.rollbackDreamCycle(dreamId)).toMatchObject({
        restored: true,
        byteExact: true,
      });
      expect(await contents(store)).toEqual(before);
      await rm(path.join(root, "project", ".omega"), { recursive: true });
      await mkdir(path.join(root, "project", ".omega"));
    }
  });

  it("rolls back in another opening of the project, by either of its names", async () => {
    const root = await folder();
    await symlink(path.join(root, "project"), path.join(root, "link"));
    const linked = path.join(root, "link", ".omega", "memory.json");
    const real = path.join(root, "project", ".omega", "memory.json");
    const receipts = (): DreamReceiptStore =>
      new FileDreamReceiptStore(path.join(root, "receipts.json"));
    const { store, before, dreamId } = await dreamt(kind, linked, receipts());
    const again = store instanceof InMemoryMemoryStore ? store : kind.open(real);
    const engine = new DreamingEngine({
      store: again,
      receiptStore: receipts(),
      storeFilePath: real,
    });
    expect(await engine.rollbackDreamCycle(dreamId)).toMatchObject({
      restored: true,
      byteExact: true,
    });
    expect(await contents(again)).toEqual(before);
  });
});

describe("a memory file that moves while a dream is rolled back", () => {
  it("is not written through a link that took the place of its folder", async () => {
    const root = await folder();
    const state = path.join(root, "project", ".omega");
    const file = path.join(state, "memory.json");
    const { store, engine, dreamId } = await dreamt(kinds[1], file);
    const restore = (store as InMemoryMemoryStore).restoreSnapshot.bind(store);
    (store as InMemoryMemoryStore).restoreSnapshot = async (...given) => {
      const done = await restore(...given);
      await rename(state, path.join(root, "project", "moved"));
      await symlink(path.join(root, "other"), state);
      return done;
    };
    await expect(engine.rollbackDreamCycle(dreamId)).rejects.toMatchObject({
      code: "DREAM_NOT_REVERSIBLE",
      message: expect.stringContaining("it was not written"),
    });
    expect(await readFile(path.join(root, "other", "memory.json"), "utf8")).toBe("another file\n");
  });

  it("works without a file for a store that is not kept in one", async () => {
    const root = await folder();
    const receiptStore = new InMemoryDreamReceiptStore();
    const store = new InMemoryMemoryStore();
    await seed(store);
    const engine = new DreamingEngine({ store, receiptStore });
    const { dreamId } = await engine.runDreamCycle();
    const receipt = (await receiptStore.get(dreamId))!;
    expect(receipt.undo?.storeFilePath).toBeUndefined();
    await receiptStore.save({
      ...receipt,
      undo: { ...receipt.undo!, storeFilePath: path.join(root, "other", "memory.json") },
    });
    await expect(engine.rollbackDreamCycle(dreamId)).rejects.toMatchObject({
      code: "DREAM_NOT_REVERSIBLE",
    });
    await receiptStore.save(receipt);
    expect(await engine.rollbackDreamCycle(dreamId)).toMatchObject({ restored: true });
  });
});
