// createOmegaResponseModelProviderFromEnv: the OMEGA_MODEL_* variables, including reasoning effort and
// the output cap, and the error when the endpoint is missing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { createOmegaResponseModelProviderFromEnv } from "@omega/model-response-provider";
import { installGatewayStandIn, SERVICE } from "../../stand-in.ts";
import { fromDeployment } from "./from-env.ts";

test("the variables set the endpoint, key, effort and output cap", async (t) => {
  const gateway = installGatewayStandIn();
  t.after(() => gateway.restore());
  const provider = fromDeployment({
    OMEGA_MODEL_BASE_URL: SERVICE,
    OMEGA_MODEL: "qwen3-32b",
    TEAM_GATEWAY_KEY: "gateway-key",
    OMEGA_MODEL_REASONING_EFFORT: "low",
    OMEGA_MODEL_MAX_OUTPUT_TOKENS: "600"
  });
  assert.equal(provider.id, "response-model-provider");
  await runAgent({ name: "A", instructions: "Answer.", model: provider.id }, "What is the capital of Portugal?", { providers: [provider] });
  const [request] = gateway.requests;
  assert.equal(request!.headers.authorization, "Bearer gateway-key");
  assert.deepEqual(request!.body.reasoning, { effort: "low" });
  assert.equal(request!.body.max_output_tokens, 600);
  assert.equal(request!.body.store, false);
});

test("an output cap that is not a positive number is ignored; a missing endpoint throws", async (t) => {
  const gateway = installGatewayStandIn();
  t.after(() => gateway.restore());
  const provider = fromDeployment({ OMEGA_MODEL_BASE_URL: SERVICE, OMEGA_MODEL: "qwen3-32b", OMEGA_MODEL_MAX_OUTPUT_TOKENS: "lots" });
  await runAgent({ name: "A", instructions: "Answer.", model: provider.id }, "Hi", { providers: [provider] });
  assert.equal("max_output_tokens" in gateway.requests[0]!.body, false);
  assert.throws(() => fromDeployment({ OMEGA_MODEL: "qwen3-32b" }), /Omega response model provider requires baseUrl or OMEGA_MODEL_BASE_URL\./);
});
