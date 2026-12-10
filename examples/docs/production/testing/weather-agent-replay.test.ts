// Wire replay: the same agent, unchanged, on the real OpenAI provider code, served recorded responses
// in OpenAI's own wire format. The test asserts what went over the wire.
import assert from "node:assert/strict";
import { test } from "node:test";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./weather-agent.ts";

test("the OpenAI request carries the tool, then the tool's result", async () => {
  const exchanges = [
    replyExchange("openai:gpt-4o-mini", {
      id: "01",
      toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Lisbon" } }]
    }), // (1)
    replyExchange(
      "openai:gpt-4o-mini",
      { id: "02", text: "In Lisbon today it is sunny, 24 °C." },
      { toolResultIncludes: ["sunny, 24 °C"] } // (2)
    )
  ];
  const { result, requests } = await withReplay({ exchanges }, main); // (3)

  assert.equal(requests[0]!.url, "https://api.openai.com/v1/responses"); // (4)
  assert.equal(requests[0]!.view.system, "Call get_weather, then answer in one sentence.");
  assert.deepEqual(requests[0]!.view.tools, ["get_weather"]);
  assert.equal(requests[0]!.body.stream, true, "the runtime streams by default");
  assert.equal(result.content, "In Lisbon today it is sunny, 24 °C.");
});
