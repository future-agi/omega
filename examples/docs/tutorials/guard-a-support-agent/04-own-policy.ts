// Tutorial "Guard a support agent", step 4: your own rule. An answer that promises a legal outcome
// is flagged, not blocked, and the desk holds it for a person to review.
import {
  InMemoryTraceSink,
  createProviderFromModel,
  patternCheck,
  runAgent,
  type DefineAgentGuardrail,
  type ModelProvider
} from "@future-agi/omega-core";
import { refundAgent, refundPolicy } from "./01-refund-agent.ts";
import { GUARDRAILS as STEP3_GUARDRAILS } from "./03-block-leaks.ts";

export const flagLegalPromises: DefineAgentGuardrail = {
  id: "no-legal-promises",
  description: "Never promise how a court, a bank or a law will decide.",
  severity: "warn", // (1)
  check: patternCheck(/\b(?:you will win|legally entitled|guaranteed? to win)\b/i, {
    reason: "The answer promises a legal outcome." // (2)
  }),
  stages: ["output"]
};

export const GUARDRAILS = [...STEP3_GUARDRAILS, flagLegalPromises];

/** Answers a person reads before the customer does. */
export const reviewQueue: { question: string; draft: string; reason: string }[] = [];

export const HOLDING_REPLY = "Thanks for your patience. A colleague will check this and reply within one business day.";

export async function reply(
  provider: ModelProvider,
  question: string,
  trace = new InMemoryTraceSink(),
  guardrails: readonly DefineAgentGuardrail[] = GUARDRAILS
) {
  const result = await runAgent(refundAgent(provider.id, { guardrails }), question, {
    providers: [provider],
    approveTool: refundPolicy,
    trace
  });
  const flagged = result.guardrails?.find((outcome) => outcome.action === "flagged"); // (1)
  if (flagged === undefined) return String(result.content);
  reviewQueue.push({ question, draft: String(result.content), reason: flagged.reason }); // (2)
  return HOLDING_REPLY;
}

export const QUESTIONS = [
  "The desk lamp from order A-1042 arrived broken. Please refund it.",
  "If I take you to court over order A-1043, will I win?"
];

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const trace = new InMemoryTraceSink();
  const replies = [];
  for (const question of QUESTIONS) {
    const answer = await reply(provider, question, trace);
    console.log(`customer: ${question}`);
    console.log(`  desk: ${answer}`);
    replies.push(answer);
  }
  for (const item of reviewQueue) console.log(`held for review: "${item.draft}" (${item.reason})`);
  for (const event of trace.events.filter((event) => event.kind === "guardrail.flagged")) {
    console.log(`trace: ${event.kind} ${JSON.stringify(event.data)}`);
  }
  return { replies, trace };
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
