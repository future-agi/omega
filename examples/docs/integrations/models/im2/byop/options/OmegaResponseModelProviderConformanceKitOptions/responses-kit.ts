// runOmegaResponseModelProviderConformanceKit on integrations/models/bring-your-own-provider-options:
// build the Responses provider and certify it in one call.
import { runOmegaResponseModelProviderConformanceKit } from "@omega/model-response-provider";

export async function main(apiKey: string) {
  return runOmegaResponseModelProviderConformanceKit({
    baseUrl: "https://llm.internal.example/v1",
    model: "qwen3-32b",
    apiKey, // (1)
    credentialRef: "TEAM_GATEWAY_KEY",
    store: false, // (2)
    reasoningEffort: "low" // (3)
  });
}
