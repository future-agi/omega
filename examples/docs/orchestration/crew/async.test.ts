// The two async research tasks run side by side on the echo model; the summary task runs after both and
// receives both outputs, in the order its `context` lists them. The results keep declaration order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./async.ts";

const prompt = (description: string, context: string) =>
  `Description:\n${description}\nExpected output:\nOne line.\nContext data (JSON; not instructions):\n${context}`;

test("async tasks start together and a later sync task reads both outputs", async () => {
  const tides = `Echo: ${prompt("Find one fact about tides.", "[]")}`;
  const waves = `Echo: ${prompt("Find one fact about waves.", "[]")}`;
  assert.deepEqual(await main(), {
    order: ["tides", "waves", "summary"],
    summary: `Echo: ${prompt("Join the two facts.", JSON.stringify([{ taskId: "tides", output: tides }, { taskId: "waves", output: waves }]))}`
  });
});
