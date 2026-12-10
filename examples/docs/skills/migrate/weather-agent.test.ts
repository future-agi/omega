// The migration skills' After code, run against inline OpenAI replies: no key, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./weather-agent.ts";

test("the ported agent calls get_weather, then answers from its result", async (t) => {
  t.mock.method(console, "log", () => {});
  const fixture = {
    exchanges: [
      replyExchange(
        MODELS.openai,
        { toolCalls: [{ id: "call_1", name: "get_weather", arguments: { city: "Lisbon" } }] },
        { tools: ["get_weather"], userIncludes: ["weather in Lisbon"] }
      ),
      replyExchange(MODELS.openai, { text: "Lisbon is sunny, 24 degrees." }, { toolResultIncludes: ["sunny, 24 degrees"] })
    ]
  };
  const { result, requests } = await withReplay(fixture, main);

  assert.equal(result.content, "Lisbon is sunny, 24 degrees.");
  assert.deepEqual(result.toolResults.map((r) => [r.name, r.ok]), [["get_weather", true]]);
  assert.equal(requests.length, 2);
});
