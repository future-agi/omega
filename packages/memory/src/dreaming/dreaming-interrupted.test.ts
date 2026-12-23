import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  MEMORY_RETENTION_CLASS_METADATA_KEY,
  createExplainableMemoryStore,
  createProvenanceStampingMemoryStore,
  recordOperationalLesson,
} from "../index.js";
import { FileMemoryStore, InMemoryMemoryStore } from "../stores/memory.js";
import { DreamingEngine, FileDreamReceiptStore, InMemoryDreamReceiptStore } from "./engine.js";
import type { DreamReceiptStore } from "./types.js";
import type { MemoryRecord, MemoryStore } from "../types.js";

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(
    folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })),
  );
});
async function memoryFile(): Promise<string> {
  const made = await realpath(await mkdtemp(path.join(tmpdir(), "omega-dream-interrupted-")));
  folders.push(made);
  return path.join(made, "memory.json");
}

const DAY = 24 * 60 * 60 * 1000;
const start = Date.now();
const dream = {
  now: () => new Date(start + 60 * DAY).toISOString(),
  decayConfig: { maxUnusedDays: 14 },
} as const;

/** Records every phase has work with: episodes to merge, values that disagree, an expired lesson, an unused note and a note held twice. */
async function seed(store: MemoryStore): Promise<void> {
  const put = (kind: MemoryRecord["kind"], content: string, more: Partial<MemoryRecord> = {}) =>
    store.put({
      scope: "workspace",
      workspaceId: "w",
      ...(kind !== undefined ? { kind } : {}),
      content,
      importance: 0.5,
      tags: ["deploy", "api"],
      ...more,
    });
  await put("episodic", "The api deploy on Monday went to the west region after review", {
    sessionId: "s1",
  });
  await put("episodic", "The api deploy on Tuesday went to the west region after review", {
    sessionId: "s2",
  });
  await put("episodic", "The api deploy on Friday went to the west region after review", {
    sessionId: "s3",
  });
  await put("semantic", "Deploy region: west", {
    sessionId: "s1",
    tags: ["region"],
    metadata: { subjectKey: "deploy region" },
  });
  await put("semantic", "Deploy region: north", {
    sessionId: "s2",
    tags: ["region"],
    metadata: { subjectKey: "deploy region" },
  });
  await recordOperationalLesson(
    store,
    {
      agentId: "a",
      workspaceId: "w",
      content: "AVOID: an old lesson that has expired",
      tags: ["old"],
      importance: 0.4,
    },
    { now: () => start, ttlMs: 10 * DAY },
  );
  await put("procedural", "A short note about a debug run", {
    tags: ["debug"],
    importance: 0.2,
    metadata: { [MEMORY_RETENTION_CLASS_METADATA_KEY]: "operational" },
  });
  await put("semantic", "The team ships on Tuesdays", { tags: ["ship"] });
  await put("semantic", "The team ships on Tuesdays", { tags: ["ship"] });
}

async function contents(store: MemoryStore): Promise<readonly string[]> {
  return (await store.list(undefined, { allTenants: true }))
    .map((record) => JSON.stringify(record))
    .sort();
}
const open = (
  file: string,
  options: ConstructorParameters<typeof FileMemoryStore>[1] = { encryption: false },
) => new FileMemoryStore(file, options);
async function leftovers(file: string): Promise<readonly string[]> {
  return (await readdir(path.dirname(file), { recursive: true })).filter(
    (name) => name.includes(".open") || name.endsWith(".lock") || name.endsWith(".tmp"),
  );
}

type Writes = { flush: (...given: unknown[]) => Promise<unknown>; load: () => Promise<unknown> };
/** Run `act` in place of write number `at` of `store`; with no `act` it only counts. */
function onWrite(
  store: FileMemoryStore,
  at: number,
  act?: (write: () => Promise<unknown>) => Promise<unknown>,
): { count: number } {
  const inside = store as unknown as Writes;
  const flush = inside.flush.bind(store);
  const seen = { count: 0 };
  inside.flush = (...given) => {
    seen.count += 1;
    return act !== undefined && seen.count === at ? act(() => flush(...given)) : flush(...given);
  };
  return seen;
}
/** From now on `store` answers nothing, as after its process was killed. */
function kill(store: FileMemoryStore): Error {
  const gone = new Error("the process is gone");
  const inside = store as unknown as Writes;
  inside.flush = inside.load = () => Promise.reject(gone);
  return gone;
}
async function writesOfOneDream(): Promise<number> {
  const store = open(await memoryFile());
  await seed(store);
  const writes = onWrite(store, 0);
  const receipt = await new DreamingEngine({ store }).runDreamCycle(dream);
  expect(receipt.metrics).toMatchObject({
    abstractionsCreated: 1,
    decayedEvicted: 1,
    expiredPurged: 1,
    duplicatesPruned: 1,
  });
  expect(receipt.metrics.conflictsDetected).toBeGreaterThan(0);
  return writes.count;
}

describe("a dream that is stopped before it finishes", () => {
  it("can be rolled back in full, whichever of its writes was the last", async () => {
    const total = await writesOfOneDream();
    expect(total).toBeGreaterThan(8);
    let untouched = 0;
    for (let at = 1; at <= total; at += 1) {
      for (const landed of [false, true]) {
        const file = await memoryFile();
        const store = open(file);
        await seed(store);
        const before = await contents(store);
        onWrite(store, at, async (write) => {
          if (landed) await write();
          throw kill(store);
        });
        await expect(new DreamingEngine({ store }).runDreamCycle(dream)).rejects.toThrow(
          "the process is gone",
        );

        const next = open(file);
        const engine = new DreamingEngine({ store: next });
        const history = await engine.history();
        const step = `write ${at} of ${total}, ${landed ? "landed" : "not landed"}`;
        if (history.length === 0) {
          expect(await contents(next), step).toEqual(before); // stopped before it changed anything
          untouched += 1;
          continue;
        }
        expect(history, step).toMatchObject([{ status: "applied", reversible: true, phases: [] }]);
        expect(history[0]!.undo, step).toBeUndefined();
        expect(await engine.rollbackDreamCycle(history[0]!.dreamId), step).toMatchObject({
          restored: true,
          byteExact: true,
        });
        expect(await contents(next), step).toEqual(before);
        expect(await engine.history(), step).toMatchObject([
          { status: "rolled_back", reversible: false },
        ]);
        expect(await leftovers(file), step).toEqual([]);
        await expect(engine.rollbackDreamCycle(history[0]!.dreamId), step).rejects.toMatchObject({
          code: "DREAM_ALREADY_ROLLED_BACK",
        });
      }
    }
    expect(untouched).toBeLessThan(4);
  }, 120_000);

  it("keeps what was changed since", async () => {
    const file = await memoryFile();
    const store = open(file);
    await seed(store);
    const before = await store.list(undefined, { allTenants: true });
    onWrite(store, await writesOfOneDream(), async () => {
      throw kill(store);
    });
    await expect(new DreamingEngine({ store }).runDreamCycle(dream)).rejects.toThrow(
      "the process is gone",
    );

    const next = open(file);
    const changed = (await next.list(undefined, { allTenants: true })).find(
      (record) =>
        record.content.startsWith("Deploy region:") &&
        JSON.stringify(record) !== JSON.stringify(before.find((prior) => prior.id === record.id)),
    )!;
    await next.update(changed.id, { content: "Deploy region: south" });
    await next.put({
      scope: "workspace",
      workspaceId: "w",
      kind: "semantic",
      content: "A note made after the dream stopped",
      importance: 0.5,
      tags: [],
    });
    const engine = new DreamingEngine({ store: next });
    const [stopped] = await engine.history();
    expect(await engine.rollbackDreamCycle(stopped!.dreamId)).toMatchObject({
      restored: true,
      byteExact: false,
      skippedRecordIds: [changed.id],
    });
    const after = (await next.list(undefined, { allTenants: true })).map(
      (record) => record.content,
    );
    expect(after).toContain("Deploy region: south");
    expect(after).toContain("A note made after the dream stopped");
    expect(after).toHaveLength(before.length + 1);
  });

  it("gives an erased memory back to nobody", async () => {
    const file = await memoryFile();
    const store = open(file);
    await seed(store);
    const secret = (await store.list(undefined, { allTenants: true })).find(
      (record) => record.content === "Deploy region: west",
    )!;
    onWrite(store, await writesOfOneDream(), async () => {
      throw kill(store);
    });
    await expect(new DreamingEngine({ store }).runDreamCycle(dream)).rejects.toThrow(
      "the process is gone",
    );

    const next = open(file);
    const undoFolder = `${file}.dreams.json.undo`;
    const copies = async () =>
      (
        await Promise.all(
          (
            await readdir(undoFolder, { recursive: true, withFileTypes: true })
          )
            .filter((entry) => entry.isFile())
            .map((entry) => readFile(path.join(entry.parentPath, entry.name), "utf8")),
        )
      ).join("\n");
    expect(await copies()).toContain("Deploy region: west");
    await next.delete(secret.id, { redactContent: true, allTenants: true, actor: { userId: "u" } });
    expect(await copies()).not.toContain("Deploy region: west");
    const engine = new DreamingEngine({ store: next });
    await engine.rollbackDreamCycle((await engine.history())[0]!.dreamId);
    expect(
      (await next.list(undefined, { allTenants: true })).some((record) => record.id === secret.id),
    ).toBe(false);
  });

  it("can be rolled back after the next ones too, as many as finished dreams can", async () => {
    const file = await memoryFile();
    for (let round = 0; round < 4; round += 1) {
      const store = open(file);
      for (const day of ["Monday", "Tuesday"]) {
        await store.put({
          scope: "workspace",
          workspaceId: "w",
          kind: "episodic",
          content: `Meeting ${round} on ${day} moved to room ${round}`,
          importance: 0.5,
          tags: [`topic${round}`, `room${round}`],
        });
      }
      if (round < 3)
        onWrite(store, 2, async (write) => {
          await write();
          throw kill(store);
        }); // when the merged memory was saved
      await new DreamingEngine({ store })
        .runDreamCycle({ now: () => new Date(start + round * 60_000).toISOString() })
        .catch(() => undefined);
    }
    const store = open(file);
    const engine = new DreamingEngine({ store });
    const history = await engine.history();
    expect(history.map((receipt) => receipt.phases.length)).toEqual([4, 0, 0]);
    const count = (await store.list(undefined, { allTenants: true })).length;
    expect(await engine.rollbackDreamCycle(history[2]!.dreamId)).toMatchObject({ restored: true });
    expect(await store.list(undefined, { allTenants: true })).toHaveLength(count - 1);
    expect((await engine.history()).map((receipt) => receipt.status)).toEqual([
      "applied",
      "applied",
      "rolled_back",
    ]);
  });
});

describe("a rollback that is stopped before it finishes", () => {
  it.each(["a finished dream", "a dream that was stopped"])(
    "can be run again, whichever of its writes was the last (%s)",
    async (which) => {
      const last = await writesOfOneDream();
      let writes = 1;
      for (let at = 1; at <= writes; at += 1) {
        for (const landed of [false, true]) {
          const file = await memoryFile();
          const store = open(file);
          await seed(store);
          const before = await contents(store);
          if (which !== "a finished dream")
            onWrite(store, last, async (write) => {
              await write();
              throw kill(store);
            });
          await new DreamingEngine({ store }).runDreamCycle(dream).catch(() => undefined);
          const second = open(file);
          const engine = new DreamingEngine({ store: second });
          const { dreamId } = (await engine.history())[0]!;
          const seen = onWrite(second, at, async (write) => {
            if (landed) await write();
            throw kill(second);
          });
          await expect(engine.rollbackDreamCycle(dreamId)).rejects.toThrow();
          if (at === 1 && !landed) {
            const counted = open(file);
            const count = onWrite(counted, 0);
            await new DreamingEngine({ store: counted }).rollbackDreamCycle(dreamId);
            writes = count.count;
            continue;
          }
          expect(seen.count).toBe(at);
          const third = open(file);
          await new DreamingEngine({ store: third }).rollbackDreamCycle(dreamId);
          expect(
            await contents(third),
            `write ${at} of ${writes}, ${landed ? "landed" : "not landed"}`,
          ).toEqual(before);
          expect(await leftovers(file)).toEqual([]);
        }
      }
      expect(writes).toBeGreaterThan(1);
    },
    120_000,
  );
});

describe("a dream that fails", () => {
  it("takes back what it did, whichever write failed, and says why it failed", async () => {
    const total = await writesOfOneDream();
    for (let at = 1; at <= total; at += 1) {
      const file = await memoryFile();
      const store = open(file);
      await seed(store);
      const before = await contents(store);
      onWrite(store, at, () => Promise.reject(new Error("the disk is full")));
      const engine = new DreamingEngine({ store });
      const failed = await engine.runDreamCycle(dream).then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      if (failed === undefined) continue; // a merged memory or a lesson that cannot be saved is left out, and the dream goes on
      expect(failed.message).toBe("the disk is full");
      expect(await contents(open(file)), `write ${at} of ${total}`).toEqual(before);
      expect(await engine.history()).toEqual([]);
      expect(await leftovers(file)).toEqual([]);
    }
  }, 60_000);

  it.each([
    ["in memory", (): DreamReceiptStore => new InMemoryDreamReceiptStore()],
    [
      "in a file",
      (file: string): DreamReceiptStore => new FileDreamReceiptStore(`${file}.dreams.json`),
    ],
  ])(
    "takes back everything when its receipt, kept %s, cannot be saved",
    async (_name, receipts) => {
      const file = await memoryFile();
      const store = open(file);
      await seed(store);
      const before = await contents(store);
      const receiptStore = receipts(file);
      receiptStore.save = () => Promise.reject(new Error("no receipt"));
      await expect(
        new DreamingEngine({ store, receiptStore }).runDreamCycle(dream),
      ).rejects.toThrow("no receipt");
      expect(await contents(store)).toEqual(before);
      expect(await leftovers(file)).toEqual([]);
    },
  );
});

describe("what a dream keeps while it runs", () => {
  it("is gone when it finishes, and nothing is kept for a preview or a dream with nothing to do", async () => {
    const file = await memoryFile();
    const store = open(file);
    const engine = new DreamingEngine({ store });
    await engine.runDreamCycle(dream);
    expect(await leftovers(file)).toEqual([]);
    await seed(store);
    const seen: string[] = [];
    await engine.runDreamCycle({ ...dream, dryRun: true });
    expect(await leftovers(file)).toEqual([]);
    onWrite(store, 2, async (write) => {
      seen.push(...(await leftovers(file)));
      return write();
    }); // the first is the entry of the snapshot in the log
    const { dreamId } = await engine.runDreamCycle(dream);
    expect(seen.some((name) => name.endsWith(`${dreamId}.open`))).toBe(true);
    expect(await leftovers(file)).toEqual([]);
    expect(await engine.rollbackDreamCycle(dreamId)).toMatchObject({ byteExact: true });
  });

  it("is sealed with the memory file's key", async () => {
    const file = await memoryFile();
    const key = Buffer.alloc(32, 7);
    const store = open(file, { encryption: { key } });
    await seed(store);
    onWrite(store, await writesOfOneDream(), async () => {
      throw kill(store);
    });
    await expect(new DreamingEngine({ store }).runDreamCycle(dream)).rejects.toThrow(
      "the process is gone",
    );
    for (const name of await readdir(path.dirname(file), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (name.isFile())
        expect(
          await readFile(path.join(name.parentPath, name.name), "utf8"),
          name.name,
        ).not.toMatch(/Deploy region|api deploy|priorState/u);
    }
    const engine = new DreamingEngine({ store: open(file, { encryption: { key } }) });
    expect(await engine.rollbackDreamCycle((await engine.history())[0]!.dreamId)).toMatchObject({
      byteExact: true,
    });
  });
});

describe("a memory file with merged memories that have no receipt", () => {
  it("is dreamt over as any other: nothing is merged twice and no undo is offered for them", async () => {
    const file = await memoryFile();
    const store = open(file);
    await seed(store);
    const earlier = await new DreamingEngine({
      store,
      receiptStore: new InMemoryDreamReceiptStore(),
    }).runDreamCycle(dream);
    const merged = async () =>
      (await open(file).list(undefined, { allTenants: true }))
        .filter((record) => record.metadata?.["dreamPhase"] !== undefined)
        .map((record) => record.id);
    const held = await merged();
    expect(held.length).toBeGreaterThan(0);

    const next = open(file);
    const engine = new DreamingEngine({ store: next });
    expect(await engine.history()).toEqual([]);
    await expect(engine.rollbackDreamCycle(earlier.dreamId)).rejects.toMatchObject({
      code: "DREAM_RECEIPT_NOT_FOUND",
    });
    const before = await contents(next);
    const again = await engine.runDreamCycle({
      ...dream,
      now: () => new Date(start + 61 * DAY).toISOString(),
    });
    expect(again.metrics).toMatchObject({ abstractionsCreated: 0, lessonsSynthesized: 0 });
    expect(await merged()).toEqual(held);
    expect(await engine.rollbackDreamCycle(again.dreamId)).toMatchObject({ byteExact: true });
    expect(await contents(next)).toEqual(before);
    expect((await engine.history()).map((receipt) => receipt.dreamId)).toEqual([again.dreamId]);
  });
});

describe("a store behind a wrapper", () => {
  const wrappers = [
    [
      "provenance",
      (store: MemoryStore) =>
        createProvenanceStampingMemoryStore(store, { source: "conversation" }),
    ],
    ["explain", (store: MemoryStore) => createExplainableMemoryStore(store)],
    [
      "both",
      (store: MemoryStore) =>
        createExplainableMemoryStore(
          createProvenanceStampingMemoryStore(store, { source: "conversation" }),
        ),
    ],
  ] as const;

  it.each(wrappers)("answers for every member of the store inside (%s)", async (_name, wrap) => {
    for (const store of [open(await memoryFile()), new InMemoryMemoryStore()]) {
      const wrapped = wrap(store) as unknown as Record<PropertyKey, unknown>;
      for (const key of Reflect.ownKeys(store))
        expect(() => wrapped[key], String(key)).not.toThrow();
    }
  });

  it.each(wrappers)("dreams and is rolled back in full (%s)", async (_name, wrap) => {
    const key = Buffer.alloc(32, 9);
    const file = await memoryFile();
    const store = wrap(open(file, { encryption: { key } }));
    await seed(store);
    const before = await contents(store);
    const engine = new DreamingEngine({ store });
    const receipt = await engine.runDreamCycle(dream);
    expect(receipt.metrics).toMatchObject({
      abstractionsCreated: 1,
      decayedEvicted: 1,
      expiredPurged: 1,
      duplicatesPruned: 1,
    });
    expect(await readFile(`${file}.dreams.json`, "utf8")).not.toContain("api deploy");
    expect(await engine.rollbackDreamCycle(receipt.dreamId)).toMatchObject({ byteExact: true });
    expect(await contents(store)).toEqual(before);
  });
});
