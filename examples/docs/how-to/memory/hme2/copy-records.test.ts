// The copy keeps ids and timestamps, where a copy through put() does not; it uses putExact on a
// store that has one, and on a store that restores snapshots it replaces what was there.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, type MemoryRecord, type MemoryStore } from "@omega/memory";
import { copyRecords, main } from "./copy-records.ts";

test("the copy keeps the id and timestamps, and recalls the same record", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { original, copy, destination } = await main();
  assert.ok(original !== undefined && copy !== undefined);
  assert.deepEqual(copy, original);
  assert.deepEqual(log.mock.calls.map((c) => c.arguments), [["same id: true; same createdAt: true"]]);
  const [hit] = await destination.search({ text: "dark mode", scopes: ["user"], ownerId: "alice" });
  assert.equal(hit?.record.id, original.id);
});

test("a copy through put() gets new ids, which is what copyRecords avoids", async () => {
  const source = new InMemoryMemoryStore();
  const stored = await source.put({ scope: "org", orgId: "acme", content: "Close on day 3.", tags: [], importance: 0.7 });
  const naive = new InMemoryMemoryStore();
  for (const record of await source.list()) await naive.put(record);
  const [copied] = await naive.list();
  assert.notEqual(copied?.id, stored.id);
  assert.equal(copied?.content, stored.content);
});

test("a destination with putExact receives every record through it, as is", async () => {
  const source = new InMemoryMemoryStore();
  await source.put({ scope: "user", ownerId: "a", content: "one", tags: [], importance: 0.5 });
  await source.put({ scope: "user", ownerId: "b", content: "two", tags: [], importance: 0.5 });
  const received: MemoryRecord[] = [];
  const backend: MemoryStore & { putExact(record: MemoryRecord): Promise<MemoryRecord> } = {
    put: async () => assert.fail("put must not be called"),
    search: async () => [],
    list: async () => received,
    delete: async () => false,
    putExact: async (record) => {
      received.push(record);
      return record;
    }
  };
  await copyRecords(source, backend);
  assert.deepEqual(received, await source.list());
});

test("on a store without putExact the copy replaces the destination's contents", async () => {
  const source = new InMemoryMemoryStore();
  await source.put({ scope: "user", ownerId: "a", content: "from the source", tags: [], importance: 0.5 });
  const destination = new InMemoryMemoryStore();
  await destination.put({ scope: "user", ownerId: "a", content: "already there", tags: [], importance: 0.5 });
  await copyRecords(source, destination);
  assert.deepEqual((await destination.list()).map((r) => r.content), ["from the source"]);
});

test("a destination with neither putExact nor restoreSnapshot is refused", async () => {
  const source = new InMemoryMemoryStore();
  const plain: MemoryStore = {
    put: async () => assert.fail("put must not be called"),
    search: async () => [],
    list: async () => [],
    delete: async () => false
  };
  await assert.rejects(copyRecords(source, plain), /neither putExact nor restoreSnapshot/);
});
