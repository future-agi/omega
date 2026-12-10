// Options of chat evolution: keyless and model-free; the printed lines pin each option's effect.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./chat.ts";

export const EXPECTED = [
  "actuateTemperature true: temperature 0.7, toolConcurrency 2",
  "actuateTemperature false: temperature not set, toolConcurrency 2",
  "checkWeight 1: fitness 1.00",
  "checkWeight 0.5: fitness 0.60",
  "checkWeight 0: fitness 0.20",
  "cycle 1: recalled 0 elite(s), seed mean 0.40, best 1.00",
  "cycle 2: recalled 1 elite(s), seed mean 0.70, best 1.00",
];

test("temperature actuation, check weight, and recall from the persistent mind", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
