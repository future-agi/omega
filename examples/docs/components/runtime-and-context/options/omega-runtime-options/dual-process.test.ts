// dualProcess: a routine question goes to the fast executor, a novel one (novelty 0.9, over the
// default 0.6) to the slow one, and no request reaches the vendor.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryTraceSink, runAgent } from "@omega/core";
import { installReplayFetch } from "@omega/core/testing";
import { main } from "./dual-process.ts";

test("novelty routes each call, and the vendor is never called", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const replay = installReplayFetch({ exchanges: [] });
  try {
    assert.deepEqual(await main(), ["fast", "slow"]);
    assert.equal(replay.requests.length, 0);
  } finally {
    replay.restore();
  }
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), ["answered by: fast, slow"]);
});

test("the routing decision is traced", async () => {
  const trace = new InMemoryTraceSink();
  await runAgent({ name: "Desk", instructions: "Answer.", model: "openai:gpt-4o-mini" }, "Hi", {
    trace,
    dualProcess: {
      deriveSignal: () => ({ novelty: 0.1, risk: "high" }),
      fast: () => ({ content: "fast" }),
      slow: () => ({ content: "slow" })
    }
  });
  const routed = trace.events.find((e) => e.kind === "model.dual_process.routed");
  assert.equal(routed?.data.path, "slow");
});
