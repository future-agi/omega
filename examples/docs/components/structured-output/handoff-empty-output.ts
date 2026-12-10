// The output block under the handoff example: runs handoff-empty.ts against three recorded OpenAI
// replies (triage hands off, billing answers, triage hands off again; no key) and prints what runJson reports.
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./handoff-empty.ts";
import { MODEL, reply } from "./replies.ts";

const handOff = (id: string) =>
  replyExchange(MODEL, {
    id,
    toolCalls: [{ id: `call_${id}`, name: "omega_handoff", arguments: { agent: "billing", reason: "double charge" } }]
  });
const BILLING_JSON = '{"refund":true,"reply":"Refunded the duplicate charge on order A-1042."}';

export async function main(): Promise<string[]> {
  const { result, requests } = await withReplay({ exchanges: [handOff("01"), reply(BILLING_JSON, "02"), handOff("03")] }, example);
  return [
    `runJson value: ${JSON.stringify(result.value)}`,
    `handoff chain: ${JSON.stringify(result.chain)}`,
    `with maxHandoffs 0: ${result.thrown}`,
    `model calls: ${requests.length}`
  ];
}

if (process.argv[1] === import.meta.filename) for (const line of await main()) console.log(line);
