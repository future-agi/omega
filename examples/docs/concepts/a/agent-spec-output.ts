// The command behind the agents-as-specs page's output block. It runs agent-spec.ts against two
// recorded OpenAI replies (no key, no network) and prints what the example prints. From the
// repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/concepts/a/agent-spec-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./agent-spec.ts";

const MODEL = "openai:gpt-4o-mini";

/** The loaded spec's run: one call asks for the tool, the next answers. */
export const RECORDED = [
  replyExchange(
    MODEL,
    { id: "01", toolCalls: [{ id: "call_01", name: "get_weather", arguments: { city: "Lisbon" } }] },
    { tools: ["get_weather"], system: "Call get_weather, then answer in one sentence." }
  ),
  replyExchange(MODEL, { id: "02", text: "In Lisbon today it is sunny and 24 degrees." }, {
    toolResultIncludes: ["sunny, 24 degrees"]
  })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
