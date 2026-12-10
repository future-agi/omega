// Run rot.ts on a recorded reply: the model asks for the report once, and the run stops before it
// is asked again.
import { MODELS } from "../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./rot.ts";

export const READ_REPORT = replyExchange(MODELS.openai, {
  id: "01",
  toolCalls: [{ id: "call_01", name: "sales_report", arguments: { region: "EMEA" } }]
});

export async function main() {
  delete process.env.OMEGA_LIVE_MODEL;
  return withReplay({ exchanges: [READ_REPORT] }, () => example());
}

if (process.argv[1] === import.meta.filename) await main();
