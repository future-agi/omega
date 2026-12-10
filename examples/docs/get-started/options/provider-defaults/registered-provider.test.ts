// The registered provider sends the quickstart agent's requests with no priority tier, while the same model string
// without the option sends it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderFromModel, modelProviderDefaults } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { RECORDED } from "../../hello-no-key.ts";
import { main } from "./registered-provider.ts";

test("providerDefaults: false keeps the priority tier off the registered provider's requests", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, () => main());
  assert.equal(result.content, "In Lisbon today it is sunny and 24 degrees.");
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.url, "https://api.openai.com/v1/responses");
    assert.equal(request.body.service_tier, undefined);
  }
});

test("the same model string without the option names the priority tier as a default", () => {
  const agent = { id: "weather", name: "Weather helper", instructions: "Answer.", model: "openai:gpt-4o-mini" };
  const on = modelProviderDefaults(createProviderFromModel("openai:gpt-4o-mini", { env: {} }), agent);
  assert.deepEqual(on?.defaults.map((entry) => entry.name), ["serviceTier"]);
  const off = modelProviderDefaults(createProviderFromModel("openai:gpt-4o-mini", { env: {}, providerDefaults: false }), agent);
  assert.deepEqual(off?.defaults, []);
});
