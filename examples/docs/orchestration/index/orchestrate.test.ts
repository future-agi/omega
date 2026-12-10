// `omega orchestrate run` on a new plan: the work is not done, so the cycle is gated and nothing is
// dispatched. Without --check it exits 0; with --check a gated cycle exits 1.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const run = (...extra: string[]) =>
  spawnSync(process.execPath, [
    "packages/cli/dist/index.js", "orchestrate", "run",
    "--plan", "examples/docs/orchestration/index/release.plan.json",
    "--now", "2026-09-25T09:00:00.000Z", ...extra
  ], { encoding: "utf8", env: { ...process.env, NODE_NO_WARNINGS: "1" } });

test("a new plan's cycle is gated; --check makes that exit 1", () => {
  const plain = run();
  assert.equal(plain.status, 0);
  assert.match(plain.stdout, /^Orchestration cycle GATED \(receipt status: blocked\):\n {2}blocker: commitment_open:draft\n/);
  const checked = run("--check");
  assert.equal(checked.status, 1);
  const json = JSON.parse(run("--json").stdout) as { status: string; decision: unknown };
  assert.deepEqual([json.status, json.decision], ["gated", null]);
});
