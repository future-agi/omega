// Pins what the "Check that it works" command prints, so the page's output block and this test fail
// together when the CLI's output changes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MANIFEST, main } from "./check.ts";

test("the check writes the bundle, and the CLI passes it and lists four release commands", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const lines = await main();
  assert.equal(lines[0], `wrote 4 files; manifest: ${MANIFEST}`);
  assert.equal(lines[1], `$ omega framework check ${MANIFEST}`);
  assert.equal(lines[2], `Framework bundle passed: ${MANIFEST} (3 files, 0 error(s), 0 warning(s))`);
  assert.equal(lines[3], "agents=1 workflows=0 evals=1 workflowEvals=0 optimizations=1");
  assert.equal(lines[4], `$ omega framework status ${MANIFEST}`);
  assert.equal(lines[5], "Framework command status: ready (0/4 complete, 3 ready, 1 blocked, 0 failed)");
  assert.ok(lines.includes("4. blocked Create governed agent release support"));
  assert.ok(!lines.some((line) => line.startsWith("(exit ")), "every command exits 0");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), lines);
});
