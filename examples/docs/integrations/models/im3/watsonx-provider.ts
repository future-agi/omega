// The provider example under "Options" on integrations/models/watsonx: a deployment space instead of
// a project, and a bearer token your own code mints instead of the IBM Cloud key exchange.
import { createWatsonxChatProvider, runAgent } from "@omega/core";

export function watsonxInSpace(spaceId: string, mintToken: () => Promise<string>) {
  return createWatsonxChatProvider({
    model: "ibm/granite-4-h-small",
    spaceId, // (1)
    token: mintToken, // (2)
    baseUrl: "https://eu-de.ml.cloud.ibm.com" // (3)
  });
}

export async function main(spaceId: string, mintToken: () => Promise<string>) {
  const watsonx = watsonxInSpace(spaceId, mintToken);
  const result = await runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: watsonx.id }, // (4)
    "What is the capital of Portugal?",
    { providers: [watsonx] }
  );
  console.log(result.content);
  return result;
}
