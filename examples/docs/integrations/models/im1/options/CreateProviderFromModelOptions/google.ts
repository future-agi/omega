import { createProviderFromModel, runAgent, type ModelProvider } from "@omega/core";

const ask = (provider: ModelProvider) =>
  runAgent(
    { name: "Helper", instructions: "Answer in one sentence.", model: provider.id },
    "What is the capital of Portugal?",
    { providers: [provider] }
  );

export async function main(vaultKey: string, fetchThroughProxy: typeof fetch) {
  const model = "google:gemini-3.5-flash";
  return [
    await ask(createProviderFromModel(model)), // (1)
    await ask(createProviderFromModel(model, { apiKey: vaultKey })), // (2)
    await ask(createProviderFromModel(model, { env: { GEMINI_API_KEY: vaultKey } })), // (3)
    await ask(createProviderFromModel(model, { env: { GOOGLE_API_KEY: vaultKey } })), // (4)
    await ask(createProviderFromModel(model, { fetch: fetchThroughProxy })) // (5)
  ];
}
