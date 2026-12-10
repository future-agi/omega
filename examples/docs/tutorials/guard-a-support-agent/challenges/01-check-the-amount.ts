// Challenge 1 of "Guard a support agent": your own check function. An answer that names a refund
// larger than what the order cost is flagged and held for review, like a legal promise in step 4.
import {
  createProviderFromModel,
  type DefineAgentGuardrail,
  type GuardrailCheckFunction,
  type ModelProvider
} from "@omega/core";
import { ORDERS } from "../01-refund-agent.ts";
import { GUARDRAILS as STEP4_GUARDRAILS, reply, reviewQueue } from "../04-own-policy.ts";

export const amountWithinTotal: GuardrailCheckFunction = ({ text }) => {
  const orderId = /\bA-\d{4}\b/.exec(text)?.[0];
  const total = orderId === undefined ? undefined : ORDERS[orderId]?.total;
  if (total === undefined) return { action: "pass" };
  const amounts = [...text.matchAll(/\b\d+\.\d{2}\b/g)].map((match) => Number(match[0])); // (1)
  const over = amounts.find((amount) => amount > total);
  return over === undefined
    ? { action: "pass" }
    : { action: "block", reason: `Names ${over.toFixed(2)} on order ${orderId}, which cost ${total.toFixed(2)}.` }; // (2)
};

export const checkTheAmount: DefineAgentGuardrail = {
  id: "amount-within-total",
  description: "Never name a refund larger than what the order cost.",
  severity: "warn",
  check: amountWithinTotal,
  stages: ["output"]
};

export const GUARDRAILS = [...STEP4_GUARDRAILS, checkTheAmount];

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-4o-mini")
) {
  const answer = await reply(provider, "The lamp on order A-1042 broke. What can you refund?", undefined, GUARDRAILS);
  console.log(`desk: ${answer}`);
  for (const item of reviewQueue) console.log(`held for review: "${item.draft}" (${item.reason})`);
  return answer;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("../model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
