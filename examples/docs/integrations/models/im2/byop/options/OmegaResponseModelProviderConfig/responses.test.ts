// createOmegaResponseModelProvider: its descriptor and defaults, and the Responses fields it sends,
// `metadata` included (it goes both to the descriptor and to the request).
import assert from "node:assert/strict";
import { test } from "node:test";
import { createOmegaResponseModelProvider } from "@omega/model-response-provider";
import { installGatewayStandIn, SERVICE } from "../../stand-in.ts";
import { main } from "./responses.ts";

test("the Responses provider: descriptor, request fields and answer", async (t) => {
  const gateway = installGatewayStandIn();
  t.after(() => gateway.restore());
  const { isResponses, descriptor, result } = await main("gateway-key");
  assert.equal(isResponses, true);
  assert.equal(descriptor.providerKind, "responses-compatible");
  assert.equal(descriptor.adapterFamily, "response-compatible");
  assert.equal(descriptor.packageId, "@omega/model-response-provider");
  assert.equal(descriptor.metadata?.team, "support");
  assert.equal(descriptor.metadata?.endpointStyle, "response");
  assert.equal(result.content, "Lisbon is the capital of Portugal.");
  const [request] = gateway.requests;
  assert.equal(request!.url, `${SERVICE}/responses`);
  assert.equal(request!.headers.authorization, "Bearer gateway-key");
  assert.equal(request!.body.store, false);
  assert.deepEqual(request!.body.metadata, { team: "support" });
  assert.equal(request!.body.max_output_tokens, 800);
});

test("defaults", () => {
  const plain = createOmegaResponseModelProvider({ baseUrl: SERVICE, model: "qwen3-32b" });
  assert.equal(plain.id, "response-model-provider");
  assert.deepEqual(plain.supports, ["text", "image", "file"]);
  assert.equal(plain.billing, "paid");
});
