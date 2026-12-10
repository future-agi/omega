// The command behind the realtime rooms page's session output block.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/integrations/realtime/session-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as session } from "./session.ts";

export const RECORDED = [replyExchange("openai:gpt-4o-mini", { id: "01", text: "Order 88 ships tomorrow." })];

export async function main() {
  return withReplay({ exchanges: RECORDED }, session);
}

if (process.argv[1] === import.meta.filename) await main();
