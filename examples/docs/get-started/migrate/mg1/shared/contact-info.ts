// Structured output: the schema goes on the agent as `output`, and app.runJson returns the parsed,
// validated value. This replaces LangChain's responseFormat, the AI SDK's Output.object and Mastra's
// structuredOutput option.
import { agent, createOmega, createProviderFromModel, jsonObjectOutput } from "@omega/core";

export async function main() {
  const contactInfo = jsonObjectOutput({ // (1)
    name: "string",
    email: "string",
    phone: "string"
  });

  const app = createOmega({
    providers: [createProviderFromModel("openai:gpt-4o-mini")],
    agents: [
      agent({
        name: "Contact extractor",
        instructions: "Extract the contact details from the text.",
        model: "openai:gpt-4o-mini",
        output: contactInfo // (2)
      })
    ]
  });

  const result = await app.runJson( // (3)
    "Extract contact info from: John Doe, john@example.com, (555) 123-4567"
  );
  console.log(JSON.stringify(result.value)); // (4)
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
