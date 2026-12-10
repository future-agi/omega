// Options of runMultiGoalRsi and MultiGoalSpec: keyless and model-free; the printed lines pin each option's effect.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./allocator.ts";

export const EXPECTED = [
  "neither goal started, 4 slots  A 2, B 2",
  "3 slots                        A 2, B 1",
  "2 slots                        A 1, B 1",
  "2 slots, B minSlots 0          A 2, B 0",
  "3 slots, B priority 3          A 1, B 2",
  "4 slots                        A 2, B 1",
  "4 slots, explorationFloor 1    A 2, B 2",
  "A reached its target           A 0, B 2",
];

test("slots follow recent gain; floors, priority and targets move them", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
