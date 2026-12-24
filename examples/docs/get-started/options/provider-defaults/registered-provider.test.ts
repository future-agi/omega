// The registered provider sends the quickstart agent's requests with no service tier and no reasoning summary, and the
// option turns off the summary a reasoning model string would ask for.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createProviderFromModel, modelProviderDefaults } from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { RECORDED } from "../../hello-no-key.ts";
import { main } from "./registered-provider.ts";

test("the registered provider's requests carry no service tier and no reasoning", async (t) => {
  t.mock.method(console, "log", () => {});
  const { result, requests } = await withReplay({ exchanges: RECORDED }, () => main());
  assert.equal(result.content, "In Lisbon today it is sunny and 24 degrees.");
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.url, "https://api.openai.com/v1/responses");
    assert.equal(request.body.service_tier, undefined);
    assert.equal(request.body.reasoning, undefined);
  }
});

test("a reasoning model string names the reasoning summary as its one default, and the option turns it off", () => {
  const agent = { id: "weather", name: "Weather helper", instructions: "Answer.", model: "openai:o4-mini" };
  const on = modelProviderDefaults(createProviderFromModel("openai:o4-mini", { env: {} }), agent);
  assert.deepEqual(on?.defaults.map((entry) => entry.name), ["reasoningSummary"]);
  const off = modelProviderDefaults(createProviderFromModel("openai:o4-mini", { env: {}, providerDefaults: false }), agent);
  assert.deepEqual(off?.defaults, []);
});
