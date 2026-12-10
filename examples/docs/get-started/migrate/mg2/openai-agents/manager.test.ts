// agent.asTool(): the orchestrator's tool call runs the Spanish agent as its own run, the tool result
// carries the specialist's answer, and the orchestrator answers from it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./manager.ts";

const MODEL = "openai:gpt-4o-mini";

test("the specialist runs inside the tool call, and the manager answers", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const exchanges = [
    replyExchange(MODEL, {
      id: "01",
      toolCalls: [{ id: "call_01", name: "translate_to_spanish", arguments: { text: "Hello, how are you?" } }]
    }, { tools: ["translate_to_spanish"] }),
    replyExchange(MODEL, { id: "02", text: "Hola, ¿cómo estás?" }, {
      tools: [],
      system: "You translate the user's message to Spanish.",
      userIncludes: ["Hello, how are you?"]
    }),
    replyExchange(MODEL, { id: "03", text: "In Spanish: Hola, ¿cómo estás?" }, {
      toolResultIncludes: ["Hola, ¿cómo estás?"]
    })
  ];
  const { result, requests } = await withReplay({ exchanges }, main);

  assert.equal(requests.length, 3);
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.content]), [
    ["translate_to_spanish", { spanish: "Hola, ¿cómo estás?" }]
  ]);
  assert.equal(result.content, "In Spanish: Hola, ¿cómo estás?");
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [["In Spanish: Hola, ¿cómo estás?"]]);
});
