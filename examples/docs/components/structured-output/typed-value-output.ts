// The output block under "Type the value": runs typed-value.ts against the smallest example's
// recorded OpenAI reply (no key, no network) and prints the typed ticket.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { withReplay } from "@omega/core/testing";
import { TICKET_REPLIES } from "./replies.ts";
import { main as example } from "./typed-value.ts";

export async function main(): Promise<string[]> {
  const { result } = await withReplay({ exchanges: TICKET_REPLIES }, example);
  return [`ticket: ${JSON.stringify(result.ticket)}`, `urgent: ${result.urgent}`];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
