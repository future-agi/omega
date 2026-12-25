/** People and other programs go on while a dream runs. What they change, erase, remove or decide stays, however the dream ends. */
import { AsyncResource } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MEMORY_RETENTION_CLASS_METADATA_KEY, recordOperationalLesson } from "../index.js";
import { FileMemoryStore, InMemoryMemoryStore } from "../stores/memory.js";
import type { MemoryRecord } from "../types.js";
import { dreamOfThisWrite } from "./dream-write.js";
import { DreamingEngine } from "./engine.js";
import { DreamScheduler } from "./scheduler.js";

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(
    folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })),
  );
});
async function memoryFile(): Promise<string> {
  const made = await realpath(await mkdtemp(path.join(tmpdir(), "omega-dream-meanwhile-")));
  folders.push(made);
  return path.join(made, "memory.json");
}
const open = (file: string) => new FileMemoryStore(file, { encryption: false });

const DAY = 24 * 60 * 60 * 1000;
const start = Date.now();
const dream = {
  now: () => new Date(start + 60 * DAY).toISOString(),
  decayConfig: { maxUnusedDays: 14 },
} as const;

/** Memories every phase has work with, by a name for each. */
async function seed(store: FileMemoryStore): Promise<Readonly<Record<string, string>>> {
  const ids: Record<string, string> = {};
  const put = async (
    name: string,
    kind: MemoryRecord["kind"],
    content: string,
    more: Partial<MemoryRecord> = {},
  ) => {
    const saved = await store.put({
      scope: "workspace",
      workspaceId: "w",
      ...(kind !== undefined ? { kind } : {}),
      content,
      importance: 0.5,
      tags: ["deploy", "api"],
      ...more,
    });
    ids[name] = saved.id;
  };
  await put("monday", "episodic", "The api deploy on Monday went to the west region after review", {
    sessionId: "s1",
  });
  await put("friday", "episodic", "The api deploy on Friday went to the west region after review", {
    sessionId: "s2",
  });
  await put("west", "semantic", "Deploy region: west", {
    sessionId: "s1",
    tags: ["region"],
    metadata: { subjectKey: "deploy region" },
  });
  await put("north", "semantic", "Deploy region: north", {
    sessionId: "s2",
    tags: ["region"],
    metadata: { subjectKey: "deploy region" },
  });
  const { record } = await recordOperationalLesson(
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
  ids.lesson = record.id;
  await put("note", "procedural", "A short note about a debug run", {
    tags: ["debug"],
    importance: 0.2,
    metadata: { [MEMORY_RETENTION_CLASS_METADATA_KEY]: "operational" },
  });
  await put("ships", "semantic", "The team ships on Tuesdays", { tags: ["ship"] });
  await put("shipsToo", "semantic", "The team ships on Tuesdays", { tags: ["ship"] });
  return ids;
}
async function byId(store: FileMemoryStore): Promise<ReadonlyMap<string, string>> {
  const records = await store.list(undefined, { allTenants: true });
  return new Map(records.map((record) => [record.id, JSON.stringify(record)]));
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
/** Everything `person` does is done outside the dream, through a store of its own, as from another window. */
function outside(file: string, act: (store: FileMemoryStore) => Promise<unknown>) {
  const person = new AsyncResource("person");
  return () => person.runInAsyncScope(() => act(open(file)));
}
async function copies(file: string): Promise<string> {
  const dir = `${file}.dreams.json.undo`;
  const names = await readdir(dir, { recursive: true }).catch(() => [] as string[]);
  const texts = await Promise.all(
    names.map((name) => readFile(path.join(dir, name), "utf8").catch(() => "")),
  );
  return texts.join("\n");
}

const acts: ReadonlyArray<
  readonly [string, (store: FileMemoryStore, id: string) => Promise<unknown>]
> = [
  ["changes the text of", (store, id) => store.update(id, { content: "What the person wrote" })],
  ["erases", (store, id) => store.delete(id, { redactContent: true })],
  ["removes", (store, id) => store.delete(id)],
  [
    "decides about",
    async (store, id) => {
      const record = await store.get(id);
      if (record === undefined) return undefined;
      return store.update(id, { metadata: { ...record.metadata, conflict_resolved: true } });
    },
  ],
  ["changes the tags of", (store, id) => store.update(id, { tags: ["by hand"] })],
];
const NAMES = ["monday", "friday", "west", "north", "lesson", "note", "ships", "shipsToo"] as const;
const ENDS = ["fails", "is stopped", "is finished and rolled back"] as const;

/** Somebody does `act` to memory `name` just before write `at` of a dream that ends as `end` says. */
async function trial(
  [action, act]: (typeof acts)[number],
  name: (typeof NAMES)[number],
  at: number,
  end: (typeof ENDS)[number],
): Promise<void> {
  const step = `${action} ${name} at write ${at}, ${end}`;
  const file = await memoryFile();
  const store = open(file);
  const id = (await seed(store))[name]!;
  const before = new Map(await byId(store));
  const was = before.get(id)!;
  const text = JSON.parse(was).content as string;
  const person = outside(file, (other) => act(other, id));
  let theirs: string | undefined;
  let came = false;
  onWrite(store, at, async (write) => {
    came = true;
    const did = await person();
    // A memory the dream has set aside or removed by then is not there to be changed: it comes back as it was. An erase counts all the same.
    const nothing = (did === undefined || did === false) && action !== "erases";
    theirs = nothing ? was : (await byId(open(file))).get(id);
    if (end === "fails") throw new Error("the disk is full");
    const done = await write();
    if (end === "is stopped") throw kill(store);
    return done;
  });
  const ended = await new DreamingEngine({ store }).runDreamCycle(dream).then(
    (receipt) => receipt.dreamId,
    () => undefined,
  );
  expect(came, step).toBe(true);
  const next = open(file);
  const engine = new DreamingEngine({ store: next });
  // The two "ships" memories say the same: a copy of the other one may hold the text.
  if (action === "erases" && !name.startsWith("ships"))
    expect(await copies(file), step).not.toContain(text);
  const dreamId = ended ?? (await engine.history())[0]?.dreamId;
  const back = dreamId === undefined ? undefined : await engine.rollbackDreamCycle(dreamId);
  const after = await byId(next);
  expect(after.get(id), step).toBe(theirs);
  if (action === "erases") expect(await next.erasedIds(), step).toContain(id);
  before.delete(id);
  expect(new Map([...after].filter(([other]) => other !== id)), step).toEqual(before);
  if (back !== undefined && theirs !== was) expect(back.byteExact, step).toBe(false);
}

const ALL = false;
describe.each(ENDS)("what somebody does to a memory while a dream runs stays when it %s", (end) => {
  it.each(acts.map((act, turn) => [act[0], act, turn] as const))(
    "(%s it)",
    async (_, act, turn) => {
      const counted = open(await memoryFile());
      await seed(counted);
      const writes = onWrite(counted, 0);
      await new DreamingEngine({ store: counted }).runDreamCycle(dream);
      expect(writes.count).toBeGreaterThan(8);
      // Another memory at each write, and another one for each act.
      for (let at = 1; at <= writes.count - 2; at += 1)
        for (const name of ALL ? NAMES : [NAMES[(at + turn) % NAMES.length]!])
          await trial(act, name, at, end);
    },
    120_000,
  );
});

describe("a rollback of a finished dream", () => {
  const finished = async () => {
    const file = await memoryFile();
    const store = open(file);
    const ids = await seed(store);
    const before = await byId(store);
    const engine = new DreamingEngine({ store });
    return { store, ids, before, engine, receipt: await engine.runDreamCycle(dream) };
  };

  it("leaves a memory the dream made and somebody has changed, and names it", async () => {
    const { store, before, engine, receipt } = await finished();
    const made = receipt.abstractions[0]!.summaryRecordId;
    await store.update(made, { content: "Deploys go to the west region" });
    const back = await engine.rollbackDreamCycle(receipt.dreamId);
    expect(back.skippedRecordIds).toEqual([made]);
    const after = new Map(await byId(store));
    expect(after.get(made)).toContain("Deploys go to the west region");
    after.delete(made);
    expect(after).toEqual(before);
  });

  it("leaves every memory the dream made, also one it wrote only once, when somebody has changed it", async () => {
    const { store, before, engine, receipt } = await finished();
    const { addedRecordIds: made, updatedRecordIds: again } = receipt.undo!;
    expect(made.some((id) => !again.includes(id))).toBe(true);
    for (const id of made) await store.update(id, { content: `Somebody wrote this in ${id}` });
    const back = await engine.rollbackDreamCycle(receipt.dreamId);
    expect([...(back.skippedRecordIds ?? [])].sort()).toEqual([...made].sort());
    const after = new Map(await byId(store));
    for (const id of made) expect(after.get(id)).toContain(`Somebody wrote this in ${id}`);
    for (const id of made) after.delete(id);
    expect(after).toEqual(before);
  });
  it("keeps the notes and links that were written since", async () => {
    const { store, ids, before, engine, receipt } = await finished();
    const block = await store.createBlock({
      label: "plan",
      content: "ship it",
      scope: "workspace",
    });
    const link = await store.createLink({
      sourceId: ids.west!,
      targetId: ids.north!,
      kind: "supports",
    });
    await engine.rollbackDreamCycle(receipt.dreamId);
    expect((await store.listBlocks()).map(({ id }) => id)).toEqual([block.id]);
    expect((await store.listLinks()).map(({ id }) => id)).toEqual([link.id]);
    expect(await byId(store)).toEqual(before);
  });

  it("does not bring back what somebody set aside again", async () => {
    const { store, ids, engine, receipt } = await finished();
    expect((await store.listTombstones()).map(({ id }) => id)).toEqual([ids.note]);
    await store.restore(ids.note!);
    await store.tombstone(ids.note!, { reason: "not needed" });
    const back = await engine.rollbackDreamCycle(receipt.dreamId);
    expect(back.skippedRecordIds).toEqual([ids.note]);
    expect(await store.get(ids.note!)).toBeUndefined();
  });
});

it("a memory erased while a dream runs is in none of its files once it has finished", async () => {
  const file = await memoryFile();
  const store = open(file);
  const ids = await seed(store);
  const erase = outside(file, (other) => other.delete(ids.west!, { redactContent: true }));
  onWrite(store, 9, async (write) => {
    await erase();
    return write();
  });
  await new DreamingEngine({ store }).runDreamCycle(dream);
  expect(await copies(file)).not.toContain("region: west");
  expect(await readFile(`${file}.dreams.json`, "utf8")).not.toContain("region: west");
});

it.each(["fails", "is stopped"])(
  "both of two equal memories stay erased when the dream %s later",
  async (end) => {
    const file = await memoryFile();
    const store = open(file);
    const ids = await seed(store);
    const before = await byId(store);
    const erase = outside(file, async (other) => {
      for (const id of [ids.ships!, ids.shipsToo!]) await other.delete(id, { redactContent: true });
    });
    onWrite(store, 9, async (write) => {
      await erase();
      return write();
    });
    const engine = new DreamingEngine({ store });
    engine.receiptStore.save = () =>
      Promise.reject(end === "fails" ? new Error("the disk is full") : kill(store));
    await expect(engine.runDreamCycle(dream)).rejects.toThrow();
    const next = open(file);
    const [stopped] = await new DreamingEngine({ store: next }).history();
    expect(stopped !== undefined).toBe(end === "is stopped");
    if (stopped !== undefined) {
      const back = await new DreamingEngine({ store: next }).rollbackDreamCycle(stopped.dreamId);
      expect(back.restored).toBe(true);
    }
    for (const id of [ids.ships!, ids.shipsToo!]) {
      expect(await next.erasedIds()).toContain(id);
      before.delete(id);
    }
    expect(await byId(next)).toEqual(before);
    expect(await copies(file)).not.toContain("ships on Tuesdays");
  },
);

it.each(["monday", "friday"] as const)(
  "a memory made from others is not saved once one of them (%s) is erased",
  async (name) => {
    const madeFrom = async (file: string, id: string) =>
      (await open(file).list(undefined, { allTenants: true })).filter((record) =>
        ((record.metadata?.["consolidatedFrom"] ?? []) as readonly string[]).includes(id),
      );
    // Without the erase, the first write of the dream saves a memory made from both.
    const untouched = await memoryFile();
    const same = open(untouched);
    const { [name]: id } = await seed(same);
    await new DreamingEngine({ store: same }).runDreamCycle(dream);
    expect(await madeFrom(untouched, id!)).not.toEqual([]);
    const file = await memoryFile();
    const store = open(file);
    const ids = await seed(store);
    const erase = outside(file, (other) => other.delete(ids[name]!, { redactContent: true }));
    onWrite(store, 1, async (write) => {
      await erase();
      return write();
    });
    await new DreamingEngine({ store }).runDreamCycle(dream);
    expect(await madeFrom(file, ids[name]!)).toEqual([]);
  },
);
it("a store in memory keeps what somebody changed or erased, too", async () => {
  for (const act of ["change", "erase"] as const) {
    const store = new InMemoryMemoryStore();
    const put = async (content: string) =>
      (
        await store.put({
          scope: "workspace",
          workspaceId: "w",
          kind: "semantic",
          content,
          importance: 0.5,
          tags: ["ship"],
        })
      ).id;
    const ids = [
      await put("Ships on Tuesdays"),
      await put("Ships on Tuesdays"),
      await put("ships on tuesdays"),
    ];
    const person = new AsyncResource("person");
    const remove = store.delete.bind(store);
    let theirs: string | undefined;
    store.delete = async (id, options) => {
      if (theirs === undefined) {
        theirs = ids.find((other) => other !== id)!;
        const other = theirs;
        await person.runInAsyncScope(() =>
          act === "erase"
            ? remove(other, { redactContent: true })
            : store.update(other, { content: "Ships on Fridays" }),
        );
      }
      return remove(id, options);
    };
    const receiptStore = new DreamingEngine({ store: new InMemoryMemoryStore() }).receiptStore;
    receiptStore.save = () => Promise.reject(new Error("no receipt"));
    await expect(new DreamingEngine({ store, receiptStore }).runDreamCycle({})).rejects.toThrow(
      "no receipt",
    );
    const kept = await store.get(theirs!);
    if (act === "erase") expect(kept).toBeUndefined();
    else expect(kept?.content).toBe("Ships on Fridays");
    for (const id of ids) if (id !== theirs) expect(await store.get(id)).toBeDefined();
  }
});

it("a memory somebody removed right before the dream failed to erase it stays away after a rollback", async () => {
  const file = await memoryFile();
  const store = open(file);
  const ids = await seed(store);
  const person = outside(file, (other) => other.delete(ids.lesson!));
  const remove = store.delete.bind(store);
  store.delete = async (id, options) => {
    if (id !== ids.lesson) return remove(id, options);
    await person();
    throw new Error("the disk is full");
  };
  const engine = new DreamingEngine({ store });
  const receipt = await engine.runDreamCycle(dream);
  expect(receipt.metrics.expiredPurged).toBe(0);
  await engine.rollbackDreamCycle(receipt.dreamId);
  expect((await byId(open(file))).has(ids.lesson!)).toBe(false);
});

it("an erase reaches an undo without a receipt and what stopped writes left, and leaves the files that are being written", async () => {
  const file = await memoryFile();
  const store = open(file);
  const ids = await seed(store);
  await new DreamingEngine({ store }).runDreamCycle(dream);
  const undo = `${file}.dreams.json.undo`;
  const [name] = await readdir(undo);
  const text = await readFile(path.join(undo, name!), "utf8");
  expect(text).toContain("Deploy region: west");
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  const left = [
    path.join(undo, `dream_x.undo.enc.${gone}.1.0a1b2c3d.tmp`),
    `${file}.dreams.json.${gone}.2.0a1b2c3d.tmp`,
  ];
  const writing = [
    path.join(undo, `dream_y.undo.enc.${process.ppid}.1.0a1b2c3d.tmp`),
    path.join(undo, `dream_z.undo.enc.${process.pid}.9.0a1b2c3d.tmp`),
  ];
  for (const temp of [...left, ...writing]) await writeFile(temp, text);
  await writeFile(path.join(undo, "dream_cut.undo.enc"), text.slice(0, 200));
  await rm(`${file}.dreams.json`);
  await store.delete(ids.west!, { redactContent: true });
  expect((await readdir(undo)).sort()).toEqual(
    [name, ...writing.map((temp) => path.basename(temp))].sort(),
  );
  expect(await readFile(path.join(undo, name!), "utf8")).not.toContain("region: west");
  expect(await readdir(path.dirname(file))).not.toContain(path.basename(left[1]!));
});

describe("a copy that is cut", () => {
  const stopped = async () => {
    const file = await memoryFile();
    const store = open(file);
    await seed(store);
    const before = await byId(store);
    onWrite(store, 9, async () => {
      throw kill(store);
    });
    await new DreamingEngine({ store }).runDreamCycle(dream).catch(() => undefined);
    const dir = `${file}.dreams.json.undo`;
    const notes = (await readdir(dir, { recursive: true }))
      .filter((name) => /\d{8}\.enc$/u.test(name))
      .sort()
      .map((name) => path.join(dir, name));
    return { file, before, notes };
  };

  it("does not keep the others from being listed and rolled back, and goes with the next erase", async () => {
    const { file, notes } = await stopped();
    const cut = notes[2]!;
    await writeFile(cut, (await readFile(cut, "utf8")).slice(0, 40));
    const store = open(file);
    const engine = new DreamingEngine({ store });
    const [listed] = await engine.history();
    expect(listed).toMatchObject({ status: "applied", phases: [] });
    expect(await new DreamScheduler({ engine }).status()).toMatchObject({ totalDreams: 1 });
    const other = await store.put({
      scope: "workspace",
      workspaceId: "w",
      kind: "semantic",
      content: "Another",
      importance: 0.5,
      tags: [],
    });
    await store.delete(other.id, { redactContent: true });
    expect(await readdir(path.dirname(cut))).not.toContain(path.basename(cut));
    expect(await engine.rollbackDreamCycle(listed!.dreamId)).toMatchObject({ restored: true });
  });

  it("while it was written is of a change that was not made", async () => {
    const { file, before, notes } = await stopped();
    const last = notes.at(-1)!;
    await writeFile(
      path.join(path.dirname(last), `${String(notes.length + 1).padStart(8, "0")}.enc`),
      '{"id":"mem',
    );
    const engine = new DreamingEngine({ store: open(file) });
    const [listed] = await engine.history();
    expect(await engine.rollbackDreamCycle(listed!.dreamId)).toMatchObject({ byteExact: true });
    expect(await byId(open(file))).toEqual(before);
  });
});

it("a dream that fails and cannot take everything back says which dream to roll back", async () => {
  const file = await memoryFile();
  const store = open(file);
  await seed(store);
  const before = await byId(store);
  onWrite(store, 9, () => {
    const inside = store as unknown as Writes;
    inside.flush = () => Promise.reject(new Error("the disk is full"));
    return Promise.reject(new Error("the disk is full"));
  });
  const failed = await new DreamingEngine({ store }).runDreamCycle(dream).then(
    () => "",
    (error: Error) => error.message,
  );
  const engine = new DreamingEngine({ store: open(file) });
  const [listed] = await engine.history();
  expect(failed).toContain("the disk is full");
  expect(failed).toContain(`"${listed!.dreamId}"`);
  await engine.rollbackDreamCycle(listed!.dreamId);
  expect(await byId(open(file))).toEqual(before);
});
/** Do `act` once, right before `store` puts back what a dream removed. */
function beforePutBack(store: object, act: () => Promise<unknown>): void {
  const key = Symbol.for("omega.memory.applyDreamRollback");
  const inside = store as Record<symbol, (patch: unknown) => Promise<unknown>>;
  const putBack = inside[key]!.bind(store);
  inside[key] = async (patch) => {
    await act();
    return putBack(patch);
  };
}
describe.each(["twin", "lesson"] as const)(
  "a %s the dream removed and somebody erases while it is put back",
  (which) => {
    const removed = async (store: FileMemoryStore, ids: Readonly<Record<string, string>>) => {
      const left = await byId(store);
      return which === "lesson"
        ? ids.lesson!
        : [ids.ships!, ids.shipsToo!].find((id) => !left.has(id))!;
    };
    const later = {
      scope: "workspace",
      workspaceId: "w",
      content: "Written after the dream",
      tags: [],
      importance: 0.5,
    } as const;
    it("stays erased when the dream is rolled back, and is named", async () => {
      const file = await memoryFile();
      const store = open(file);
      const ids = await seed(store);
      const { dreamId } = await new DreamingEngine({ store }).runDreamCycle(dream);
      await store.put(later);
      const id = await removed(store, ids);
      const next = open(file);
      beforePutBack(
        next,
        outside(file, (other) => other.delete(id, { redactContent: true })),
      );
      const back = await new DreamingEngine({ store: next }).rollbackDreamCycle(dreamId);
      expect((await byId(open(file))).has(id)).toBe(false);
      expect(await open(file).erasedIds()).toContain(id);
      expect(back.skippedRecordIds).toContain(id);
    });
    it("comes back when nobody erases it", async () => {
      const file = await memoryFile();
      const store = open(file);
      const ids = await seed(store);
      const before = await byId(store);
      const { dreamId } = await new DreamingEngine({ store }).runDreamCycle(dream);
      await store.put(later);
      const id = await removed(store, ids);
      await new DreamingEngine({ store: open(file) }).rollbackDreamCycle(dreamId);
      expect((await byId(open(file))).get(id)).toBe(before.get(id));
      expect(await open(file).erasedIds()).not.toContain(id);
    });
    it("stays erased when the dream fails and is taken back", async () => {
      const file = await memoryFile();
      const store = open(file);
      const ids = await seed(store);
      let id = "";
      beforePutBack(store, async () => {
        id = await removed(open(file), ids);
        await outside(file, (other) => other.delete(id, { redactContent: true }))();
      });
      const engine = new DreamingEngine({ store });
      engine.receiptStore.save = () => Promise.reject(new Error("no receipt"));
      await expect(engine.runDreamCycle(dream)).rejects.toThrow("no receipt");
      expect(id).not.toBe("");
      expect((await byId(open(file))).has(id)).toBe(false);
      expect(await open(file).erasedIds()).toContain(id);
    });
    it("stays erased in a store without a file", async () => {
      const store = new InMemoryMemoryStore();
      const ids = await seed(store as unknown as FileMemoryStore);
      const engine = new DreamingEngine({ store });
      const { dreamId } = await engine.runDreamCycle(dream);
      await store.put(later);
      const id = await removed(store as unknown as FileMemoryStore, ids);
      beforePutBack(store, () => store.delete(id, { redactContent: true }));
      const back = await engine.rollbackDreamCycle(dreamId);
      expect((await byId(store as unknown as FileMemoryStore)).has(id)).toBe(false);
      expect(await store.erasedIds()).toContain(id);
      expect(back.skippedRecordIds).toContain(id);
    });
  },
);
it.each([
  ["whose text cannot be set", () => new DOMException("the time is up", "TimeoutError")],
  ["that is frozen", () => Object.freeze(new Error("the time is up"))],
])("a dream that fails with an error %s still says why, and what is left", async (_name, made) => {
  const file = await memoryFile();
  const store = open(file);
  await seed(store);
  onWrite(store, 9, () => {
    const inside = store as unknown as Writes;
    inside.flush = () => Promise.reject(new Error("the disk is full"));
    return Promise.reject(made());
  });
  const failed = await new DreamingEngine({ store }).runDreamCycle(dream).then(
    () => "",
    (error: Error) => error.message,
  );
  const [listed] = await new DreamingEngine({ store: open(file) }).history();
  expect(failed).toContain("the time is up");
  expect(failed).toContain(`"${listed!.dreamId}"`);
});
it("runs over a store of one's own whose members cannot be replaced", async () => {
  const inner = new InMemoryMemoryStore();
  const members = [
    "put",
    "get",
    "list",
    "search",
    "update",
    "delete",
    "applyTemporalEnvelope",
  ] as const;
  const store = {} as InMemoryMemoryStore;
  for (const name of members)
    Object.defineProperty(store, name, {
      value: (...given: never[]) =>
        (inner[name] as (...all: never[]) => unknown).apply(inner, given),
    }); // neither writable nor configurable
  await seed(store as unknown as FileMemoryStore);
  const receipt = await new DreamingEngine({ store }).runDreamCycle(dream);
  expect(receipt.metrics).toMatchObject({
    episodesMerged: 2,
    duplicatesPruned: 1,
    expiredPurged: 1,
  });
  expect(receipt.metrics.conflictsResolved + receipt.metrics.conflictsFlagged).toBeGreaterThan(0);
});
it.each(ENDS.flatMap((end) => ["the dream", "the person"].map((first) => [first, end] as const)))(
  "a memory saved at the same moment as one of a dream is not the dream's (%s first, the dream %s)",
  async (first, end) => {
    const file = await memoryFile();
    const store = open(file);
    await seed(store);
    const before = await byId(store);
    const person = new AsyncResource("person");
    const writes = onWrite(store, 0);
    const put = store.put.bind(store);
    const theirs: MemoryRecord[] = [];
    const made: string[] = [];
    const writesOfBoth: number[] = [];
    store.put = async (...given) => {
      if (dreamOfThisWrite() === undefined || writesOfBoth.length > 0) return put(...given);
      const at = writes.count;
      writesOfBoth.push(0);
      const dreams = () => put(...given);
      const persons = () =>
        person.runInAsyncScope(() =>
          put({
            scope: "workspace",
            workspaceId: "w",
            content: "What the person saved",
            tags: ["by hand"],
            importance: 0.5,
          }),
        );
      const both = (first === "the dream" ? [dreams, persons] : [persons, dreams]).map((save) =>
        save(),
      );
      if (first === "the person") both.reverse();
      const [ofDream, ofPerson] = await Promise.all(both);
      writesOfBoth[0] = writes.count - at;
      theirs.push(ofPerson!);
      made.push(ofDream!.id);
      if (end === "is stopped") throw kill(store);
      if (end === "fails") {
        const inside = store as unknown as Writes;
        const { flush } = inside;
        inside.flush = () => {
          inside.flush = flush;
          return Promise.reject(new Error("the disk is full"));
        };
      }
      return ofDream!;
    };
    const ended = await new DreamingEngine({ store }).runDreamCycle(dream).catch(() => undefined);
    expect(writesOfBoth).toEqual([1]);
    expect(ended !== undefined).toBe(end === "is finished and rolled back");
    const next = open(file);
    const engine = new DreamingEngine({ store: next });
    const [last] = await engine.history();
    expect(last !== undefined).toBe(end !== "fails"); // a dream that fails has taken its changes back
    if (last !== undefined) {
      expect((await byId(next)).has(made[0]!)).toBe(true);
      const back = await engine.rollbackDreamCycle(last.dreamId);
      expect(back.skippedRecordIds ?? []).toEqual([]);
    }
    const after = new Map(await byId(next));
    expect(after.get(theirs[0]!.id)).toBe(JSON.stringify(theirs[0]));
    after.delete(theirs[0]!.id);
    expect(after).toEqual(before);
  },
);
it("of two memories saved in the same millisecond the later one is right for a dream", async () => {
  for (let turn = 0; turn < 12; turn += 1) {
    const store = open(await memoryFile());
    const say = (content: string) =>
      store.put({ scope: "workspace", workspaceId: "w", content, tags: [], importance: 0.5 });
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    const [question, answer] = await Promise.all([
      say("The API port is 8080"),
      say("The API port is 9090"),
    ]).finally(() => vi.useRealTimers());
    await new DreamingEngine({ store }).runDreamCycle({ now: dream.now });
    const older = await store.get(question.id);
    expect(older?.metadata?.["resolved_in_favor_of"]).toBe(answer.id);
  }
});
