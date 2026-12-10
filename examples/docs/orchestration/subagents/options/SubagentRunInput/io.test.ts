// stdin replaces the task on the worker's input; cwd and env apply; the run's env wins over the
// profile's; metadata is copied onto the result; parent names the trace and the delegating agent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./io.ts";

test("what the worker receives and what the run records", async () => {
  const result = await main();
  assert.equal(result.printed, "diff --git a/upload.ts b/upload.ts | repo | terse PLAT-9");
  assert.equal(result.taskPreview, "Review PR 512");
  assert.deepEqual(result.metadata, { pr: 512 });
  assert.deepEqual(result.traceIds, ["trace-512/run-512"]);
  assert.equal(result.delegatedBy, "agent:lead");
});
