// rest-cycle is not due while the pressure is idle, and due once working memory is stale. --apply
// writes to the --store file, but only a plan a named reviewer approved (--approved-by): without one
// the review gate fails closed and the store is unchanged. A missing or unreadable pressure file exits 2.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryCliSession } from "./cli-session.ts";
import { main } from "./rest-cycle.ts";

interface Tick {
  due: boolean;
  applied: boolean;
  consolidationReceipt?: { outcome: string; checks: Array<{ name: string; status: string }> };
}

test("idle, due, an unreviewed --apply that is blocked, and a reviewed one that writes", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, store } = await main();
  const shown = runs.slice(3);
  assert.deepEqual(shown.map((run) => run.status), [0, 0, 0, 0, 0, 0, 2]);
  assert.match(shown[1]!.stdout, /status: {6}not due/);
  assert.match(shown[3]!.stdout, /status: {6}due\n {2}urgency: {5}medium/);
  assert.match(shown[4]!.stdout, /applied: {5}no \(blocked: plan_status_ready\)/, "an unreviewed plan is not applied");
  assert.match(shown[5]!.stdout, /applied: {5}yes\n {2}rollback: {4}present/, "a reviewed plan is applied");
  assert.deepEqual(
    store.records.map((record) => record.kind),
    ["episodic", "episodic", "episodic"],
    "the reviewed apply archived the stale working notes"
  );
});

test("--json shows why the tick did not apply", () => {
  const cli = new MemoryCliSession();
  try {
    for (const note of ["A.", "B.", "C."]) {
      cli.run(["put", "--content", note, "--importance", "0.3", "--workspace-id", "acme", "--kind", "working"]);
    }
    cli.run(["consolidation", "pressure", "--max-working-memory-age-ms", "0", "--out", "p.json"]);
    const dry = JSON.parse(cli.run(["rest-cycle", "--pressure", "p.json", "--json"]).stdout) as Tick;
    const applied = JSON.parse(cli.run(["rest-cycle", "--pressure", "p.json", "--apply", "--json"]).stdout) as Tick;
    const failed = (tick: Tick) =>
      tick.consolidationReceipt!.checks.filter((check) => check.status === "failed").map((check) => check.name);
    assert.equal(dry.due, true);
    assert.equal(dry.applied, false);
    assert.equal(dry.consolidationReceipt?.outcome, "blocked");
    assert.deepEqual(failed(dry), ["plan_status_ready"], "the plan needs an operator's review");
    assert.deepEqual(failed(applied), ["plan_status_ready"], "--apply has a store, but the plan needs a reviewer");

    cli.writeFile("bad.json", "{}");
    const bad = cli.run(["rest-cycle", "--pressure", "bad.json"]);
    assert.equal(bad.status, 2);
    assert.match(bad.stdout, /does not look like a MemoryRestCyclePressure/);
    assert.equal(cli.run(["rest-cycle", "--pressure", "missing.json"]).status, 2);
  } finally {
    cli.dispose();
  }
});
