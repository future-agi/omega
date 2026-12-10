// The descriptor fields of createOmegaModelProviderAdapter on integrations/models/bring-your-own-provider:
// an adapter around a client SDK, described for the conformance evidence.
import { messageToText } from "@omega/core";
import {
  createOmegaModelProviderAdapter,
  isOmegaModelProviderAdapter,
  runOmegaModelProviderConformanceKit
} from "@omega/model-provider-adapter";

/** The client SDK of your model service. */
export interface CompletionClient {
  complete(input: { model: string; prompt: string }): Promise<{ text: string }>;
}

export function acmeModel(client: CompletionClient) {
  return createOmegaModelProviderAdapter({
    id: "acme:assist-2",
    providerKind: "acme-complete", // (1)
    providerModel: "assist-2", // (2)
    credentialRef: "ACME_API_KEY", // (3)
    packageId: "@acme/omega-provider", // (4)
    adapterFamily: "acme", // (5)
    metadata: { region: "eu-west-1" }, // (6)
    async generate({ request, descriptor }) { // (7)
      const prompt = request.messages.map((m) => messageToText(m)).join("\n");
      const { text } = await client.complete({ model: descriptor.providerModel!, prompt });
      return { content: text };
    }
  });
}

export async function main(client: CompletionClient) {
  const model = acmeModel(client);
  const kit = await runOmegaModelProviderConformanceKit({ provider: model, live: true });
  const isAdapter = isOmegaModelProviderAdapter(model); // (8)
  return { isAdapter, descriptor: model.descriptor, kit };
}
