import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { FileMemoryStore, InMemoryMemoryStore } from "../stores/memory.js";
import type { MemoryStore } from "../types.js";
import { DreamingEngine } from "./engine.js";

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(
    folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })),
  );
});
async function memoryFile(): Promise<string> {
  const made = await realpath(await mkdtemp(path.join(tmpdir(), "omega-dream-undo-limit-")));
  folders.push(made);
  return path.join(made, "memory.json");
}
const open = (file: string) => new FileMemoryStore(file, { encryption: false });

/** `copies` memories with the same text and about 1 MB each; a dream keeps one of them. */
async function seed(store: MemoryStore, copies: number): Promise<void> {
  const log = "a line of the build log\n".repeat(40_000);
  for (let copy = 0; copy < copies; copy += 1)
    await store.put({
      scope: "workspace",
      workspaceId: "w",
      kind: "semantic",
      content: "The build log is long",
      importance: 0.5,
      tags: ["log"],
      metadata: { log },
    });
}
async function contents(store: MemoryStore): Promise<readonly string[]> {
  return (await store.list(undefined, { allTenants: true }))
    .map((record) => JSON.stringify(record))
    .sort();
}

describe("a dream that changes more than one undo can hold", () => {
  it.each([
    ["a file", async (): Promise<MemoryStore> => open(await memoryFile())],
    ["memory", async (): Promise<MemoryStore> => new InMemoryMemoryStore()],
  ])(
    "stops when it has to be undoable and leaves a store in %s as it was",
    async (_name, made) => {
      const store = await made();
      await seed(store, 6);
      const before = await contents(store);
      const engine = new DreamingEngine({ store });
      await expect(engine.runDreamCycle({ requireUndo: true })).rejects.toMatchObject({
        code: "DREAM_UNDO_TOO_LARGE",
        message: expect.stringContaining("The memories are as they were before it."),
      });
      expect(await contents(store)).toEqual(before);
      expect(await engine.history()).toEqual([]);
    },
    60_000,
  );

  it("leaves nothing of itself beside the file it was stopped in", async () => {
    const file = await memoryFile();
    await seed(open(file), 6);
    await expect(
      new DreamingEngine({ store: open(file) }).runDreamCycle({ requireUndo: true }),
    ).rejects.toMatchObject({ code: "DREAM_UNDO_TOO_LARGE" });
    expect(
      (await readdir(path.dirname(file), { recursive: true })).filter((name) =>
        /\.open|\.lock$|\.tmp$/u.test(name),
      ),
    ).toEqual([]);
  }, 60_000);

  it("runs without an undo when none is asked for, and says so", async () => {
    const store = open(await memoryFile());
    await seed(store, 6);
    const engine = new DreamingEngine({ store });
    const receipt = await engine.runDreamCycle();
    expect(receipt).toMatchObject({ reversible: false, metrics: { duplicatesPruned: 5 } });
    await expect(engine.rollbackDreamCycle(receipt.dreamId)).rejects.toMatchObject({
      code: "DREAM_NOT_REVERSIBLE",
    });
  }, 60_000);

  it("names the dream when it could not take everything back, and a rollback then does", async () => {
    const file = await memoryFile();
    await seed(open(file), 6);
    const before = await contents(open(file));
    const store = open(file);
    const engine = new DreamingEngine({ store });
    const undo = Symbol.for("omega.memory.applyDreamRollback");
    Object.defineProperty(store, undo, {
      configurable: true,
      value: () => Promise.reject(new Error("the disk is full")),
    });
    const failed = await engine.runDreamCycle({ requireUndo: true }).then(
      () => undefined,
      (error: Error & { details?: { dreamId?: string } }) => error,
    );
    const dreamId = failed?.details?.dreamId ?? "none";
    expect(failed?.message).toContain(`roll back dream "${dreamId}" to finish that`);
    Reflect.deleteProperty(store, undo);
    expect(await contents(open(file))).not.toEqual(before);
    expect(await engine.rollbackDreamCycle(dreamId)).toMatchObject({ byteExact: true });
    expect(await contents(open(file))).toEqual(before);
  }, 60_000);
});

it("a dream within the limit keeps its undo", async () => {
  const store = open(await memoryFile());
  await seed(store, 3);
  const before = await contents(store);
  const engine = new DreamingEngine({ store });
  const receipt = await engine.runDreamCycle({ requireUndo: true });
  expect(receipt).toMatchObject({ reversible: true, metrics: { duplicatesPruned: 2 } });
  await engine.rollbackDreamCycle(receipt.dreamId);
  expect(await contents(store)).toEqual(before);
}, 60_000);
