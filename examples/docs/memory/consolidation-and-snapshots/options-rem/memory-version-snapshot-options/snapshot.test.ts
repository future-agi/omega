import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, MemorySnapshotBundleStore } from "@omega/memory";
import { main } from "./snapshot.ts";

test("identity filters keep unbound entries; scope narrows records and blocks; namespace only blocks", async () => {
  assert.deepEqual(await main(), {
    acme: { records: 2, blocks: 2, label: "acme-before-import" },
    acmeWorkspace: { records: 1, blocks: 0 },
    style: { records: 3, blocks: 1 },
    logged: { ticket: "OPS-7" }
  });
});

const note = { kind: "semantic", importance: 0.6 } as const;

test("agentId and ownerId drop entries bound to someone else and keep unbound ones", async () => {
  const store = new InMemoryMemoryStore();
  await store.put({ tags: [], ...note, scope: "agent", agentId: "billing", content: "Quote in EUR." });
  await store.put({ tags: [], ...note, scope: "agent", agentId: "support", content: "Greet by name." });
  await store.put({ tags: [], ...note, scope: "user", ownerId: "ada", content: "Ada prefers email." });
  await store.put({ tags: [], ...note, scope: "user", ownerId: "bob", content: "Bob prefers phone." });
  const count = async (options: { agentId?: string; ownerId?: string }) => (await store.snapshot(options)).records.length;
  assert.equal(await count({ agentId: "billing" }), 3);
  assert.equal(await count({ ownerId: "ada" }), 3);
  assert.equal(await count({ agentId: "billing", ownerId: "ada" }), 2);
});

test("label and metadata do not change the id; the fingerprint covers the last operation", async () => {
  const store = new InMemoryMemoryStore();
  await store.put({ tags: [], ...note, scope: "workspace", workspaceId: "acme", content: "Acme pays net 30." });
  const readOnly = new MemorySnapshotBundleStore(await store.exportSnapshot());
  const plain = await readOnly.snapshot({ label: "a" });
  const labelled = await readOnly.snapshot({ label: "b", metadata: { ticket: "OPS-7" } });
  assert.equal(plain.id, labelled.id);

  const first = await store.snapshot();
  const second = await store.snapshot(); // the first call logged snapshot.create
  assert.notEqual(first.id, second.id);
});

test("snapshot does not read includeOperations", async () => {
  const store = new InMemoryMemoryStore();
  await store.put({ tags: [], ...note, scope: "workspace", workspaceId: "acme", content: "Acme pays net 30." });
  const snapshot = await store.snapshot({ includeOperations: false });
  assert.equal(typeof snapshot.operationsThrough, "string");
  assert.equal(snapshot.stats.operations, 1);
});
