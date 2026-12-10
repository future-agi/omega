// runOmegaChatModelProviderConformanceKit on integrations/models/bring-your-own-provider-options: build
// the gateway provider and certify it in one call.
import { runOmegaChatModelProviderConformanceKit } from "@omega/model-chat-provider";

export async function main(apiKey: string) {
  return runOmegaChatModelProviderConformanceKit({
    baseUrl: "https://llm.internal.example/v1",
    model: "qwen2.5-7b-instruct",
    apiKey, // (1)
    credentialRef: "TEAM_GATEWAY_KEY", // (2)
    requiredModalities: ["text", "image"], // (3)
    timeoutMs: 20_000 // (4)
  });
}
