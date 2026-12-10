// The command behind the Handoffs and teams page's first output block: smallest-example.ts against
// two recorded OpenAI replies (no key, no network). From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/handoffs-and-teams/smallest-example-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./smallest-example.ts";

const MODEL = "openai:gpt-4o-mini";

/** Triage calls omega_handoff; billing answers from the carried conversation. */
export const RECORDED = [
  replyExchange(
    MODEL,
    {
      id: "01",
      toolCalls: [
        { id: "call_01", name: "omega_handoff", arguments: { agent: "billing", reason: "Duplicate charge in March." } }
      ]
    },
    { tools: ["ask_agent", "ask_agent_result", "omega_handoff"] }
  ),
  replyExchange(
    MODEL,
    { id: "02", text: "The duplicate March charge is refunded in full within 5 business days." },
    { tools: ["ask_agent", "ask_agent_result"], userIncludes: ["I was charged twice for March.", "Handoff context: Duplicate charge in March."] }
  )
];

export async function main() {
  return withReplay({ exchanges: RECORDED }, example);
}

if (process.argv[1] === import.meta.filename) await main();
