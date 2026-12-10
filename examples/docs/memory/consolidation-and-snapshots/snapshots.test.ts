import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore } from "@omega/memory";
import { main } from "./snapshots.ts";

test("export, diff and restore bring the store back with its ids", async () => {
  assert.deepEqual(await main(), {
    label: "before-cleanup",
    added: ["Support answers within four hours."],
    removed: ["Invoices are due in 30 days."],
    sameIdsAsBefore: true,
    lastOperation: "snapshot.restore"
  });
});

test("restoreSnapshot checks the bundle's fingerprint: an edited bundle is refused unless allowed", async () => {
  const store = new InMemoryMemoryStore();
  await store.put({ kind: "semantic", scope: "workspace", workspaceId: "acme", content: "Original.", tags: [], importance: 0.5 });
  const bundle = await store.exportSnapshot();
  const edited = { ...bundle, records: bundle.records.map((r) => ({ ...r, content: "Edited." })) };
  await assert.rejects(store.restoreSnapshot(edited), (error: Error) => error.name === "MemorySnapshotFingerprintError");
  assert.deepEqual((await store.list()).map((r) => r.content), ["Original."]);
  await store.restoreSnapshot(edited, { allowFingerprintMismatch: true });
  assert.deepEqual((await store.list()).map((r) => r.content), ["Edited."]);
});
