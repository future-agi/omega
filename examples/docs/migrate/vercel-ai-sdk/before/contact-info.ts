// Before (AI SDK 7): generateText with Output.object and a Zod schema, for "Structured output" on
// docs/public-docs/get-started/migrate/from-vercel-ai-sdk.md. Written for that page, not copied.
// Not run by Omega's CI and not type-checked: examples/docs/tsconfig.json excludes before/.
// API checked on 2026-09-26 against
// https://ai-sdk.dev/docs/ai-sdk-core/generating-structured-data

import { openai } from "@ai-sdk/openai";
import { generateText, Output } from "ai";
import { z } from "zod";

const contactInfo = z.object({
  name: z.string(),
  email: z.string(),
  phone: z.string()
});

export async function main() {
  const { output } = await generateText({
    model: openai("gpt-4o-mini"),
    instructions: "Extract the contact details from the text.",
    output: Output.object({ schema: contactInfo }),
    prompt: "Extract contact info from: John Doe, john@example.com, (555) 123-4567"
  });
  console.log(JSON.stringify(output));
  return output;
}
