// A driver adapter carries every command, in the database the store names, and closes with the store.
// The store follows a cursor only while its id is a bigint, so a driver must return int64 as bigint.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryRecord, createMongoWireClient, MongoDbMemoryStore } from "@omega/memory";
import { startMongoStandIn } from "../../mongodb-stand-in.ts";
import { fromDriver, main, type MongoDriver } from "./driver.ts";

test("every command goes through the driver, and closing the store closes it", async (t) => {
  const server = await startMongoStandIn();
  t.after(() => server.close());
  const wire = createMongoWireClient({ port: server.port });
  const calls: string[] = [];
  let closed = false;
  const driver: MongoDriver = {
    db: (name) => ({
      command: (command) => {
        calls.push(`${name}.${Object.keys(command)[0]}`);
        return wire.command(name, command);
      }
    }),
    close: async () => {
      closed = true;
      await wire.close?.();
    }
  };
  const records = await main(driver);
  assert.deepEqual(records.map((record) => record.content), [
    "Access reviews are due in the first week of each quarter."
  ]);
  assert.deepEqual(calls, ["omega_memory.find", "omega_memory.update", "omega_memory.find"]);
  assert.equal(closed, true);
});

/**
 * A driver fake holding `count` records that answers `find` in batches of the requested size and
 * continues with `getMore`. `cursorId` is how it returns a live cursor's id: a bigint, as a driver
 * does with `useBigInt64`, or an object, as a driver does without it.
 */
function pagingDriver(count: number, cursorId: unknown): MongoDriver & { getMores: number } {
  const docs = Array.from({ length: count }, (_, i) => {
    const record = createMemoryRecord({ scope: "global", content: `note ${i}`, tags: [], importance: 0.5 });
    return { _id: record.id, record: JSON.stringify(record), seq: i + 1 };
  });
  let offset = 0;
  const fake = {
    getMores: 0,
    db: () => ({
      command: async (command: Record<string, unknown>) => {
        const size = Number(command.batchSize);
        if (command.getMore !== undefined) fake.getMores += 1;
        else offset = 0;
        const batch = docs.slice(offset, offset + size);
        offset += batch.length;
        const id = offset < docs.length ? cursorId : 0n;
        const key = command.getMore !== undefined ? "nextBatch" : "firstBatch";
        return { ok: 1, cursor: { id, [key]: batch } } as never;
      }
    }),
    close: async () => {}
  };
  return fake;
}

test("with bigint cursor ids the store pages past the first 1,000 documents", async () => {
  const driver = pagingDriver(1_001, 42n);
  const store = await MongoDbMemoryStore.open({ client: fromDriver(driver) });
  assert.equal((await store.list()).length, 1_001);
  assert.ok(driver.getMores > 0);
});

test("with any other cursor id type, every read stops after the first batch", async () => {
  const long = { low: 42, high: 0, unsigned: false };
  const driver = pagingDriver(1_001, long);
  const store = await MongoDbMemoryStore.open({ client: fromDriver(driver) });
  assert.equal((await store.list()).length, 1_000);
  assert.equal(driver.getMores, 0);
});
