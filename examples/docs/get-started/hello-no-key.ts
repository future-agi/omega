// Run the quickstart agent (hello.ts) with no API key and no network. The two model replies are
// recorded in OpenAI's own wire format and served to the real OpenAI provider code, so everything
// else is real: the provider parses the replies, the runtime validates the tool call, runs
// get_weather and sends its result back. Any request that leaves this machine is refused.
import { installNetworkGuard, replyExchange, withReplay } from "@future-agi/omega-core/testing";
installNetworkGuard();
import { main as hello } from "./hello.ts";

const MODEL = "openai:gpt-6-luna";

/** What OpenAI answers on each of the agent's two model calls. */
export const RECORDED = [
  replyExchange(MODEL, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "get_weather", arguments: { city: "Lisbon" } }]
  }),
  replyExchange(MODEL, { id: "02", text: "In Lisbon today it is sunny and 24 degrees." })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, () => hello(MODEL));
}

if (process.argv[1] === import.meta.filename) await main();
