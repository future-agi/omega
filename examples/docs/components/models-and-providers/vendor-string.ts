// A `vendor:model` string with no provider object, and `providerFromModel` to take the key from your
// secret store instead of the vendor's environment variable.
import { createProviderFromModel, runAgent } from "@omega/core";

export async function main(readSecret: (name: string) => string | Promise<string>) {
  const apiKey = await readSecret("groq-api-key");
  return runAgent(
    {
      name: "Helper",
      instructions: "Answer in one sentence.",
      model: "groq:openai/gpt-oss-120b" // (1)
    },
    "What is the capital of Portugal?",
    { providerFromModel: (model) => createProviderFromModel(model, { apiKey }) } // (2)
  );
}

if (process.argv[1] === import.meta.filename) {
  console.log((await main(() => process.env.GROQ_API_KEY ?? "")).content);
}
