// maxTurns: 1 against a model that never stops calling tools: one tool turn, then two requests with
// tool calls turned off, then OmegaFinalResponseRequiredError.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as example } from "./limits.ts";
import { RECORDED, main as noKey } from "./limits-no-key.ts";
import { installReplayFetch } from "@omega/core/testing";

test("maxTurns bounds the tool turns, and the run fails when the model will not answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { outcome, requests } = await noKey();
  assert.equal(outcome, "OMEGA_FINAL_RESPONSE_REQUIRED");
  assert.deepEqual(requests.map((r) => r.body.tool_choice ?? "auto"), ["auto", "none", "none"]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "OmegaFinalResponseRequiredError (OMEGA_FINAL_RESPONSE_REQUIRED)",
    'request 1: tool_choice "auto"',
    'request 2: tool_choice "none"',
    'request 3: tool_choice "none"'
  ]);
});

test("the example returns the error code", async (t) => {
  t.mock.method(console, "log", () => {});
  const replay = installReplayFetch({ exchanges: RECORDED });
  try {
    assert.equal(await example(), "OMEGA_FINAL_RESPONSE_REQUIRED");
  } finally {
    replay.restore();
  }
});
