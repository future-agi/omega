// The output block of "Migrate from Genkit": weather.ts against two recorded Gemini replies in the
// Gemini API's OpenAI-compatible wire format (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg2/genkit/weather-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./weather.ts";

const MODEL = "google:gemini-3.5-flash";

export const RECORDED = [
  replyExchange(
    MODEL,
    { id: "01", toolCalls: [{ id: "call_01", name: "getWeather", arguments: { location: "Baltimore" } }] },
    { model: "gemini-3.5-flash", tools: ["getWeather"], userIncludes: ["Baltimore"] }
  ),
  replyExchange(
    MODEL,
    { id: "02", text: "It is 63°F and sunny in Baltimore right now." },
    { toolResultIncludes: ["63°F and sunny"] }
  )
];

export async function main() {
  process.env.GEMINI_API_KEY ??= "placeholder-key";
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
