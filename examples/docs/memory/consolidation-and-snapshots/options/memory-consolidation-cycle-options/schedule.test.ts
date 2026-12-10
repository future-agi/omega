import assert from "node:assert/strict";
import { test } from "node:test";
import { runMemoryConsolidationCycle } from "@omega/memory";
import { main } from "./schedule.ts";
import { duplicateStore } from "../../store-fixture.ts";

test("interval and last run decide due; createReceipt false stops at the plan; options pass through", async () => {
  assert.deepEqual(await main(), {
    recent: "not_due: skipped, next 2026-09-25T08:00:00.000Z",
    planOnly: "planned, bundle included: false",
    reviewed: "ready, label nightly-2026-09-25",
    actions: []
  });
});

test("an empty scheduleId or a bad interval is refused", async () => {
  const { store: memory } = await duplicateStore();
  await assert.rejects(runMemoryConsolidationCycle({ memory, scheduleId: " " }), RangeError);
  await assert.rejects(runMemoryConsolidationCycle({ memory, scheduleId: "n", intervalMs: 0 }), RangeError);
});
