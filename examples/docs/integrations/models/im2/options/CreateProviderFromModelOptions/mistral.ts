// The createProviderFromModel options on integrations/models/mistral: a key from your secret store,
// your own fetch, one provider per tenant, and the provider registered with an app.
import { agent, createOmega, createProviderFromModel } from "@omega/core";

export async function main(keyFromYourVault: string, fetchThroughProxy: typeof fetch) {
  const mistral = createProviderFromModel("mistral:mistral-large-latest", {
    apiKey: keyFromYourVault, // (1)
    fetch: fetchThroughProxy // (2)
  });
  const app = createOmega({
    providers: [mistral], // (3)
    agents: [
      agent({ name: "Helper", instructions: "Answer in one sentence.", model: mistral.id })
    ]
  });
  return app.run("What is the capital of Portugal?");
}

export function mistralForTenant(settings: Record<string, string | undefined>) {
  return createProviderFromModel("mistral:mistral-large-latest", { env: settings }); // (4)
}

if (process.argv[1] === import.meta.filename) await main(process.env.MISTRAL_API_KEY ?? "", fetch);
