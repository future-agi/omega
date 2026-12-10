// The analyst sees its own note and the unbound shared finding, not the record bound to the
// researcher (agent_mismatch); the researcher sees both org records but not the analyst's note; in
// another org the analyst keeps only its own note.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./shared-memory.ts";

test("agent scope is private; org scope is shared unless the record names another agent", async () => {
  const result = await main();
  assert.deepEqual([...result.analyst].sort(), [
    "Compare competitor pricing to ours.",
    "The competitor launched a pricing tier at 49 USD a month."
  ]);
  assert.deepEqual([...result.researcher].sort(), [
    "Competitor pricing draft.",
    "The competitor launched a pricing tier at 49 USD a month."
  ]);
  assert.deepEqual(result.otherOrg, ["Compare competitor pricing to ours."]);
});
