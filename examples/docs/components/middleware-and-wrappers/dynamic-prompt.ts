// LangChain's dynamic system prompt and dynamic model, as one provider wrapper: each request's
// system message and model follow the run's metadata.
import { createProviderFromModel, runAgent, type Message, type ModelProvider } from "@omega/core";

export function perCustomer(standard: ModelProvider, premium: ModelProvider): ModelProvider {
  return {
    id: "support-model", // (1)
    supports: standard.supports,
    generate: (request) => {
      const language = String(request.metadata?.["language"] ?? "English"); // (2)
      const [system, ...rest] = request.messages;
      const messages: Message[] =
        system?.role === "system"
          ? [{ ...system, content: `${system.content}\nAnswer in ${language}.` }, ...rest] // (3)
          : request.messages;
      const inner = request.metadata?.["plan"] === "premium" ? premium : standard; // (4)
      return inner.generate({ ...request, messages });
    }
  };
}

export async function main(metadata: { plan: string; language: string }) {
  const model = perCustomer(
    createProviderFromModel("openai:gpt-4o-mini"),
    createProviderFromModel("anthropic:claude-sonnet-4-6")
  );
  const result = await runAgent(
    { name: "Support", instructions: "Help with orders.", model: model.id },
    "Where is my order?",
    { providers: [model], run: { metadata } } // (5)
  );
  console.log(`${metadata.plan}: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main({ plan: "standard", language: "English" });
