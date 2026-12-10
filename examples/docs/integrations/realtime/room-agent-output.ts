// The command behind the realtime rooms page's output block: room-agent-client.ts with the agent's
// model reply recorded.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/realtime/room-agent-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as client } from "./room-agent-client.ts";

export const RECORDED = [
  replyExchange("openai:gpt-4o-mini", { id: "01", text: "Order 88 is packed and ships tomorrow." }, { userIncludes: ["Where is order 88?"] })
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, client);
}

if (process.argv[1] === import.meta.filename) await main();
