// The scripted model drives the real runtime: the tool runs, and its result reaches turn 2.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./keyless.ts";

test("a scripted model runs the tool loop with no key, and records what it was shown", async () => {
  const { result, requests } = await main();

  assert.equal(result.content, "27 + 15 = 42.");
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0]!.tools.map((schema) => schema.name), ["add"]);
  const toolTurn = requests[1]!.messages.find((message) => message.role === "tool");
  assert.ok(toolTurn, "turn 2 carries the tool result");
  assert.match(JSON.stringify(toolTurn.content), /42/);
  assert.deepEqual(result.toolResults.map((r) => r.ok), [true]);
});
