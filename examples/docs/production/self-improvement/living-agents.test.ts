// omega living-agents: state per tenant under .omega/living-agents/, and history grades only runs
// recorded with --score, counting a score of 1 as passed.
import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { omega } from "./cli.ts";
import { main } from "./living-agents.ts";

test("three recorded runs: two graded, one passed", async (t) => {
  const write = t.mock.method(process.stdout, "write", () => true);
  const { dir, runs } = await main(true);
  write.mock.restore();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(runs.map((run) => run.status), [0, 0, 0, 0, 0]);
  assert.equal(runs.map((run) => run.stdout).join(""), [
    "deployed support-bot (tenant acme) at v0",
    "recorded success for support-bot@v0 (1 total)",
    "recorded success for support-bot@v0 (2 total)",
    "recorded failure for support-bot@v0 (3 total)",
    "support-bot (tenant acme) — current v0",
    "  v0  graded=2 passed=1 rate=0.500",
    ""
  ].join("\n"));
  assert.ok(existsSync(join(dir, ".omega/living-agents/acme__support-bot.json")));
  assert.equal(omega(["living-agents", "list"], dir).stdout, "  acme/support-bot\n");
});

test("a score outside 0..1 records nothing and exits 1; another tenant sees nothing", async (t) => {
  const write = t.mock.method(process.stdout, "write", () => true);
  const { dir } = await main(true);
  write.mock.restore();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bad = omega(["living-agents", "record", "--agent", "support-bot", "--tenant", "acme", "--input", "x", "--outcome", "success", "--score", "2"], dir);
  assert.equal(bad.status, 1);
  assert.match(bad.stdout + bad.stderr, /--score must be a number from 0 to 1 \(got 2\)/);
  const other = omega(["living-agents", "history", "--agent", "support-bot", "--tenant", "globex"], dir);
  assert.equal(other.status, 1);
  assert.match(other.stdout + other.stderr, /no agent "support-bot" deployed in tenant "globex"/);
});
