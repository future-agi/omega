// Before (Genkit for JavaScript): a tool and a generate call that runs the tool loop, for "Port a
// working agent" on docs/public-docs/get-started/migrate/from-genkit.md. Written for that page,
// not copied. Not run by Omega's CI and not type-checked (tsconfig excludes before/).
// API checked on 2026-09-26 against https://genkit.dev/docs/js/tool-calling/ and, for `system`,
// https://genkit.dev/docs/js/models/

import { googleAI } from "@genkit-ai/google-genai";
import { genkit, z } from "genkit";

const ai = genkit({ plugins: [googleAI()], model: googleAI.model("gemini-3.5-flash") });

export const getWeather = ai.defineTool(
  {
    name: "getWeather",
    description: "Gets the current weather in a given location",
    inputSchema: z.object({ location: z.string() }),
    outputSchema: z.string()
  },
  async ({ location }) => `The current weather in ${location} is 63°F and sunny.`
);

export async function main() {
  const response = await ai.generate({
    system: "Answer weather questions with the getWeather tool.",
    prompt: "What is the weather in Baltimore?",
    tools: [getWeather],
    maxTurns: 5
  });
  console.log(response.text);
  return response;
}
