// Aborting the run's signal stops the tool that listens to context.signal, and the run rejects with
// an AbortError; an already-aborted signal rejects before any model call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { installReplayFetch } from "@omega/core/testing";
import { main as example } from "./cancel.ts";
import { RECORDED, main as noKey } from "./cancel-no-key.ts";

test("abort during a tool: the tool stops and the run rejects", async (t) => {
  t.mock.method(console, "log", () => {});
  const started = Date.now();
  const { events, requests } = await noKey();
  assert.deepEqual(events, ["search started", "search stopped", "run rejected: AbortError"]);
  assert.equal(requests.length, 1);
  assert.ok(Date.now() - started < 2_000, "the 5-second search did not run to the end");
});

test("the example runs the same way under a replay installed by the test", async (t) => {
  t.mock.method(console, "log", () => {});
  const replay = installReplayFetch({ exchanges: RECORDED });
  try {
    assert.deepEqual(await example(), ["search started", "search stopped", "run rejected: AbortError"]);
  } finally {
    replay.restore();
  }
});

test("an aborted signal rejects before the first model call", async () => {
  const replay = installReplayFetch({ exchanges: [] });
  try {
    const signal = AbortSignal.abort();
    await assert.rejects(
      runAgent({ name: "Helper", instructions: "Hi.", model: "openai:gpt-4o-mini" }, "Hello", { run: { signal } }),
      { name: "AbortError" }
    );
    assert.equal(replay.requests.length, 0);
  } finally {
    replay.restore();
  }
});
