// usedMemoryIds reach the brain's reinforce, lastAction and lastOutcome reach the confidence judge,
// episodesForConsolidation reach the distiller on a consolidate decision, and an aborted signal
// rejects the review with the abort's reason.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./handles.ts";

test("the review hands each field to the component that reads it", async () => {
  const { seen, cancelled } = await main();
  assert.deepEqual(seen, [
    'judged "read_page" -> "read_page: ok"',
    "reinforced mem-42",
    "distilled e1.0,e2.0"
  ]);
  assert.equal(cancelled, "The run was cancelled.");
});
