import assert from "node:assert/strict";
import { test } from "node:test";
import { createRealtimeLatencyGovernor } from "@omega/core";
import { main } from "./verdicts.ts";

test("PASS, DEGRADE on the first stage over its cap, BREACH over the total; repeated stages add up", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [
    "on budget         PASS    total 1070 ms",
    "slow model        DEGRADE total 1370 ms, llm 950 > 800, switch to openai:gpt-4o-mini",
    "two slow stages   DEGRADE total 1350 ms, stt 350 > 300, switch to openai:gpt-4o-mini",
    "over the total    BREACH  total 1770 ms, switch to openai:gpt-4o-mini",
    "llm in two parts  DEGRADE total 900 ms, llm 900 > 800, switch to openai:gpt-4o-mini"
  ]);
});

test("a budget of zero or less is refused", () => {
  assert.throws(() => createRealtimeLatencyGovernor({ mouthToEarMs: 0 }), /mouthToEarMs must be > 0, got 0/);
});
