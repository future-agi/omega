// The createProviderFromModel options on integrations/models/openrouter: a key from your secret
// store, your own fetch, one provider per tenant, and the provider registered with an app.
import { agent, createOmega, createProviderFromModel } from "@omega/core";

export async function main(keyFromYourVault: string, fetchThroughProxy: typeof fetch) {
  const openrouter = createProviderFromModel("openrouter:qwen/qwen3-coder", {
    apiKey: keyFromYourVault, // (1)
    fetch: fetchThroughProxy // (2)
  });
  const app = createOmega({
    providers: [openrouter], // (3)
    agents: [
      agent({ name: "Helper", instructions: "Answer in one sentence.", model: openrouter.id })
    ]
  });
  return app.run("What is the capital of Portugal?");
}

export function openrouterForTenant(settings: Record<string, string | undefined>) {
  return createProviderFromModel("openrouter:qwen/qwen3-coder", { env: settings }); // (4)
}

if (process.argv[1] === import.meta.filename) await main(process.env.OPENROUTER_API_KEY ?? "", fetch);
