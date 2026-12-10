// The "Routes that return" output block of the Handoffs and teams page: route-that-returns.ts against
// recorded OpenAI replies, once with two hops and once with one. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/handoffs-and-teams/route-that-returns-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./route-that-returns.ts";

const MODEL = "openai:gpt-4o-mini";

/** The lead hands off; research answers; the lead, given that answer, answers the customer. */
export const RECORDED = [
  replyExchange(MODEL, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "omega_handoff", arguments: { agent: "research", reason: "Check the Pro plan's features." } }]
  }, { tools: ["ask_agent", "ask_agent_result", "omega_handoff"] }),
  replyExchange(MODEL, { id: "02", text: "Yes: SSO is part of the Pro plan." }, { tools: ["ask_agent", "ask_agent_result"] }),
  replyExchange(MODEL, { id: "03", text: "Yes, the Pro plan includes SSO." }, {
    tools: ["ask_agent", "ask_agent_result", "omega_handoff"],
    userIncludes: ["The research agent answered:", "Yes: SSO is part of the Pro plan."]
  })
];

export async function main(): Promise<string[]> {
  const back = (await withReplay({ exchanges: RECORDED }, () => example(2))).result;
  const spent = (await withReplay({ exchanges: RECORDED.slice(0, 2) }, () => example(1))).result;
  return [
    "maxHandoffs 2",
    `  ran: ${(back.metadata?.handoffChain as string[]).join(" -> ")}`,
    `  answer: ${back.content}`,
    "maxHandoffs 1",
    `  ran: ${(spent.metadata?.handoffChain as string[]).join(" -> ")}`,
    `  answer: ${spent.content}`,
    `  handoffReturn: ${JSON.stringify(spent.metadata?.handoffReturn)}`
  ];
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
