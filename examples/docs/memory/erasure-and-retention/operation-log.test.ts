import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { FileMemoryStore, InMemoryMemoryStore } from "@omega/memory";
import { main } from "./operation-log.ts";

test("only redactMemoryOperations scrubs the put operation's content", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const results = await main();

  assert.deepEqual(results["plain delete"], ["record.put", "record.delete"]);
  assert.deepEqual(results["redactContent: true"], ["record.put"]);
  assert.deepEqual(results["then redactMemoryOperations"], []);
  assert.equal(log.mock.calls.length, 3);
});

test("redactContent keeps a SHA-256 digest of the delete; a store with no data key keeps only the redacted marker", async () => {
  const store = new InMemoryMemoryStore();
  const record = await store.put({ scope: "user", ownerId: "alice", content: "x", tags: [], importance: 0.5 });
  await store.delete(record.id, { redactContent: true });
  const [, deleted] = await store.listOperations();
  assert.equal(deleted?.before, undefined);
  assert.equal(deleted?.metadata?.redacted, true);
  assert.match(String(deleted?.metadata?.beforeSha256), /^[0-9a-f]{64}$/);

  assert.equal(await store.redactMemoryOperations(record.id), 1);
  const [put, del] = await store.listOperations();
  assert.equal(put?.after, undefined);
  assert.deepEqual(put?.metadata, { redacted: true }, "no data key: the put entry keeps no digest");
  assert.equal(del?.before, undefined);
  assert.deepEqual(del?.metadata, { redacted: true }, "no data key: the plain beforeSha256 is dropped");
});

test("a sealed FileMemoryStore keeps keyed 64-hex digests and a keyedDigests mark", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-docs-oplog-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new FileMemoryStore(path.join(dir, "memory.json"), { embedder: null });
  const record = await store.put({ scope: "user", ownerId: "alice", content: "x", tags: [], importance: 0.5 });
  await store.delete(record.id, { redactContent: true });
  assert.equal(await store.redactMemoryOperations(record.id), 1);
  const [put, del] = await store.listOperations();
  assert.equal(put?.after, undefined);
  assert.equal(put?.metadata?.redacted, true);
  assert.match(String(put?.metadata?.afterSha256), /^[0-9a-f]{64}$/);
  assert.match(String(put?.metadata?.keyedDigests), /^[0-9a-f]{64}$/);
  assert.equal(del?.before, undefined);
  assert.match(String(del?.metadata?.beforeSha256), /^[0-9a-f]{64}$/);
  assert.match(String(del?.metadata?.keyedDigests), /^[0-9a-f]{64}$/);
});
