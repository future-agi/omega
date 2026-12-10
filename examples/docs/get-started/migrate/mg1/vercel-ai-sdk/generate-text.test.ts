// The ported generateText call: the tool runs under its old key, the model reads its result, the
// instructions become the system prompt, and usage is summed over both model calls.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main as output } from "./generate-text-output.ts";
import { main } from "./generate-text.ts";
import { WEATHER, WEATHER_ANSWER } from "./replies.ts";

test("one tool turn, then the answer; usage adds up both calls", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: WEATHER }, main);
  assert.equal(result.content, WEATHER_ANSWER);
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.content]), [
    ["weather", { location: "San Francisco", temperature: 72 }]
  ]);
  assert.equal(result.usage?.inputTokens, 150);
  assert.equal(result.usage?.outputTokens, 26);
  assert.equal(requests.length, 2);
});

test("the output script prints the text, the tool result and the usage", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    [`text: ${WEATHER_ANSWER}`],
    ['tool weather: {"location":"San Francisco","temperature":72}'],
    ["tokens: 150 in, 26 out"]
  ]);
});
