// Every record lands in the scope and tenant given, at the fixed importance 0.5, with no tags; the
// corpus id, session, run id, timestamp and speaker ride in metadata, where no scorer reads them;
// the read-back check reports nothing lost.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EVAL_INGEST_IMPORTANCE } from "@omega/memory/eval";
import { main } from "./tenancy-and-run.ts";

test("ingest writes under the given tenant and marks the run in metadata", async () => {
  const { written, records, ids } = await main();
  assert.equal(written.written, 2);
  assert.deepEqual(written.lost, []);
  assert.deepEqual(ids, ["d1", "d2"]);
  for (const record of records) {
    assert.equal(record.scope, "user");
    assert.equal(record.ownerId, "ada");
    assert.equal(record.sessionId, "eval-session");
    assert.equal(record.workspaceId, undefined, "workspaceId omitted, so none is written");
    assert.equal(record.importance, EVAL_INGEST_IMPORTANCE);
    assert.deepEqual(record.tags, []);
    assert.equal(record.metadata?.evalRunId, "run-2026-09-25");
    assert.equal(record.metadata?.evalSessionId, "s1");
  }
  assert.equal(records[0]?.metadata?.evalTimestamp, "8 May 2023");
  assert.equal(records[0]?.metadata?.evalSpeaker, "Ada");
});
