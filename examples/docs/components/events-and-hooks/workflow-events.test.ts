// onEvent sees each step start and finish in order; a handler that throws turns the run into a failed
// one, even on the last event.
import assert from "node:assert/strict";
import { test } from "node:test";
import { installReplayFetch, withReplay } from "@omega/core/testing";
import { main } from "./workflow-events.ts";
import { RECORDED, main as noKey } from "./workflow-events-no-key.ts";

const EXPECTED = [
  "workflow.started",
  "workflow.step.started input",
  "workflow.step.finished input",
  "workflow.step.started reply",
  "workflow.step.finished reply",
  "workflow.step.started final",
  "workflow.step.finished final",
  "workflow.finished"
];

test("the handler sees each node start and finish, then the end of the run", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, () => main());
  assert.deepEqual(result.seen, EXPECTED);
  assert.equal(result.run.status, "succeeded");
});

test("a throw on workflow.finished fails a run whose steps all succeeded", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, () => main("workflow.finished"));
  assert.equal(result.run.status, "failed");
  assert.deepEqual(result.run.output, { error: "handler refused workflow.finished" });
  assert.equal(result.seen.at(-1), "workflow.failed");
});

test("a throw on a step's finish fails the run there; later steps never start", async (t) => {
  t.mock.method(console, "log", () => {});
  const replay = installReplayFetch({ exchanges: RECORDED });
  try {
    const result = await main("workflow.step.finished");
    assert.equal(result.run.status, "failed");
    assert.deepEqual(result.seen, [
      "workflow.started",
      "workflow.step.started input",
      "workflow.step.finished input",
      "workflow.failed"
    ]);
    assert.equal(replay.requests.length, 0);
  } finally {
    replay.restore();
  }
});

test("the no-key runner prints the events and the status", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await noKey();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [...EXPECTED, "status: succeeded"]);
});
