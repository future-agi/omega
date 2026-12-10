// Which hooks fail the run when they throw, and whether the tool had already run. The page's failure
// table is this matrix.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { OmegaRuntimeRunOptions } from "@omega/core";
import { installReplayFetch, withReplay, type ReplayExchange } from "@omega/core/testing";
import { main, runWith } from "./hook-errors.ts";
import { RECORDED, answer, main as noKey, refundCall } from "./hook-errors-no-key.ts";

const boom = () => {
  throw new Error("hook failed");
};

async function attempt(hooks: OmegaRuntimeRunOptions, exchanges: readonly ReplayExchange[]) {
  const { result } = await withReplay({ exchanges }, () => runWith(hooks));
  return result;
}

const toolTurnOnly = [refundCall("01")];
const wholeRun = [refundCall("01"), answer("02")];

test("the two execution hooks are observers: the run finishes and the failure is traced", async () => {
  for (const hook of ["onToolExecutionStarted", "onToolExecutionSettled"] as const) {
    const result = await attempt({ [hook]: boom }, wholeRun);
    assert.equal(result.outcome, "finished: Order A-1042 is refunded.", hook);
    assert.equal(result.refunds, 1, hook);
    assert.equal(result.failedHooks, 1, hook);
  }
});

test("a throw before the tool runs rejects the run, and the tool never runs", async () => {
  const result = await attempt({ onToolPlan: boom }, toolTurnOnly);
  assert.equal(result.outcome, "rejected: hook failed");
  assert.equal(result.refunds, 0);
  const response = await attempt({ onModelResponse: boom }, toolTurnOnly);
  assert.equal(response.outcome, "rejected: hook failed");
  assert.equal(response.refunds, 0);
});

test("a throw after the tool ran rejects the run; the side effect stays", async () => {
  for (const hook of ["onToolResult", "onTurnCommitted"] as const) {
    const result = await attempt({ [hook]: boom }, toolTurnOnly);
    assert.equal(result.outcome, "rejected: hook failed", hook);
    assert.equal(result.refunds, 1, hook);
  }
});

test("a throwing stream handler rejects the run before the tool runs", async () => {
  const replay = installReplayFetch({ exchanges: toolTurnOnly });
  try {
    const result = await runWith({ onModelStreamEvent: boom });
    assert.equal(result.outcome, "rejected: hook failed");
    assert.equal(result.refunds, 0);
  } finally {
    replay.restore();
  }
});

test("the no-key runner prints both outcomes", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await noKey();
  assert.equal(requests.length, RECORDED.length);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "onToolExecutionStarted throws: finished: Order A-1042 is refunded. (refunds: 1)",
    "onToolResult throws: rejected: dashboard is down (refunds: 1)"
  ]);
});

test("main returns both outcomes", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result } = await withReplay({ exchanges: RECORDED }, main);
  assert.equal(result.observer.failedHooks, 1);
  assert.equal(result.gate.failedHooks, 0);
});
