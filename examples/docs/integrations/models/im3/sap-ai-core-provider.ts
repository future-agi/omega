// The provider example under "Options" on integrations/models/sap-ai-core: a resource group and a
// deployment of your own, and the orchestration service's JSON mode.
import { createSapAiCoreChatProvider, runAgent } from "@omega/core";

export function sapForTeam(serviceKey: string) {
  return createSapAiCoreChatProvider({
    model: "amazon--nova-pro", // (1)
    serviceKey, // (2)
    resourceGroup: "team-a", // (3)
    deploymentId: "d0a1b2c3", // (4)
    responseFormat: { type: "json_object" } // (5)
  });
}

export async function main(serviceKey: string) {
  const sap = sapForTeam(serviceKey);
  const result = await runAgent(
    { name: "Extractor", instructions: "Answer with a JSON object.", model: sap.id }, // (6)
    "Which city is the capital of Portugal?",
    { providers: [sap] }
  );
  console.log(result.content);
  return result;
}
