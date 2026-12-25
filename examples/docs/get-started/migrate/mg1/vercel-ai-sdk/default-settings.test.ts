// The wrapper adds temperature 0.2 to a request that has none, and keeps one the agent sets.
import assert from "node:assert/strict";
import { test } from "node:test";
import { agent, createProviderFromModel, runAgent } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main, withDefaultTemperature } from "./default-settings.ts";
import { NAME } from "./replies.ts";

test("the vendor receives temperature 0.2", async (t) => {
  t.mock.method(console, "log", () => {});
  const exchanges = [replyExchange(MODELS.anthropic, { text: NAME }, { body: { temperature: 0.2 } })];
  const { result } = await withReplay({ exchanges }, main);
  assert.equal(result.content, NAME);
});

test("an agent's own temperature wins over the default", async () => {
  const exchanges = [replyExchange(MODELS.anthropic, { text: NAME }, { body: { temperature: 0.9 } })];
  await withReplay({ exchanges }, () => {
    const model = withDefaultTemperature(createProviderFromModel(MODELS.anthropic), 0.2);
    const namer = agent({ name: "Namer", instructions: "Answer with one name.", model: model.id });
    const hot = { ...namer, spec: { ...namer.spec, temperature: 0.9 } };
    return runAgent(hot, "Name a bakery.", { providers: [model] });
  });
});
