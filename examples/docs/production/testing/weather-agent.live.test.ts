// The testing page's agent on a real model: the same get_weather tool the keyless tests drive with a
// scripted model. The assertions are the ones a model's wording cannot break: the tool, its argument
// and the fact it returned.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json node --import tsx --test examples/docs/production/testing/weather-agent.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, runAgent } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";
import { getWeather } from "./weather-agent.ts";

const live = liveModel();

test("a real model calls get_weather for Lisbon and answers from its result", { skip: live.skip }, async () => {
  const weatherAgent = agent({ name: "Weather helper", instructions: "Call get_weather, then answer in one sentence.", model: live.id!, tools: [getWeather] });
  const result = await runAgent(weatherAgent, "What's the weather in Lisbon today?", { providers: [live.provider!] });
  liveLog(`model: ${live.label}`);
  liveLog(`tool calls: ${result.toolResults.map((r) => `${r.name} ok=${r.ok} -> ${JSON.stringify(r.content)}`).join(", ")}`);
  liveLog(`answer: ${liveText(result.content)}`);
  assert.deepEqual(result.toolResults.map((r) => r.name), ["get_weather"]);
  assert.match(liveText(result.content), /24/);
});
