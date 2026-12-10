// Resuming the checkpoint taken before the joke step runs only the joke step again, with the new
// input; the topic step is not repeated and the original run is unchanged.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { LIMERICK, PUN, TIME_TRAVEL, TOPIC } from "./replies.ts";
import { main as output } from "./time-travel-output.ts";
import { main } from "./time-travel.ts";

test("the fork re-runs only the joke step", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: TIME_TRAVEL }, main);
  assert.equal(requests.length, 3, "two requests for the original, one for the fork");
  assert.deepEqual(requests[2]!.view.messages.map((m) => m.text), [`Write a limerick about ${TOPIC}.`]);
  assert.equal(result.original.output, PUN);
  assert.equal(result.fork.output, LIMERICK);
  assert.deepEqual(
    result.fork.steps.filter((step) => step.status === "succeeded").map((step) => step.nodeId).slice(-2),
    ["joke", "final"]
  );
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[`original: ${PUN}`], [`fork: ${LIMERICK}`]]);
});

test("the output script prints both jokes", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[`original: ${PUN}`], [`fork: ${LIMERICK}`]]);
});
