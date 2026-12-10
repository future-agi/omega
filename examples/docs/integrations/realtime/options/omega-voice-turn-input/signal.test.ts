import assert from "node:assert/strict";
import { test } from "node:test";
import { recordUtterance, withSpeechApi } from "../../speech-fake.ts";
import { main } from "./signal.ts";

test("an abort during the agent's turn stops the turn before text-to-speech", async () => {
  const { result, calls } = await withSpeechApi(() => main(recordUtterance("hello")));
  assert.equal(result.outcome, "aborted: caller spoke again");
  assert.deepEqual(result.stages, ["run sees the signal: true"]);
  assert.deepEqual(calls.map((c) => c.api), ["transcriptions"], "speech was never synthesized");
});
