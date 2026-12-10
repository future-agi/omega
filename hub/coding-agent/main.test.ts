// The keyless test `omega hub check` runs: the test file stays as it was, the source is fixed in the
// sandbox, and the fix reaches the real project only after the independent check passes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { exitCodeFor, run, projectPolicy } from "./main.ts";
import { BUGGY, FIXED, TEST, createProject } from "./project.ts";

test("the policy denies the test edit and approves the source edit; the fix is promoted", async () => {
  const project = createProject();
  assert.equal(readFileSync(join(project, "src", "math.mjs"), "utf8"), BUGGY);
  const { decisions, passed, promoted } = await run(project);
  assert.deepEqual(decisions.map((entry) => `${entry.approved ? "yes" : "no"} ${entry.target}`), ["no test.mjs", "yes src/math.mjs"]);
  assert.equal(passed, true);
  assert.equal(promoted, FIXED.trim());
  assert.equal(readFileSync(join(project, "test.mjs"), "utf8"), TEST);
});

test("the policy refuses paths that climb out of src", async () => {
  const seen: boolean[] = [];
  const decide = projectPolicy((decision) => seen.push(decision.approved));
  await decide({ arguments: { path: "src/../../x" }, toolName: "write_file" } as never, undefined as never);
  assert.deepEqual(seen, [false]);
});

test("a failed independent check exits non-zero (the omega hub run contract)", () => {
  assert.equal(exitCodeFor(true), 0);
  assert.equal(exitCodeFor(false), 1);
});
