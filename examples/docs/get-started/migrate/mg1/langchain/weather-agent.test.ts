// The ported LangChain quickstart agent: the tool runs with the model's arguments, the model reads
// its result, and the request carries the instructions, the tool and its JSON Schema.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { main as output } from "./weather-agent-output.ts";
import { WEATHER, WEATHER_ANSWER } from "./replies.ts";
import { main } from "./weather-agent.ts";

test("the tool runs, and the answer comes from its result", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: WEATHER }, main);
  assert.equal(result.content, WEATHER_ANSWER);
  assert.equal(result.toolResults.length, 1);
  assert.equal(result.toolResults[0]!.ok, true);
  assert.equal(result.toolResults[0]!.content, "It's always sunny in San Francisco!");
  assert.equal(requests.length, 2);
  assert.equal(requests[1]!.view.toolResults[0]!.output, JSON.stringify("It's always sunny in San Francisco!"));
});

test("the model is shown the instructions and the tool's JSON Schema, description included", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await withReplay({ exchanges: WEATHER }, main);
  const tools = requests[0]!.body.tools as { name: string; parameters: unknown }[];
  assert.equal(requests[0]!.view.system, "Answer weather questions. Use get_weather.");
  assert.deepEqual(tools.map((tool) => tool.name), ["get_weather"]);
  assert.deepEqual(tools[0]!.parameters, {
    type: "object",
    properties: { city: { type: "string", description: "The city to get the weather for" } },
    required: ["city"],
    additionalProperties: false
  });
});

test("the output script prints the tool result and the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ['tool get_weather ok=true -> "It\'s always sunny in San Francisco!"'],
    [`answer: ${WEATHER_ANSWER}`]
  ]);
});

test("a model name with no vendor prefix is refused before any request", async () => {
  const { runAgent } = await import("@omega/core");
  await assert.rejects(
    runAgent({ name: "Weather agent", instructions: "Hi.", model: "gpt-4o-mini" }, "Hello"),
    /No provider is registered for model 'gpt-4o-mini'/
  );
});
