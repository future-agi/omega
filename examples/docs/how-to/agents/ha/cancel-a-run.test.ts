// how-to/agents/cancel-a-run: a deadline rejects the run with a TimeoutError and a stop with an
// AbortError; the tool stops at once because it passes context.signal on; a signal that is already
// aborted sends no request; a tool that ignores the signal holds the rejection back until it returns.
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import { runAgent, tool } from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { installReplayFetch, replyExchange, withReplay } from "@omega/core/testing";
import { ASKS_FOR_REPORT, main as check } from "./cancel-a-run-check.ts";
import { inASession, main, reportWriter, whyCancelled } from "./cancel-a-run.ts";

test("step 1: the agent offers build_report to the model", () => {
  assert.deepEqual(reportWriter.tools.map((t) => t.name), ["build_report"]);
  assert.equal(reportWriter.spec.model, MODELS.openai);
});

test("check that it works: a deadline and a stop end the run, and the 5-second tool stops early", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const started = Date.now();
  const outcomes = await check();
  assert.ok(Date.now() - started < 2_000, "build_report stopped when the signal fired");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "A deadline of 100 ms, while the report builds:",
    "cancelled: the deadline passed",
    "model requests sent: 1",
    "Stop pressed 100 ms in:",
    "cancelled: stopped by the user",
    "model requests sent: 1",
    "Stop pressed before the run starts:",
    "cancelled: stopped by the user",
    "model requests sent: 0"
  ]);
  assert.deepEqual(outcomes.map((o) => o.outcome), ["cancelled", "cancelled", "cancelled"]);
});

test("step 3: whyCancelled rethrows an error that is not a cancellation", () => {
  const vendorError = new Error("Model provider openai:gpt-4o-mini failed: 401 Unauthorized");
  assert.throws(() => whyCancelled(vendorError), vendorError);
  assert.equal(whyCancelled(new DOMException("late", "TimeoutError")), "the deadline passed");
  assert.equal(whyCancelled(new DOMException("stop", "AbortError")), "stopped by the user");
});

test("the run rejects with the signal's own reason", async () => {
  const stop = new AbortController();
  const reason = new Error("user closed the tab");
  stop.abort(reason);
  const replay = installReplayFetch({ exchanges: [] });
  try {
    await assert.rejects(runAgent(reportWriter, "Summarise the Q3 sales report.", { run: { signal: stop.signal } }), reason);
    assert.equal(replay.requests.length, 0);
  } finally {
    replay.restore();
  }
});

test("a tool that ignores the signal holds the rejection back until it returns", async () => {
  const stubborn = tool({
    name: "build_report",
    description: "Build the sales report for one quarter.",
    inputSchema: { quarter: "string" },
    execute: async ({ quarter }: { quarter: string }) => {
      await sleep(400); // no signal passed on
      return { quarter, rows: 1_200 };
    }
  });
  const agentSpec = { name: "Report writer", instructions: "Build the report.", model: MODELS.openai, tools: [stubborn] };
  const started = Date.now();
  const { result } = await withReplay({ exchanges: ASKS_FOR_REPORT }, () =>
    runAgent(agentSpec, "Summarise the Q3 sales report.", { run: { signal: AbortSignal.timeout(50) } }).then(
      () => null,
      (error: unknown) => error
    )
  );
  const elapsed = Date.now() - started;
  assert.equal((result as Error).name, "TimeoutError");
  assert.ok(elapsed >= 350, `the run rejected only after the tool returned (${elapsed} ms)`);
});

test("variation: a session run takes the signal per call", async () => {
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 100);
  const { result, requests } = await withReplay({ exchanges: ASKS_FOR_REPORT }, () =>
    inASession(stop.signal).then(() => null, (error: unknown) => error)
  );
  assert.equal((result as Error).name, "AbortError");
  assert.equal(requests.length, 1);
});

test("an uncancelled run answers once build_report returns", async (t) => {
  const answer = "Q3 sales came to 1,200 orders.";
  const exchanges = [
    ...ASKS_FOR_REPORT,
    replyExchange(MODELS.openai, { id: "02", text: answer }, { toolResultIncludes: ['"rows":1200'] })
  ];
  const log = t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges }, () => main());
  assert.equal(result, "answered");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [`answer: ${answer}`]);
});
