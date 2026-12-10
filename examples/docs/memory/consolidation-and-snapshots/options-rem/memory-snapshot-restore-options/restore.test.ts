import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore } from "@omega/memory";
import { main } from "./restore.ts";

test("the log is kept by default and replaced on request; actor and metadata go on the restore entry", async () => {
  assert.deepEqual(await main(), {
    contents: ["Acme pays net 30."],
    returned: { label: "restored", metadata: { reason: "bad CRM import" } },
    kept: ["record.put", "snapshot.create", "record.put", "snapshot.restore"],
    replaced: ["record.put", "snapshot.create", "snapshot.restore"],
    entry: { by: "ops-oncall", metadata: { reason: "bad CRM import" } }
  });
});

const terms = { scope: "workspace", workspaceId: "acme", kind: "semantic", importance: 0.6 } as const;

test("the actor's agent id is recorded, and its metadata stands in when metadata is omitted", async () => {
  const store = new InMemoryMemoryStore();
  await store.put({ tags: [], ...terms, content: "Acme pays net 30." });
  const bundle = await store.exportSnapshot();
  const restored = await store.restoreSnapshot(bundle, { actor: { agentId: "rest-cycle", metadata: { run: "r-9" } } });
  const [entry] = await store.listOperations({ kind: "snapshot.restore" });
  assert.equal(entry?.actorAgentId, "rest-cycle");
  assert.deepEqual(entry?.metadata, { run: "r-9" });
  assert.equal(restored.metadata, undefined);
  assert.equal(restored.label, `restored:${bundle.snapshot.id}`);
});

test("a restore replaces the whole store, and refuses a bundle edited after export unless told otherwise", async () => {
  const store = new InMemoryMemoryStore();
  await store.put({ tags: [], ...terms, content: "Acme pays net 30." });
  const bundle = await store.exportSnapshot({ workspaceId: "acme" });
  await store.put({ tags: [], ...terms, workspaceId: "globex", content: "Globex pays net 60." });
  const edited = { ...bundle, records: bundle.records.map((record) => ({ ...record, content: "Acme pays net 5." })) };
  await assert.rejects(store.restoreSnapshot(edited), (error: Error) => error.name === "MemorySnapshotFingerprintError");
  assert.equal((await store.list()).length, 2, "a refused restore changes nothing");
  await store.restoreSnapshot(edited, { allowFingerprintMismatch: true });
  assert.deepEqual((await store.list()).map((record) => record.content), ["Acme pays net 5."]);
});
