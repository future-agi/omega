// createOmegaResponseModelProviderFromEnv on integrations/models/bring-your-own-provider-options: the
// Responses endpoint configured by the deployment's variables, including effort and output cap.
import { createOmegaResponseModelProviderFromEnv } from "@omega/model-response-provider";

export function fromDeployment(env: Record<string, string | undefined> = process.env) {
  return createOmegaResponseModelProviderFromEnv({
    env, // (1)
    apiKeyEnv: "TEAM_GATEWAY_KEY", // (2)
    store: false // (3)
  });
}

export async function main() {
  return fromDeployment().descriptor;
}
