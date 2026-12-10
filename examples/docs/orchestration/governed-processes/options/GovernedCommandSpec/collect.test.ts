// collect stores the matching files and makes the subject an "artifact"; without collect the
// subject is a "task" unless subjectKind names another; collect on a harness with no rootDir is
// refused.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test } from "node:test";
import { main } from "./collect.ts";

test("collected artifacts, subject kinds, and the refusal without a rootDir", async () => {
  const result = await main();
  rmSync(result.root, { recursive: true, force: true });
  assert.deepEqual(result.artifacts, ["out/report.md"]);
  assert.deepEqual(result.kinds, ["artifact", "task", "migration"]);
  assert.equal(result.refused, "artifacts_unavailable");
});
