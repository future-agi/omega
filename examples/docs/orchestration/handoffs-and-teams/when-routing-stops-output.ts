// The "What happens" table of the Handoffs and teams page: each case of when-routing-stops.ts runs
// against recorded OpenAI replies in which every desk asks to hand off. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/handoffs-and-teams/when-routing-stops-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { CASES, route } from "./when-routing-stops.ts";

const MODEL = "openai:gpt-4o-mini";
const handOff = (id: string, to: string) =>
  replyExchange(MODEL, { id, toolCalls: [{ id: `call_${id}`, name: "omega_handoff", arguments: { agent: to, reason: `over to ${to}` } }] });

/** How many model calls each case makes, and to whom each asks to hand off. */
export const RECORDED: Record<keyof typeof CASES, ReturnType<typeof handOff>[]> = {
  "maxHandoffs 0": [handOff("01", "billing")],
  "route needs approval": [handOff("02", "security")],
  "target not registered": [handOff("03", "billing")],
  "ping-pong, maxHandoffs not set": [handOff("04", "billing"), handOff("05", "triage"), handOff("06", "billing")]
};

export async function main(): Promise<string[]> {
  const lines: string[] = [];
  for (const name of Object.keys(CASES) as (keyof typeof CASES)[]) {
    const { result } = await withReplay({ exchanges: RECORDED[name] }, () => route(name));
    lines.push(name);
    lines.push(`  ran: ${result.chain.join(" -> ")}`);
    lines.push(`  still requested: ${result.requested ?? "(none)"}`);
    if (result.blocked !== undefined) lines.push(`  blocked: ${result.blocked}`);
  }
  return lines;
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
