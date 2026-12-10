// RunAgentOptions: `run` and `providerFromModel`. `run` carries the per-call options of app.run;
// `providerFromModel` builds the provider from the agent's `vendor:model` string your way.
import { createProviderFromModel, runAgent } from "@omega/core";

export async function main(keyFromYourVault: string) {
  const built: string[] = [];
  const result = await runAgent(
    { name: "Support", instructions: "Answer briefly.", model: "openai:gpt-4o-mini" },
    "Where is order A-1042?",
    {
      run: { sessionId: "chat-7", userId: "user-42" }, // (1)
      providerFromModel: (model) => {
        built.push(model);
        return createProviderFromModel(model, { apiKey: keyFromYourVault }); // (2)
      }
    }
  );
  return { result, built };
}

if (process.argv[1] === import.meta.filename) await main(process.env.OPENAI_API_KEY ?? "");
