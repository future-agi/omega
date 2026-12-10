// Parse model text into checked JSON, and repair a reply that does not parse
// (docs/public-docs/how-to/agents/parse-model-output.md).
import {
  createProviderFromModel,
  jsonParser,
  OutputParserSchemaError,
  partialJsonParser,
  withFixingParser,
  type ModelProvider
} from "@omega/core";

// Step 1: describe the JSON you expect.
export interface Contact {
  name: string;
  email: string;
  tags: string[];
}

export const contactParser = jsonParser<Contact>({
  schema: {
    type: "object",
    properties: {
      name: { type: "string" },
      email: { type: "string", pattern: "^[^@\\s]+@[^@\\s]+$" },
      tags: { type: "array", items: { type: "string" } }
    },
    required: ["name", "email", "tags"],
    additionalProperties: false
  }
});

// Step 2: parse a reply, and read where it breaks the schema.
export function readContact(reply: string): Contact | string {
  try {
    return contactParser.parse(reply); // (1)
  } catch (error) {
    if (error instanceof OutputParserSchemaError) return `rejected at ${error.path}`; // (2)
    throw error;
  }
}

// Step 3: let a model repair a reply that fails.
export async function main(model: ModelProvider = createProviderFromModel("openai:gpt-4o-mini")) {
  const fixing = withFixingParser(contactParser, { model, maxAttempts: 1 }); // (1)
  const reply = 'Saved: {"name": "Ada Lovelace", "email": "ada@example.com"}';
  const { value, attempts } = await fixing.parse(reply); // (2)
  console.log(`${value.name} <${value.email}> tags=${value.tags.join(",")} repairs=${attempts}`);
  return { value, attempts };
}

// Step 4: read JSON while it streams.
export function preview(soFar: string) {
  return partialJsonParser().parse(soFar); // (1)
}

if (process.argv[1] === import.meta.filename) await main();
