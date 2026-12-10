// createOmegaChatModelProviderFromEnv: which variables it reads, their fallbacks, options over
// variables, an option passed on to the provider, and the errors when the endpoint or model is missing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { createOmegaChatModelProviderFromEnv } from "@omega/model-chat-provider";
import { installGatewayStandIn, SERVICE } from "../../stand-in.ts";
import { fromDeployment } from "./from-env.ts";

const ENV = {
  OMEGA_MODEL_BASE_URL: SERVICE,
  OMEGA_MODEL: "qwen2.5-7b-instruct",
  OMEGA_MODEL_PROVIDER_ID: "team-gateway",
  TEAM_GATEWAY_KEY: "gateway-key"
};

test("the deployment's variables name the endpoint, model, id and key", async (t) => {
  const gateway = installGatewayStandIn();
  t.after(() => gateway.restore());
  const provider = fromDeployment(ENV);
  assert.equal(provider.id, "team-gateway");
  assert.equal(provider.descriptor.credentialRef, "TEAM_GATEWAY_KEY");
  const result = await runAgent({ name: "A", instructions: "Answer.", model: provider.id }, "What is the capital of Portugal?", { providers: [provider] });
  assert.equal(result.content, "Lisbon is the capital of Portugal.");
  assert.equal(gateway.requests[0]!.url, `${SERVICE}/chat/completions`);
  assert.equal(gateway.requests[0]!.headers.authorization, "Bearer gateway-key");
  assert.equal(gateway.requests[0]!.body.model, "qwen2.5-7b-instruct");
  assert.equal(gateway.requests[0]!.headers["x-team"], "support", "other options are passed on to the provider");
});

test("fallbacks: MODEL_SERVING_BASE_URL, OMEGA_MODEL_API_KEY and the default id", () => {
  const provider = createOmegaChatModelProviderFromEnv({
    env: { MODEL_SERVING_BASE_URL: SERVICE, OMEGA_MODEL: "qwen2.5-7b-instruct", OMEGA_MODEL_API_KEY: "k" }
  });
  assert.equal(provider.id, "chat-model-provider");
  assert.equal(provider.descriptor.credentialRef, "OMEGA_MODEL_API_KEY");
  assert.equal(provider.descriptor.metadata?.baseUrlRef, SERVICE);
});

test("options win over variables", () => {
  const provider = createOmegaChatModelProviderFromEnv({ env: ENV, model: "qwen3-32b", id: "override" });
  assert.equal(provider.id, "override");
  assert.equal(provider.descriptor.providerModel, "qwen3-32b");
});

test("a missing endpoint or model throws when the provider is built", () => {
  assert.throws(() => createOmegaChatModelProviderFromEnv({ env: { OMEGA_MODEL: "m" } }),
    /Omega chat model provider requires baseUrl or OMEGA_MODEL_BASE_URL\./);
  assert.throws(() => createOmegaChatModelProviderFromEnv({ env: { OMEGA_MODEL_BASE_URL: SERVICE } }),
    /Omega chat model provider requires model or OMEGA_MODEL\./);
});
