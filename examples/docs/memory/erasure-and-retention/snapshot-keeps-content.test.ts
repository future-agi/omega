import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, verifiablyDeleteMemory } from "@omega/memory";
import { main } from "./snapshot-keeps-content.ts";

test("a snapshot taken before an erasure keeps the content; the store refuses to restore it unless allowErased is passed", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { receipt, inBackup, refused, liveAfterRefusal, restored, inOperationLog } = await main();
  assert.equal(receipt.verified, true);
  assert.equal(receipt.auditContentResidual, false);
  assert.equal(inBackup, true);
  assert.equal(refused, true);
  assert.equal(liveAfterRefusal, false);
  assert.equal(restored, true);
  assert.equal(inOperationLog, false);
  assert.equal(log.mock.calls.length, 5);
});

test("an allowErased inherited from a prototype does not bring the erased record back", async () => {
  const store = new InMemoryMemoryStore();
  const record = await store.put({ scope: "user", ownerId: "alice", content: "KEEP-ME 556", tags: [], importance: 0.5 });
  const backup = await store.exportSnapshot();
  await verifiablyDeleteMemory(store, record.id);
  await assert.rejects(store.restoreSnapshot(backup, Object.create({ allowErased: true })), /Memory restore refused/);
  assert.equal((await store.list()).some((r) => r.id === record.id), false);
});

test("a restore recorded before an erasure no longer keeps the content in the operation log", async () => {
  const store = new InMemoryMemoryStore();
  const record = await store.put({ scope: "user", ownerId: "alice", content: "KEEP-ME 555", tags: [], importance: 0.5 });
  await store.restoreSnapshot(await store.exportSnapshot());
  const receipt = await verifiablyDeleteMemory(store, record.id);
  assert.equal(receipt.verified, true);
  assert.equal(receipt.auditContentResidual, false);
  const kinds = (await store.listOperations()).filter((op) => JSON.stringify(op).includes("KEEP-ME")).map((op) => op.kind);
  assert.deepEqual(kinds, []);
});
