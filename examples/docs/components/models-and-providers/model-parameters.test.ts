// temperature reaches the wire from the spec; reasoning effort from the provider's options. A
// temperature passed where agent() is expected is copied onto the spec and sent too.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, type DefineAgentOptions } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main } from "./model-parameters.ts";

test("spec temperature and provider reasoningEffort are sent; neither is sent when unset", async () => {
  const { result, requests } = await withReplay({
    exchanges: [
      replyExchange(MODELS.anthropic, { text: "Crumb & Co." }, { body: { temperature: 0.2 } }),
      replyExchange(MODELS.google, { text: "Rise Up." }, { body: { reasoning_effort: "low" } })
    ]
  }, main);
  assert.equal(result.withTemperature.content, "Crumb & Co.");
  assert.equal(result.withEffort.content, "Rise Up.");
  assert.equal("thinking" in requests[0]!.body, false, "no reasoning effort unless the provider sets one");
  assert.equal("temperature" in requests[1]!.body, false, "no temperature unless the spec sets one");
});

test("a temperature given to runAgent's agent options is copied onto the spec and sent", async () => {
  const options: DefineAgentOptions = { name: "Namer", instructions: "Answer with one name.", model: MODELS.anthropic, temperature: 0.2 };
  const { requests } = await withReplay(
    { exchanges: [replyExchange(MODELS.anthropic, { text: "Crumb & Co." }, { body: { temperature: 0.2 } })] },
    () => runAgent(options, "Name a bakery.")
  );
  assert.equal(requests[0]!.body.temperature, 0.2);
});
