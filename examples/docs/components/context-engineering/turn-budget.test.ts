// What the runtime adds near maxTurns (3 here): [BUDGET] on the last two turns, then, because the
// third turn still called a tool, a fourth request with [FINAL RESPONSE REQUIRED] and tool_choice
// "none". Neither message is kept in the run's transcript.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./turn-budget.ts";

test("turn-limit messages are added to single requests only", async () => {
  const model = "openai:gpt-4o-mini";
  const call = (id: string, topic: string) =>
    replyExchange(model, { id, toolCalls: [{ id: `call_${id}`, name: "look_up", arguments: { topic } }] });
  const exchanges = [
    call("01", "Lisbon"),
    call("02", "Oporto"),
    call("03", "Faro"),
    replyExchange(model, { id: "04", text: "All three are cities in Portugal." })
  ];
  const { result, requests } = await withReplay({ exchanges }, main);
  const base = "Look things up, then answer.";
  const budget = (n: number) =>
    `${base}\n\n[BUDGET] ${n} turn${n === 1 ? "" : "s"} remain in this run. STOP exploring and CONCLUDE NOW.`;

  assert.equal(requests[0]!.view.system, base);
  assert.ok(requests[1]!.view.system.startsWith(budget(2)), requests[1]!.view.system);
  assert.ok(requests[2]!.view.system.startsWith(budget(1)), requests[2]!.view.system);
  assert.equal(
    requests[3]!.view.system,
    `${base}\n\n[FINAL RESPONSE REQUIRED] Tool execution is complete. Answer the user now from the ` +
      "evidence already in the conversation. Do not call tools, describe future work, or leave the response empty."
  );
  assert.equal(requests[3]!.body.tool_choice, "none");
  assert.equal(result.content, "All three are cities in Portugal.");
  assert.ok(result.messages.every((m) => typeof m.content !== "string" || !/\[(BUDGET|FINAL)/.test(m.content)));
});
