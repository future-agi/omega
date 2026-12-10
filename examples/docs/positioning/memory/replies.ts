// The recorded model replies the positioning memory examples run against: no key, no network. Each
// exchange states what its request must show the model, so a change to what a run sends fails the
// replay itself. The on-call replies are built for any `vendor:model` id, so the same team runs on
// each vendor's own wire format.
import { MODELS } from "../../_shared/models.ts";
import { type ReplayExchange, replyExchange } from "@omega/core/testing";

export const NOTICE_QUESTION = "How much notice does Acme need to cancel?";
export const NOTICE_ANSWER = "Acme needs 60 days' notice to cancel.";
export const ACCOUNT_INSTRUCTIONS = "Answer in one sentence, from memory.";

/** same-agent-two-stores.ts: one answer per store, each after the same recall. */
export const TWO_STORES: readonly ReplayExchange[] = ["01", "02"].map((id) =>
  replyExchange(MODELS.openai, { id, text: NOTICE_ANSWER }, { tools: [], userIncludes: [NOTICE_QUESTION] })
);

export const RUNBOOK = "Runbook, checkout-api: 502s mean stale payment-gateway connections; restart it.";
export const INCIDENT = "checkout-api returned 502s in staging; a restart cleared them.";
export const DAY_ONE_ANSWER =
  "Restarted checkout-api in staging, which cleared the 502s, and recorded the incident.";
export const DAY_TWO_ANSWER =
  "I did not restart checkout-api in prod: prod restarts need the on-call lead. " +
  "A restart cleared the same 502s in staging yesterday.";
export const OTHER_TENANT_ANSWER = "I have no record of incidents for checkout-api.";
export const TRIAGE_INSTRUCTIONS =
  "Hand a live incident to fixer with omega_handoff. Answer questions about past incidents " +
  "yourself, from memory.";
// A question-shaped run whose recall is confirmed empty gets the core's compact answer policy, not evidence.
export const EMPTY_RECALL_SYSTEM = `${TRIAGE_INSTRUCTIONS}\n\nMemory context:\n` +
  "If the question requires a remembered fact missing from the conversation, reply exactly: not in memory";
export const REFUSAL = '{"approval":"rejected","reason":"Prod restarts need the on-call lead."}';

// On the on-call team each agent is also offered the ask tools.
const CLIENT_TRIAGE_TOOLS = ["ask_agent", "ask_agent_result", "omega_handoff"];
const CLIENT_FIXER_TOOLS = ["restart_service", "record_incident", "ask_agent", "ask_agent_result"];
// Anthropic's own endpoint appends the web_search and web_fetch server tools after the tools of an agent that lists some.
const SERVER_TOOLS = ["web_search", "web_fetch"];

/** The eight model turns of oncall-team.ts, in call order, in the wire format of `model`. */
export function onCallExchanges(model: string = MODELS.openai): ReplayExchange[] {
  const call = (id: string, name: string, args: Record<string, unknown>) => ({
    id,
    toolCalls: [{ id: `call_${id}`, name, arguments: args }]
  });
  const extra = model.startsWith("anthropic:") ? SERVER_TOOLS : [];
  const TRIAGE_TOOLS = CLIENT_TRIAGE_TOOLS; // an agent with `tools: []` sends no server tool
  const FIXER_TOOLS = [...CLIENT_FIXER_TOOLS, ...extra];
  const handoff = (id: string, where: string) =>
    call(id, "omega_handoff", { agent: "fixer", reason: `checkout-api returns 502s in ${where}` });
  return [
    // Monday, acme: triage hands off; the fixer restarts staging, records it and reports.
    replyExchange(model, handoff("01", "staging"), { tools: TRIAGE_TOOLS }),
    replyExchange(model, call("02", "restart_service", { service: "checkout-api", environment: "staging" }), {
      tools: FIXER_TOOLS,
      userIncludes: ["Handoff context: checkout-api returns 502s in staging"]
    }),
    replyExchange(model, call("03", "record_incident", { summary: INCIDENT }), {
      tools: FIXER_TOOLS,
      toolResultIncludes: ['"restarted":true']
    }),
    replyExchange(model, { id: "04", text: DAY_ONE_ANSWER }, { toolResultIncludes: ['{"recorded":true}'] }),
    // Tuesday, a new process, acme: the prod restart is refused, and the model reads why.
    replyExchange(model, handoff("05", "prod"), { tools: TRIAGE_TOOLS }),
    replyExchange(model, call("06", "restart_service", { service: "checkout-api", environment: "prod" }), {
      tools: FIXER_TOOLS
    }),
    replyExchange(model, { id: "07", text: DAY_TWO_ANSWER }, { toolResultIncludes: [REFUSAL] }),
    // Tuesday, globex: triage answers from its own memory, which holds none of acme's records.
    replyExchange(model, { id: "08", text: OTHER_TENANT_ANSWER }, {
      tools: TRIAGE_TOOLS,
      system: EMPTY_RECALL_SYSTEM
    })
  ];
}

/** What oncall-team.ts prints on the recorded replies, on any store and any vendor. */
export const ON_CALL_LINES = [
  "[acme inc-101] checkout-api is returning 502s in staging.",
  "  route: triage -> fixer, recalled 1",
  '  restart_service {"service":"checkout-api","environment":"staging","restarted":true}',
  '  record_incident {"recorded":true}',
  `  answer: ${DAY_ONE_ANSWER}`,
  "[acme inc-102] checkout-api is returning 502s in prod.",
  "  route: triage -> fixer, recalled 2",
  `  restart_service ${REFUSAL}`,
  `  answer: ${DAY_TWO_ANSWER}`,
  "[globex q-7] Has checkout-api had incidents before?",
  "  route: triage, recalled 0",
  `  answer: ${OTHER_TENANT_ANSWER}`,
  "incidents on file: 1"
];
