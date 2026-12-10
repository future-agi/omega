// The output block under "Port a working agent" on the Mastra migration page: weather-agent.ts
// against two recorded OpenAI replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/get-started/migrate/mg1/mastra/weather-agent-output.ts
import { withReplay } from "@omega/core/testing";
import { WEATHER } from "./replies.ts";
import { main as example } from "./weather-agent.ts";

export async function main() {
  return withReplay({ exchanges: WEATHER }, example);
}

if (process.argv[1] === import.meta.filename) await main();
