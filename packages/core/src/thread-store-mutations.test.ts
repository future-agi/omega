import { appendFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteThreadStore } from "./sqlite-thread-store.js";
import { FileThreadStore, InMemoryThreadStore, type ThreadStore } from "./thread-memory.js";
import type { Message } from "./types.js";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });
async function directory() {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-ctx6-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const pair = (content: string): Message[] => [{ role: "user", content }, { role: "assistant", content }];
const turns = [...pair("Juniper"), ...pair("Linden"), ...pair("Alder")];
const factories = {
  memory: () => new InMemoryThreadStore(),
  file: async (maxMessages?: number) => new FileThreadStore({ directory: await directory(), ...(maxMessages === undefined ? {} : { maxMessages }) }),
  sqlite: (maxMessages?: number) => {
    const database = new DatabaseSync(":memory:");
    cleanup.push(() => database.close());
    return new SqliteThreadStore({ database, ...(maxMessages === undefined ? {} : { maxMessages }) });
  }
};

describe.each(Object.entries(factories))("%s transcript conformance", (name, create) => {
  it("limits replay but pops the exact raw suffix and drains only its session", async () => {
    const store: ThreadStore = await create(4);
    await store.append("a", turns);
    await store.append("b", pair("Cedar"));
    expect(await store.load("a", { limit: 0 })).toEqual([]);
    expect(await store.load("a", { limit: 3 })).toEqual(turns.slice(-2));
    expect(await store.load("a", { limit: 20 })).toEqual(name === "memory" ? turns : turns.slice(-4));
    expect(await store.popLast!("a", 0)).toEqual([]);
    expect(await store.popLast!("a", 3)).toEqual(turns.slice(-3));
    expect(await store.popLast!("a", Number.MAX_SAFE_INTEGER)).toEqual(turns.slice(0, 3));
    await store.append("a", turns);
    await store.clear!("a");
    await store.clear!("a");
    expect(await store.load("a")).toEqual([]);
    expect(await store.popLast!("a", 1)).toEqual([]);
    expect(await store.load("b")).toEqual(pair("Cedar"));
  });

  it("only reads own data limits and preserves unrestricted replay", async () => {
    const store: ThreadStore = await create();
    const raw: Message[] = [{ role: "assistant", content: "opening" }, ...turns];
    await store.append("a", raw);
    expect(await store.load("a")).toEqual(raw);
    expect(await store.load("a", Object.create({ limit: 0 }))).toEqual(raw);
    expect(await store.load("a", { get limit(): number { throw Error("unexpected getter"); } })).toEqual(raw);
  });

  it("rejects invalid counts without mutating the transcript", async () => {
    const store: ThreadStore = await create();
    await store.append("a", turns);
    for (const count of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(store.load("a", { limit: count })).rejects.toThrow(RangeError);
      await expect(store.popLast!("a", count)).rejects.toThrow(RangeError);
    }
    expect(await store.load("a")).toEqual(turns);
  });
});

it("file pop discards a torn tail and publishes a durable prefix", async () => {
  const dir = await directory();
  const store = new FileThreadStore({ directory: dir });
  await store.append("torn", turns);
  const [file] = await readdir(dir);
  await appendFile(path.join(dir, file!), '{"role":"');
  expect(await store.popLast("torn", 1)).toEqual(turns.slice(-1));
  await store.append("torn", pair("Maple"));
  expect(await new FileThreadStore({ directory: dir }).load("torn")).toEqual([...turns.slice(0, -1), ...pair("Maple")]);
  expect(await readdir(dir)).toEqual([file]);
});

it("concurrent file pops and appends across instances conserve every raw message", async () => {
  const dir = await directory();
  const open = () => new FileThreadStore({ directory: dir });
  await open().append("one", turns);
  const more = pair("Birch");
  const [a, b] = await Promise.all([open().popLast("one", 2), open().popLast("one", 2), open().append("one", more)]);
  const remaining = await open().load("one");
  expect([a.length, b.length, remaining.length]).toEqual([2, 2, 4]);
  const sorted = (messages: Message[]) => messages.map(message => JSON.stringify(message)).sort();
  expect(sorted([...a, ...b, ...remaining])).toEqual(sorted([...turns, ...more]));
});
