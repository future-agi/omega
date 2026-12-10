// OmegaAppOptions registries, defaultAgent and agentId.
import assert from "node:assert/strict";
import { test } from "node:test";
import { withReplay } from "@omega/core/testing";
import { answer } from "../../replies.ts";
import { main } from "./registries.ts";

test("the default agent, an agent by name or option, an unknown id, and a registry without echo", async () => {
  const { result, requests } = await withReplay({ exchanges: [answer("It shipped.", "01"), answer("It shipped.", "02")] }, main);

  assert.equal(result.byDefault.agentId, "offline");
  assert.equal(result.byDefault.content, "Echo: Where is order A-1042?", "a list of providers always adds echo");
  assert.equal(result.hasEcho, true);
  assert.equal(result.byName.agentId, "support");
  assert.equal(result.byOption.agentId, "support");
  assert.equal(requests.length, 2, "only the two support runs called the vendor");
  assert.equal(result.unknown, "Unknown agent: nobody");
  assert.equal(result.noEcho, "Agent contract blocked:\n$.model: No provider is registered for model 'echo'. Register a provider matching the agent's model id: providers: [model] for createOmega/runAgent, or registry.register(model) on a ProviderRegistry for createAgentContract/OmegaRuntime. runAgent's providerFromModel is consulted only for vendor:model ids when no providers are given.");
});
