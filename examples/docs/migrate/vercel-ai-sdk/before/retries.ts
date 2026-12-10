// Before (AI SDK 7): maxRetries on a call, for "Retries" on
// docs/public-docs/get-started/migrate/from-vercel-ai-sdk.md. Written for that page, not copied.
// Not run by Omega's CI and not type-checked: examples/docs/tsconfig.json excludes before/.
// API checked on 2026-09-26 against https://ai-sdk.dev/docs/ai-sdk-core/settings
// (maxRetries: "Default: 2")

import { openai } from "@ai-sdk/openai";
import { generateText } from "ai";

export async function main() {
  const { text } = await generateText({
    model: openai("gpt-4o-mini"),
    instructions: "Answer with one name.",
    prompt: "Name a bakery.",
    maxRetries: 2
  });
  console.log(text);
  return text;
}
