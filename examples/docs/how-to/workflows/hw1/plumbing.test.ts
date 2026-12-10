// The shared check plumbing: the CLI runs with no model keys, the test's store key and no home of its own, and ids are redacted.
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { test } from "node:test";
import { CLI, childEnv, omega, redact, tempDir } from "./plumbing.ts";

test("the built CLI exists and runs in the temp directory with only PATH, HOME, the store key and two switches", (t) => {
  assert.equal(existsSync(CLI), true, "run pnpm build first");
  const dir = tempDir("omega-howto-plumbing-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(Object.keys(childEnv(dir)).sort(), ["HOME", "NODE_NO_WARNINGS", "OMEGA_NO_UPDATE_CHECK", "OMEGA_STORE_KEY", "PATH"]);
  assert.equal(childEnv(dir).OMEGA_STORE_KEY, process.env.OMEGA_STORE_KEY, "the stores the test writes are readable by the CLI");
  const list = omega(dir, ["workflow", "list"]);
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /^Runs: 0$/m);
});

test("redact names the ids it is told about and hides the rest", () => {
  const run = "workflow_run_0123abcd-0123-4567-89ab-0123456789ab";
  const trace = "trace_89abcdef-0123-4567-89ab-0123456789ab";
  assert.equal(redact(`${run} ${trace}`, { [run]: "<order>" }), "<order> <trace>");
});
