// runForgeLoop: the second version is appended as the child of the first, the writer is shown earlier
// entries from the skill library, and CREATOR-lint abandons a body that hard-codes the task's own values
// before any round runs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./run-forge-loop.ts";

test("lineage, retrieval and the CREATOR lint", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await main(), [
    "first: applied=true key=p95:v1",
    "second: applied=true key=p95:v2 lineage (root first)=p95:v1, p95:v2",
    'peers the writer saw: [[],["p95:v1"]]',
    "hard-coded body: applied=false abandoned=no-codegen rounds=0",
    '  CREATOR-lint: codegen body hard-codes 1 task-input literal(s) verbatim ("checkout-api")'
  ]);
});
