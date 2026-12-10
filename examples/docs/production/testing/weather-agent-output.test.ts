// Pins the lines the testing page's first output block shows.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./weather-agent-output.ts";

test("the output script prints the offered tool, the call, what the model was shown and the answer", async () => {
  assert.deepEqual(await main(), [
    "call 1 offered: get_weather",
    'tool get_weather -> {"city":"Lisbon","forecast":"sunny, 24 °C"}',
    'call 2 was shown: {"city":"Lisbon","forecast":"sunny, 24 °C"}',
    "answer: In Lisbon today it is sunny, 24 °C."
  ]);
});
