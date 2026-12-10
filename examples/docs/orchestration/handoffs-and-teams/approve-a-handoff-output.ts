// The "Routes that need approval" output block of the Handoffs and teams page: approve-a-handoff.ts
// against recorded OpenAI replies, once with the security lead's handler and once with a handler that
// refuses. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/orchestration/handoffs-and-teams/approve-a-handoff-output.ts
import { replyExchange, withReplay } from "@omega/core/testing";
import { main as example } from "./approve-a-handoff.ts";

const MODEL = "openai:gpt-4o-mini";

/** Triage asks to hand off; security, when it runs, answers. */
export const RECORDED = [
  replyExchange(MODEL, {
    id: "01",
    toolCalls: [{ id: "call_01", name: "omega_handoff", arguments: { agent: "security", reason: "possible account takeover" } }]
  }),
  replyExchange(MODEL, { id: "02", text: "I locked the account and sent a recovery link to your old email." })
];

export async function main(): Promise<string[]> {
  const approved = (await withReplay({ exchanges: RECORDED }, () => example())).result;
  const refused = (await withReplay({ exchanges: RECORDED.slice(0, 1) }, () =>
    example(() => ({ approved: false, reason: "Verify the caller first.", reviewerId: "security-lead" }))
  )).result;
  return [
    "approved",
    `  ran: ${(approved.metadata?.handoffChain as string[]).join(" -> ")}`,
    `  answer: ${approved.content}`,
    `  handoffApprovals: ${JSON.stringify(approved.metadata?.handoffApprovals)}`,
    "refused",
    `  ran: ${refused.agentId}`,
    `  still requested: ${refused.handoff?.toAgentId}`,
    `  blocked: ${JSON.stringify(refused.metadata?.handoffBlocked)}`
  ];
}

if (process.argv[1] === import.meta.filename) console.log((await main()).join("\n"));
