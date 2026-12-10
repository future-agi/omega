// The repro template of help/get-help runs keyless, and the scripted model fails loudly when the
// run asks for more replies than the script holds, so a looping agent shows up in the report.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { lookupOrder, main } from "./bug-repro.ts";

test("the template prints the tool result and the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    'tool lookup_order ok=true -> {"id":"A-42","status":"shipped"}',
    "answer: Order A-42 has shipped."
  ]);
  assert.equal(result.toolResults.length, 1);
});

test("a run that needs one reply more than the script holds fails with the script's message", async () => {
  const model = scriptedModel({
    turns: [{ toolCalls: [{ id: "c1", name: "lookup_order", arguments: { id: "A-42" } }] }]
  });
  const agent = { name: "Repro", instructions: "x", model: "scripted", tools: [lookupOrder] };
  await assert.rejects(runAgent(agent, "Where is A-42?", { providers: [model] }), /script exhausted/);
});
