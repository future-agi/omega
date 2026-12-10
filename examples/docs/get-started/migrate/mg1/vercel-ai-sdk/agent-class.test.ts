// One agent definition, two calls: the app runs the default agent, then the same agent by id. The
// app's maxTurns applies to every call.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmega, createProviderFromModel } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as output } from "./agent-class-output.ts";
import { main, weatherAgent } from "./agent-class.ts";
import { twoForecasts } from "./replies.ts";

test("both calls run the same agent with its tool", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: twoForecasts() }, main);
  assert.equal(result.first.agentId, "weather-agent");
  assert.equal(result.second.agentId, "weather-agent");
  assert.deepEqual(requests.map((request) => request.view.tools), [["weather"], ["weather"], ["weather"], ["weather"]]);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "It is 72 degrees Fahrenheit in San Francisco.",
    "It is 72 degrees Fahrenheit in Oslo."
  ]);
});

test("maxTurns set on the app bounds each call's tool turns", async () => {
  const loop = (id: string) => replyExchange(MODELS.openai, {
    id, toolCalls: [{ id: `call_${id}`, name: "weather", arguments: { location: "Oslo" } }]
  });
  const exchanges = [loop("1"), loop("2"), replyExchange(MODELS.openai, { id: "3", text: "Mild." })];
  const { result, requests } = await withReplay({ exchanges }, () =>
    createOmega({ providers: [createProviderFromModel(MODELS.openai)], agents: [weatherAgent], maxTurns: 2 })
      .run("Weather in Oslo?")
  );
  assert.equal(result.content, "Mild.");
  assert.equal(requests.length, 3);
  assert.equal(requests[2]!.body.tool_choice, "none", "the call after the last tool turn has tools switched off");
});

test("the output script prints both answers", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [
    ["It is 72 degrees Fahrenheit in San Francisco."],
    ["It is 72 degrees Fahrenheit in Oslo."]
  ]);
});
