// The createProviderFromModel options on integrations/models/groq: a key from your secret store,
// your own fetch, one provider per tenant, and the provider registered with an app.
import { agent, createOmega, createProviderFromModel } from "@omega/core";

export async function main(keyFromYourVault: string, fetchThroughProxy: typeof fetch) {
  const groq = createProviderFromModel("groq:openai/gpt-oss-120b", {
    apiKey: keyFromYourVault, // (1)
    fetch: fetchThroughProxy // (2)
  });
  const app = createOmega({
    providers: [groq], // (3)
    agents: [
      agent({ name: "Helper", instructions: "Answer in one sentence.", model: groq.id })
    ]
  });
  return app.run("What is the capital of Portugal?");
}

export function groqForTenant(settings: Record<string, string | undefined>) {
  return createProviderFromModel("groq:openai/gpt-oss-120b", { env: settings }); // (4)
}

if (process.argv[1] === import.meta.filename) await main(process.env.GROQ_API_KEY ?? "", fetch);
