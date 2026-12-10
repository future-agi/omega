// The command behind "Check that it works" on "Hand off between agents": the desk answers three
// customers against recorded OpenAI replies (no key, no network), and prints who ran and what they
// said. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/how-to/multi-agent/hma1/hand-off-between-agents-check.ts
import type { RunOutput } from "@omega/core";
import { type RecordedRequest, type ReplayExchange, replyExchange, withReplay } from "@omega/core/testing";
import { billing, main as desk, security, triage, type BlockedHandoff } from "./hand-off-between-agents.ts";

const MODEL = "openai:gpt-4o-mini";

/** Triage's turn: a short line to the customer and one omega_handoff call. */
function handoffTo(id: string, target: string, reason: string): ReplayExchange {
  const call = { id: `call_${id}`, name: "omega_handoff", arguments: { agent: target, reason } };
  return replyExchange(MODEL, { id, text: "Passing you to the right team.", toolCalls: [call] }, {
    system: triage.spec.instructions,
    tools: ["ask_agent", "ask_agent_result", "omega_handoff"] // the ask tools: every agent here can ask the others
  });
}

export const REFUND_QUESTION = "I was charged twice for my May invoice.";
export const TAKEOVER_QUESTION = "Someone took over my account and changed the email.";

/** Billing answers after a routed hop: its own prompt, no registered tools, the reason as the new input. */
export const REFUND: readonly ReplayExchange[] = [
  handoffTo("01", "billing", "Duplicate charge on the May invoice."),
  replyExchange(MODEL, { id: "02", text: "Your duplicate May charge is refunded in full." }, {
    system: billing.spec.instructions,
    tools: ["ask_agent", "ask_agent_result"],
    userIncludes: [REFUND_QUESTION, "Continue this task. Handoff context: Duplicate charge on the May invoice."]
  })
];

/** Triage asks for security; app.run refuses the route, so no second request is made. */
export const TAKEOVER: readonly ReplayExchange[] = [handoffTo("03", "security", "Possible account takeover.")];

/** After a yes, your code runs security with the carried conversation. */
export const TAKEOVER_APPROVED: readonly ReplayExchange[] = [
  ...TAKEOVER,
  replyExchange(MODEL, { id: "04", text: "Your account is locked; reset your password from our email." }, {
    system: security.spec.instructions,
    tools: ["ask_agent", "ask_agent_result"],
    userIncludes: [TAKEOVER_QUESTION, "Continue this task. Approved handoff: Possible account takeover."]
  })
];

export interface Conversation {
  readonly label: string;
  readonly result: RunOutput;
  readonly asked: readonly BlockedHandoff[];
  readonly requests: readonly RecordedRequest[];
}

/** One customer through the desk, with the operator's answer fixed to `decision`. */
export async function converse(
  label: string,
  question: string,
  exchanges: readonly ReplayExchange[],
  decision: boolean
): Promise<Conversation> {
  const asked: BlockedHandoff[] = [];
  const { result, requests } = await withReplay({ exchanges }, () =>
    desk(question, (blocked) => {
      asked.push(blocked);
      return decision;
    })
  );
  return { label, result, asked, requests };
}

export async function main(): Promise<Conversation[]> {
  const conversations = [
    await converse("refund", REFUND_QUESTION, REFUND, false),
    await converse("takeover, not approved", TAKEOVER_QUESTION, TAKEOVER, false),
    await converse("takeover, approved", TAKEOVER_QUESTION, TAKEOVER_APPROVED, true)
  ];
  for (const { label, result, asked } of conversations) {
    const chain = result.metadata?.handoffChain as string[] | undefined;
    const ran = chain?.join(" -> ") ?? (result.agentId === "triage" ? "triage" : `triage, then ${result.agentId}`);
    console.log(`${label}: ${ran}`);
    for (const blocked of asked) console.log(`  blocked: ${blocked.reason}`);
    console.log(`  ${result.agentId}: ${String(result.content)}`);
  }
  return conversations;
}

if (process.argv[1] === import.meta.filename) await main();
