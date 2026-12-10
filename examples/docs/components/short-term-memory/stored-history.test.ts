// A transcript stored as JSON and passed back as `history` reaches the vendor with its tool turns in
// the vendor's own format, and a session rebuilt from the stored id carries the same id.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./stored-history.ts";

const id = MODELS.openai;

test("a stored transcript with tool turns is sent back as history on the next request", async () => {
  const exchanges = [
    replyExchange(id, {
      id: "01",
      toolCalls: [{ id: "call_01", name: "look_up_flight", arguments: { flight: "TP123" } }]
    }),
    replyExchange(id, { id: "02", text: "TP123 leaves at 07:40." }),
    replyExchange(id, { id: "03", text: "You asked about TP123." }, {
      userIncludes: ["When does TP123 leave?", "Which flight did I ask about?"],
      toolResultIncludes: ["07:40"]
    })
  ];
  const { result, requests } = await withReplay({ exchanges }, main);

  // Both requests run in the session rebuilt from the stored id.
  assert.equal(result.first.sessionId, "thread-9");
  assert.equal(result.second.sessionId, "thread-9");

  // The stored transcript: question, tool call, tool result, answer, question, answer.
  assert.deepEqual(
    result.stored.map((message) => message.role),
    ["user", "assistant", "tool", "assistant", "user", "assistant"]
  );
  assert.equal(result.stored[1]!.toolCalls?.[0]?.name, "look_up_flight");

  // The third request carries the first request's tool turn in OpenAI's own format: the call as a
  // `function_call` item and its result as a `function_call_output` item with the same call id.
  const input = requests[2]!.body.input as Array<Record<string, unknown>>;
  const call = input.find((item) => item.type === "function_call");
  const output = input.find((item) => item.type === "function_call_output");
  assert.equal(call?.name, "look_up_flight");
  assert.equal(call?.call_id, "call_01");
  assert.equal(output?.call_id, "call_01");
  assert.match(String(output?.output), /07:40/);
  assert.deepEqual(requests[2]!.view.messages.map((m) => `${m.role}: ${m.text}`), [
    "user: When does TP123 leave?",
    "assistant: TP123 leaves at 07:40.",
    "user: Which flight did I ask about?"
  ]);
  assert.equal(requests[2]!.view.system, "Answer in one sentence.");
});
