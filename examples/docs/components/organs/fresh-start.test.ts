// The context manager restarts a stuck attempt from a brief, and stops the run when the agent is
// stuck again with no fresh start left.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { ANSWER, RECOVERS, main as output } from "./fresh-start-output.ts";
import { main } from "./fresh-start.ts";

delete process.env.OMEGA_LIVE_MODEL;

test("a fresh start drops the stuck attempt and the agent answers another way", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { recovers, stuck } = await output();
  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [
    "tool results per request: 0 1 2 0 1",
    "request 4 starts: ANCHOR:GOAL FRESH-START KEY FACTS NEW APPROACH",
    `answer: ${ANSWER}`,
    "stuck again: context.fresh_start, context.escalated",
    'answer: ""',
    "reason: Tool 'search_docs:{\"query\":\"refund window\"}' repeated 3 times; fresh-start cap " +
      "exhausted (1/1) — escalating to human/parent to avoid infinite loop."
  ]);
  // The brief keeps the goal and names why the attempt was abandoned.
  const brief = recovers.requests[3]!.view.messages[0]!.text;
  assert.ok(brief.includes("How long is the refund window?"));
  assert.ok(brief.includes("repeated 3 times"));
  // An escalated run returns without throwing; only the trace says why it stopped.
  assert.equal(stuck.result.result.toolResults.length, 6);
});

test("the example runs on its default model id", async () => {
  const { result } = await withReplay({ exchanges: RECOVERS }, () => main());
  assert.equal(result.result.content, ANSWER);
  assert.deepEqual(
    result.trace.events.filter((e) => e.kind === "context.fresh_start").map((e) => e.data),
    [{ turn: 2, attempt: 1 }]
  );
});
