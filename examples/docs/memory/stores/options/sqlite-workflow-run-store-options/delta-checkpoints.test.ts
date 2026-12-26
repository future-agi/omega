// The row the checkpointer leaves holds the first checkpoint whole and every later one as a delta, and a store opened
// without the option reads the same full checkpoints from it.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { SqliteWorkflowRunStore } from "@omega/core";
import { main } from "./delta-checkpoints.ts";

test("a delta-encoded run row reads back as the run's full checkpoints", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-sqlite-delta-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "workflow-runs.db");
  const { status, checkpoints, saved } = await main(file);

  assert.equal(status, "succeeded");
  assert.ok(checkpoints.length >= 4);
  assert.deepEqual(saved, JSON.parse(JSON.stringify(checkpoints)));

  const db = new DatabaseSync(file, { readOnly: true });
  const row = db.prepare("SELECT id, payload_json FROM omega_workflow_runs").get() as {
    id: string;
    payload_json: string;
  };
  db.close();
  const stored = (
    JSON.parse(row.payload_json) as {
      run: { checkpoints: Array<{ state: Record<string, unknown> }> };
    }
  ).run.checkpoints;
  assert.deepEqual(
    stored.map((checkpoint) => Object.hasOwn(checkpoint.state, "__omegaCheckpointDelta")),
    checkpoints.map((_, index) => index > 0),
  );

  const plain = await SqliteWorkflowRunStore.open(file);
  t.after(() => plain.close());
  assert.deepEqual((await plain.get(row.id))?.run.checkpoints, saved);
});
