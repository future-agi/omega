// onEvent sees each step finish, in order, with the step's output: the "updates" stream.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { jokeRun, PUN, TOPIC } from "./replies.ts";
import { main as output } from "./stream-output.ts";
import { main } from "./stream.ts";

test("one update per finished step, with its output", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: jokeRun() }, main);
  assert.deepEqual(result.updates, [
    'input: {"subject":"ice cream","style":"pun"}',
    `topic: ${JSON.stringify(TOPIC)}`,
    `joke: ${JSON.stringify(PUN)}`,
    `final: ${JSON.stringify(PUN)}`
  ]);
  assert.equal(log.mock.calls.length, 4);
});

test("the output script prints one line per finished step", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.equal(log.mock.calls.length, 4);
  assert.equal(log.mock.calls[1]!.arguments[0], `topic: ${JSON.stringify(TOPIC)}`);
});
