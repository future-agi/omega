// The client object reaches the tool through the closure, and the user id through the run's
// context: the client is asked about user-7, and the model sees that user's order.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./inject-client-no-key.ts";
import { openOrdersTool } from "./inject-client.ts";
import type { ToolExecutionContext } from "@omega/core";

test("the tool uses the client it closed over, for the run's user", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, asked } = await main();
  assert.deepEqual(asked, ["user-7"]);
  assert.deepEqual(result.toolResults[0]?.content, { orders: ["A-1042"] });
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "answer: You have one open order, A-1042.",
    "client asked about: user-7"
  ]);
});

test("two tools made from two clients each use their own, and a run without a user asks for anonymous", async () => {
  const asked: string[] = [];
  const client = (order: string) => ({ openOrders: async (userId: string) => { asked.push(userId); return [order]; } });
  const context = (userId?: string) => ({ ...(userId !== undefined ? { userId } : {}) }) as unknown as ToolExecutionContext;
  assert.deepEqual(await openOrdersTool(client("A-1")).execute({}, context("user-7")), { orders: ["A-1"] });
  assert.deepEqual(await openOrdersTool(client("B-1")).execute({}, context()), { orders: ["B-1"] });
  assert.deepEqual(asked, ["user-7", "anonymous"]);
});
