// Before (LangChain.js v1): structured output with a Zod schema as responseFormat, for "Structured
// output" on docs/public-docs/get-started/migrate/from-langchain.md. Written for that page, not
// copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against
// https://docs.langchain.com/oss/javascript/langchain/structured-output

import { createAgent } from "langchain";
import * as z from "zod";

const ContactInfo = z.object({
  name: z.string(),
  email: z.string(),
  phone: z.string()
});

export async function main() {
  const agent = createAgent({
    model: "openai:gpt-4o-mini",
    systemPrompt: "Extract the contact details from the text.",
    tools: [],
    responseFormat: ContactInfo
  });
  const text = "Extract contact info from: John Doe, john@example.com, (555) 123-4567";
  const result = await agent.invoke({ messages: [{ role: "user", content: text }] });
  console.log(JSON.stringify(result.structuredResponse));
  return result;
}
