// The age windows and the replay threshold decide which records get actions; --no-prune-duplicates
// drops the prune action; --now moves the plan's clock; the reviewer, reason and metadata are
// recorded on the plan. A cycle records a receipt and is skipped inside its interval; --force runs
// it anyway; --dry-run and --no-record write nothing to the receipt store; the --*-out flags write
// the cycle, plan and receipt to files.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./plan-and-cycle.ts";

const actions = (stdout: string) => Number(/; (\d+) actions/.exec(stdout)?.[1]);

test("plan and cycle flags", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, plan, cycle, cyclePlan, cycleReceipt } = await main();
  const shown = runs.slice(4);
  assert.ok(shown.every((run) => run.status === 0));
  const [base, fresh, highReplay, noPrune, later, recorded, first, second, forced, weekly, list] = shown;

  assert.equal(actions(base!.stdout), 2, "prune the duplicate, refresh the index");
  assert.equal(actions(fresh!.stdout), 4, "plus archive the working note and replay the episode");
  assert.equal(actions(highReplay!.stdout), 3, "the 0.9 episode is below a 0.95 replay threshold");
  assert.equal(actions(noPrune!.stdout), 3);
  assert.equal(actions(later!.stdout), 4, "in 2030 the note and the episode are old enough");

  const saved = plan as { reviewerId: string; reason: string; metadata: Record<string, unknown> };
  assert.deepEqual([saved.reviewerId, saved.reason, saved.metadata], ["dana", "Weekly tidy-up", { ticket: "OPS-12" }]);
  assert.match(recorded!.stdout, /review_required; 2 actions/);

  assert.match(first!.stdout, /^memory consolidation cycle: held; 2 actions; 3 pending checks/);
  assert.match(second!.stdout, /^memory consolidation cycle: skipped; next /);
  assert.match(forced!.stdout, /^memory consolidation cycle: held/);
  assert.match(weekly!.stdout, /^memory consolidation cycle: held/);
  assert.equal(list!.stdout.trim().split("\n").length, 1, "only the first cycle was recorded");

  assert.equal((cycle as { scheduleId: string }).scheduleId, "nightly");
  assert.ok(Array.isArray((cyclePlan as { actions: unknown[] }).actions));
  assert.match((cycleReceipt as { id: string }).id, /^memconrec_/);
});
