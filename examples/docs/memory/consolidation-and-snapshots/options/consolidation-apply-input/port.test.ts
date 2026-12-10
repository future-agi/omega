import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./port.ts";

test("a plan that is not ready is blocked; a dry run writes nothing; apply returns an undo bundle", async () => {
  assert.deepEqual(await main(), {
    notReady: "blocked",
    dryRun: "dry_run, records 3",
    applied: "applied cnapply_0001, pruned 1",
    records: { afterApply: 2, afterRollback: 3 }
  });
});
