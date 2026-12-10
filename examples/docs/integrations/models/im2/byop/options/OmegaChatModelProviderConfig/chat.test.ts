// createOmegaChatModelProvider: the descriptor it builds (with its defaults), what reaches the gateway,
// `supports` narrowing what the adapter accepts, and the spend-budget declarations it forwards.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { createOmegaChatModelProvider } from "@omega/model-chat-provider";
import { installGatewayStandIn, SERVICE } from "../../stand-in.ts";
import { main } from "./chat.ts";

test("the gateway provider: descriptor, request and answer", async (t) => {
  const gateway = installGatewayStandIn();
  t.after(() => gateway.restore());
  const { isChat, descriptor, result } = await main("gateway-key");
  assert.equal(isChat, true);
  assert.deepEqual(descriptor, {
    id: "team-gateway",
    supports: ["text"],
    providerKind: "chat-completions-compatible",
    providerModel: "qwen2.5-7b-instruct",
    credentialRef: "TEAM_GATEWAY_KEY",
    packageId: "@acme/team-gateway",
    adapterFamily: "chat-compatible",
    metadata: {
      team: "support",
      providerKit: "model-chat-provider",
      endpointStyle: "chat",
      model: "qwen2.5-7b-instruct",
      baseUrlRef: SERVICE,
      package: "@acme/team-gateway",
      adapterFamily: "chat-compatible",
      providerKind: "chat-completions-compatible",
      concreteProviderPackage: "@acme/team-gateway",
      credentialRef: "TEAM_GATEWAY_KEY"
    }
  });
  assert.equal(result.content, "Lisbon is the capital of Portugal.");
  const [request] = gateway.requests;
  assert.equal(request!.url, `${SERVICE}/chat/completions`);
  assert.equal(request!.headers.authorization, "Bearer gateway-key");
  assert.equal(request!.body.stream, true, "the adapter streams through the wrapped provider");
  assert.equal("metadata" in request!.body, false, "metadata stays in the descriptor");
});

test("defaults, forwarded declarations, and supports narrowing the inner provider", async () => {
  const plain = createOmegaChatModelProvider({ baseUrl: SERVICE, model: "qwen2.5-7b-instruct" });
  assert.equal(plain.id, "chat-model-provider");
  assert.equal(plain.descriptor.providerKind, "chat-completions-compatible");
  assert.equal(plain.descriptor.packageId, "@omega/model-chat-provider");
  assert.equal(plain.descriptor.adapterFamily, "chat-compatible");
  assert.deepEqual(plain.supports, ["text", "image"]);
  assert.equal(plain.honorsMaxOutputTokens, true);
  assert.equal(plain.billing, "paid");
  assert.equal(typeof plain.hardBudget?.estimateInputTokens, "function");

  const textOnly = createOmegaChatModelProvider({ baseUrl: SERVICE, model: "qwen2.5-7b-instruct", supports: ["text"] });
  const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
  await assert.rejects(
    runAgent({ name: "A", instructions: "Describe.", model: textOnly.id },
      [{ type: "image", mimeType: "image/png", data: pixel }], { providers: [textOnly] }),
    /does not support required modalities: image/
  );
});
