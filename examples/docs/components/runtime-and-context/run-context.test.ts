// The client object reaches the tool through the run's `runContext`, and the user id through the same
// context: the client is asked about user-7, and the model sees that user's order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./run-context-no-key.ts";
import { openOrdersTool, type RunDeps } from "./run-context.ts";
import type { ToolExecutionContext } from "@omega/core";

test("the tool uses the client passed as runContext, for the run's user", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, asked } = await main();
  assert.deepEqual(asked, ["user-7"]);
  assert.deepEqual(result.toolResults[0]?.content, { orders: ["A-1042"] });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "answer: You have one open order, A-1042.",
    "client asked about: user-7"
  ]);
});

test("two clients passed as runContext each serve their own run, and a run without a user asks for anonymous", async () => {
  const asked: string[] = [];
  const deps = (order: string): RunDeps => ({ orders: { openOrders: async (userId) => { asked.push(userId); return [order]; } } });
  const context = (runContext: RunDeps, userId?: string) =>
    ({ runContext, ...(userId !== undefined ? { userId } : {}) }) as unknown as ToolExecutionContext;
  assert.deepEqual(await openOrdersTool.execute({}, context(deps("A-1"), "user-7")), { orders: ["A-1"] });
  assert.deepEqual(await openOrdersTool.execute({}, context(deps("B-1"))), { orders: ["B-1"] });
  assert.deepEqual(asked, ["user-7", "anonymous"]);
});
