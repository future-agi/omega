// The default journal key is new for every epoch, so each epoch writes again; a pinned key is shared
// by every epoch, so the second one replays. `input` replaces the default summary on the journal.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./step.ts";

test("stepId, idempotencyKey and input decide the step's journal identity", async () => {
  const result = await main();
  const [mon, tue, wed, thu] = result.steps;
  assert.match(mon ?? "", /^mon: dtsk-[0-9a-f]{24}, replayed false$/);
  assert.match(tue ?? "", /^tue: dtsk-[0-9a-f]{24}, replayed false$/);
  assert.notEqual(mon?.split(",")[0]?.slice(5), tue?.split(",")[0]?.slice(5), "one key per epoch");
  assert.equal(wed, "wed: release-note:2.4.0, replayed false");
  assert.equal(thu, "thu: release-note:2.4.0, replayed true", "the pinned key replays in a new epoch");
  assert.equal(result.records, 3, "mon, tue and wed wrote; thu did not");
  assert.deepEqual(result.defaultInput, ["protocol", "leaseId", "leaseRefs", "record"]);
  assert.deepEqual(result.pinnedInput, { note: "the 2.4.0 release date" });
  assert.equal(result.blankStepId, "Omega durable task requires a non-empty stepId.");
});
