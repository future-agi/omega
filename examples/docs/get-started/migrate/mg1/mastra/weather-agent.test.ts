// The ported Mastra agent runs by id with its tool; a Mastra-style "provider/model" string is not a
// model id here, and the run is refused before any request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { main as output } from "./weather-agent-output.ts";
import { WEATHER, WEATHER_ANSWER } from "./replies.ts";
import { main } from "./weather-agent.ts";

test("app.run by agent id runs the tool and answers from its result", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: WEATHER }, main);
  assert.equal(result.agentId, "weather-agent");
  assert.equal(result.content, WEATHER_ANSWER);
  assert.deepEqual(result.toolResults[0]!.content, { location: "San Francisco", temperatureCelsius: 21, conditions: "sunny" });
  assert.equal(
    requests[0]!.view.system,
    "You are a helpful weather assistant. Use get-weather for current weather data."
  );
});

test("the output script prints the answer", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments), [[WEATHER_ANSWER]]);
});

test("a provider/model string is refused: use vendor:model", async () => {
  await assert.rejects(
    runAgent({ name: "Weather Agent", instructions: "Hi.", model: "openai/gpt-4o-mini" }, "Weather in SF"),
    /No provider is registered for model 'openai\/gpt-4o-mini'/
  );
});
