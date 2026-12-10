// `omega delegated-work dispatch-plan` from the built CLI, keyless: an overlapping plan is refused
// before any store is written, and a clean one becomes one mailbox delivery per lane.
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PLAN, main, omega } from "./cli-dispatch.ts";

export const EXPECTED = [
  "three lanes: exit 1",
  "  Delegated-work dispatch plan has blocking worktree scope conflicts: blocked: evaluated 3 active worktree leases with 2 overlap conflicts.",
  "two lanes: exit 0",
  "  Dispatched: 2",
  "  - delivery_dispatch_shop_sprint_1_discount agent:lead->agent:coder-1 discount",
  "  - delivery_dispatch_shop_sprint_2_currency agent:lead->agent:coder-2 currency"
];

test("the CLI refuses the overlapping plan and dispatches the clean one", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { dir } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
  assert.equal(existsSync(join(dir, ".omega", "agent-mailboxes.json")), true);
});

test("a refused plan writes nothing", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-dispatch-refused-")));
  copyFileSync(PLAN, join(dir, "sprint.dispatch.json"));
  const run = omega(dir, "delegated-work", "dispatch-plan", "sprint.dispatch.json");
  assert.equal(run.status, 1);
  assert.equal(existsSync(join(dir, ".omega")), false);
  const allowed = omega(dir, "delegated-work", "dispatch-plan", "sprint.dispatch.json",
    "--allow-worktree-scope-conflicts");
  assert.equal(allowed.status, 0, "the flag dispatches the overlapping plan anyway");
  assert.match(allowed.stdout, /Dispatched: 3/);
});
