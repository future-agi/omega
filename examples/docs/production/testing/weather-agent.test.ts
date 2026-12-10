// A keyless test of the weather agent: a scripted model replaces OpenAI, and the test asserts what
// the agent did, not only that it ran.
import assert from "node:assert/strict";
import { test } from "node:test";
import { lastToolOutputs, scriptedModel } from "@omega/core/testing";
import { main } from "./weather-agent.ts";

test("calls get_weather for Lisbon, then answers from what it returned", async () => {
  const model = scriptedModel({
    id: "openai:gpt-4o-mini",
    turns: [
      { toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Lisbon" } }] }, // (1)
      (request) => {
        const [weather] = lastToolOutputs(request); // (2)
        return `In Lisbon today it is ${weather!.output.forecast}.`;
      }
    ]
  });

  const result = await main({ providerFromModel: () => model }); // (3)

  assert.deepEqual(model.requests[0]!.tools.map((t) => t.name), ["get_weather"]); // (4)
  assert.deepEqual(result.toolResults.map((call) => [call.name, call.ok, call.content]), [
    ["get_weather", true, { city: "Lisbon", forecast: "sunny, 24 °C" }]
  ]);
  assert.equal(result.content, "In Lisbon today it is sunny, 24 °C.");
  assert.equal(model.calls, 2); // (5)
});
