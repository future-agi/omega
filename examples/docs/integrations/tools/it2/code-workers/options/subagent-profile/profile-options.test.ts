// Subagent profile options override the manifest for one profile: its id and name, how the task is
// delivered, extra arguments after the task, the start directory, variables and the timeout.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./profile-options.ts";

test("each option replaces the manifest's value in the profile", async (t) => {
  t.mock.method(console, "log", () => {});
  const { fromManifest, overridden } = await main();
  assert.equal(fromManifest.id, "profile_typo-fixer");
  assert.deepEqual(fromManifest.args, ["run"], "stdin delivery: the task is not on the command line");
  assert.deepEqual(overridden.args, ["run", "--prompt", "Fix the typo in README.md", "--quiet"]);
  assert.equal(overridden.cwd, "docs");
  assert.equal(overridden.timeoutMs, 5_000);
  assert.deepEqual(overridden.env, { CI: "1" });
  assert.equal(overridden.metadata?.taskDelivery, "args");
});
