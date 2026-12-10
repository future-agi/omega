// Before (Genkit for JavaScript): a flow with input and output schemas around one generate call,
// for "Flows" on docs/public-docs/get-started/migrate/from-genkit.md. Written for that page, not
// copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against https://genkit.dev/docs/js/flows/ and, for `system`,
// https://genkit.dev/docs/js/models/

import { googleAI } from "@genkit-ai/google-genai";
import { genkit, z } from "genkit";

const ai = genkit({ plugins: [googleAI()] });

export const menuSuggestionFlow = ai.defineFlow(
  {
    name: "menuSuggestionFlow",
    inputSchema: z.object({ theme: z.string() }),
    outputSchema: z.object({ menuItem: z.string() })
  },
  async ({ theme }) => {
    const { text } = await ai.generate({
      model: googleAI.model("gemini-3.5-flash"),
      system: "Reply with the name of one menu item and nothing else.",
      prompt: `Invent a menu item for a ${theme} themed restaurant.`
    });
    return { menuItem: text };
  }
);

export async function main() {
  const result = await menuSuggestionFlow({ theme: "pirate" });
  console.log(JSON.stringify(result));
  return result;
}
