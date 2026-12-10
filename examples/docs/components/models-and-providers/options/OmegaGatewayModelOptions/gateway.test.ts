// gatewayModel reads OMEGA_MODEL_PROVIDER_ID, OMEGA_MODEL, OMEGA_MODEL_BASE_URL and
// OMEGA_MODEL_API_KEY from `env`; options passed directly win over the variables.
import assert from "node:assert/strict";
import { test } from "node:test";
import { gatewayModel } from "@omega/core";
import { vendorReply, withReplay } from "@omega/core/testing";
import { modelRequest } from "../../model-request.ts";
import { main } from "./gateway.ts";

const reply = (url: string, model: string) => ({ request: { url, expect: { model } }, response: vendorReply("groq:openai/gpt-oss-120b", { text: "Lisbon." }) });

test("the four variables choose the id, model, endpoint and key", async () => {
  const env = {
    OMEGA_MODEL_PROVIDER_ID: "team-gateway",
    OMEGA_MODEL: "qwen2.5-7b-instruct",
    OMEGA_MODEL_BASE_URL: "https://llm.internal.example/v1",
    OMEGA_MODEL_API_KEY: "placeholder-key"
  };
  const { result, requests } = await withReplay({ exchanges: [reply("https://llm.internal.example/v1/chat/completions", "qwen2.5-7b-instruct")] }, () => main(env));
  assert.equal(result.content, "Lisbon.");
  assert.equal(requests[0]!.headers.authorization, "<redacted>");
});

test("defaults, and options that override the variables", async () => {
  const bare = gatewayModel({ env: {} });
  assert.equal(bare.id, "gateway");
  const { requests } = await withReplay({ exchanges: [reply("https://models.example/v1/chat/completions", "omega-default"), reply("https://other.internal.example/v1/chat/completions", "m2")] }, async () => {
    await gatewayModel({ env: {} }).generate(modelRequest());
    const overridden = gatewayModel({ env: { OMEGA_MODEL: "m1", OMEGA_MODEL_BASE_URL: "https://llm.internal.example/v1" }, id: "x", model: "m2", baseUrl: "https://other.internal.example/v1", apiKey: "k" });
    assert.equal(overridden.id, "x");
    await overridden.generate(modelRequest());
  });
  assert.equal("authorization" in requests[0]!.headers, false, "no key variable: no Authorization header");
  assert.equal(requests[1]!.headers.authorization, "<redacted>");
});
