// Before (AI SDK 7): wrapLanguageModel with defaultSettingsMiddleware, for "Middleware" on
// docs/public-docs/get-started/migrate/from-vercel-ai-sdk.md. Written for that page, not copied.
// Not run by Omega's CI and not type-checked: examples/docs/tsconfig.json excludes before/.
// API checked on 2026-09-26 against https://ai-sdk.dev/docs/ai-sdk-core/middleware

import { openai } from "@ai-sdk/openai";
import { defaultSettingsMiddleware, generateText, wrapLanguageModel } from "ai";

export async function main() {
  const model = wrapLanguageModel({
    model: openai("gpt-4o-mini"),
    middleware: defaultSettingsMiddleware({ settings: { temperature: 0.2 } })
  });
  const { text } = await generateText({
    model,
    instructions: "Answer with one name.",
    prompt: "Name a bakery."
  });
  console.log(text);
  return text;
}
