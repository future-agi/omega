// createOmegaChatModelProviderFromEnv on integrations/models/bring-your-own-provider-options: the
// same gateway configured by the deployment's variables.
import { createOmegaChatModelProviderFromEnv } from "@omega/model-chat-provider";

export function fromDeployment(env: Record<string, string | undefined> = process.env) {
  return createOmegaChatModelProviderFromEnv({
    env, // (1)
    apiKeyEnv: "TEAM_GATEWAY_KEY", // (2)
    defaultHeaders: { "x-team": "support" } // (3)
  });
}

export async function main() {
  return fromDeployment().descriptor;
}
