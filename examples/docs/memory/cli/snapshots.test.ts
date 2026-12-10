// A bundle carries the store's records; diff counts the change; a rollback that deletes a record
// needs the destructive-change gate reviewed; apply and restore replace the store's contents and
// keep record ids; each restore is logged with the review's reason.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryCliSession, type StoreFile } from "./cli-session.ts";
import { main } from "./snapshots.ts";

test("export, diff, review, replay, apply and restore", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, afterApply, store, baseline } = await main();
  assert.deepEqual(runs.map((run) => run.status), [0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0]);

  const bundle = baseline as { id: string; records: unknown[]; operations: Array<{ kind: string }> };
  assert.match(bundle.id, /^memb_[0-9a-f]{64}$/);
  assert.equal(bundle.records.length, 1);
  assert.deepEqual(
    bundle.operations.map((operation) => operation.kind),
    ["record.put", "snapshot.create", "snapshot.create"],
    "the bundle carries the log, including a snapshot.create for each snapshot and export"
  );

  assert.match(runs[4]!.stdout, /^memory snapshot diff: \+1 -0 ~0 unchanged 1/);
  assert.match(runs[6]!.stdout, /Refunds need a ticket id\./, "replay recalls from the bundle, not the store");
  assert.match(runs[7]!.stdout, /review_required \(high\); 1 pending gates/);
  assert.match(runs[8]!.stderr, /is not approved: pending:destructive_changes_reviewed/);

  assert.deepEqual(afterApply.records.map((record) => record.content), ["Deploys need the staging smoke test first."]);
  assert.equal(store.records.length, 2);
  const originalIds = runs.slice(0, 4).flatMap((run) => run.stdout.match(/mem_[0-9a-f-]{36}/g) ?? []);
  assert.deepEqual(store.records.map((record) => record.id), originalIds, "restore keeps record ids");

  const restores = store.operations.filter((operation) => operation.kind === "snapshot.restore");
  assert.equal(restores.length, 2);
  assert.equal((restores[0]?.metadata as { reason: string }).reason, "Refund rule withdrawn");
  assert.equal(restores[0]?.actorUserId, "dana");
});

test("--replace-operations restores the bundle's operation log too", () => {
  const cli = new MemoryCliSession();
  try {
    cli.run(["put", "--content", "A.", "--importance", "0.5", "--workspace-id", "acme"]);
    cli.run(["snapshot", "export", "--out", "a.json"]);
    cli.run(["put", "--content", "B.", "--importance", "0.5", "--workspace-id", "acme"]);
    cli.run(["snapshot", "restore", "--bundle", "a.json"]);
    const appended = cli.readJson<StoreFile>().operations.map((operation) => operation.kind);
    assert.deepEqual(appended, ["record.put", "snapshot.create", "record.put", "snapshot.restore"]);
    cli.run(["snapshot", "restore", "--bundle", "a.json", "--replace-operations"]);
    const replaced = cli.readJson<StoreFile>().operations.map((operation) => operation.kind);
    assert.deepEqual(replaced, ["record.put", "snapshot.create", "snapshot.restore"]);
  } finally {
    cli.dispose();
  }
});
