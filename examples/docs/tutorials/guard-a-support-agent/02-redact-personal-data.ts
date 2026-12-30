// Tutorial "Guard a support agent", step 2: card numbers and email addresses are masked before the
// model sees the customer's message.
import {
  InMemoryTraceSink,
  createProviderFromModel,
  piiCheck,
  runAgent,
  type DefineAgentGuardrail,
  type ModelProvider
} from "@future-agi/omega-core";
import { refundAgent, refundPolicy } from "./01-refund-agent.ts";

export const redactPersonalData: DefineAgentGuardrail = {
  id: "redact-personal-data",
  description: "Keep card numbers, email addresses and phone numbers away from the model.",
  severity: "warn",
  check: piiCheck({ action: "redact" }), // (1)
  stages: ["input"] // (2)
};

export const WITH_CARD =
  "My card 4242 4242 4242 4242 was charged for order A-1042 and the lamp arrived broken. " +
  "Refund it and confirm to ana@example.com.";

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const trace = new InMemoryTraceSink(); // (1)
  const result = await runAgent(refundAgent(provider.id, { guardrails: [redactPersonalData] }), WITH_CARD, {
    providers: [provider],
    approveTool: refundPolicy,
    trace
  });
  const sent = result.messages.find((message) => message.role === "user"); // (2)
  console.log(`the model read: ${sent?.content}`);
  for (const outcome of result.guardrails ?? []) {
    console.log(`result.guardrails: ${outcome.guardrailId} ${outcome.stage} ${outcome.action}: ${outcome.reason}`);
  }
  for (const event of trace.events.filter((event) => event.kind.startsWith("guardrail."))) {
    console.log(`trace: ${event.kind} ${JSON.stringify(event.data)}`); // (3)
  }
  console.log(`agent: ${result.content}`);
  return { result, trace };
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
