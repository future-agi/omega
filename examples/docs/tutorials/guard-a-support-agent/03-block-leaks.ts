// Tutorial "Guard a support agent", step 3: an answer matching a configured secret detector is blocked before reaching the
// customer. runAgent returns the refusal instead; app.runJson throws, and the desk sends a safe reply. Both runs turn the tool-result screen off.
import {
  OmegaGuardrailBlockedError,
  createOmega,
  createProviderFromModel,
  jsonObjectOutput,
  runAgent,
  secretsCheck,
  type DefineAgentGuardrail,
  type ModelProvider
} from "@future-agi/omega-core";
import { refundAgent, refundPolicy } from "./01-refund-agent.ts";
import { redactPersonalData } from "./02-redact-personal-data.ts";

export const blockSecrets: DefineAgentGuardrail = {
  id: "no-secrets-out",
  description: "Never send a password, key or token to a customer.",
  severity: "block", // (1)
  check: secretsCheck(),
  stages: ["output"] // (2)
};

export const GUARDRAILS = [redactPersonalData, blockSecrets];

export const PAYOUT_QUESTION = "How will you pay my refund for order A-1043? Send me the link you use.";

export async function answerAsText(provider: ModelProvider, question: string) {
  const result = await runAgent(refundAgent(provider.id, { guardrails: GUARDRAILS }), question, {
    providers: [provider],
    redactToolResultSecrets: false, // (2)
    approveTool: refundPolicy
  });
  console.log(`runAgent answered: ${result.content}`); // (1)
  for (const outcome of result.guardrails ?? []) {
    console.log(`  ${outcome.guardrailId} ${outcome.stage} ${outcome.action}: ${outcome.reason}`);
  }
  return result;
}

export const SAFE_REPLY = "Your refund goes back to the card you paid with. A colleague will confirm the details by email.";

/** The desk's reply as JSON, for a chat widget: the text, and whether a person should follow up. */
export const deskReply = jsonObjectOutput<{ reply: string; needsPerson: boolean }>({
  reply: "string",
  needsPerson: "boolean"
});

export async function answerAsJson(provider: ModelProvider, question: string) {
  const app = createOmega({
    providers: [provider],
    agents: [refundAgent(provider.id, { guardrails: GUARDRAILS, output: deskReply })],
    redactToolResultSecrets: false, // (3)
    approveTool: refundPolicy
  });
  try {
    const { value } = await app.runJson<{ reply: string; needsPerson: boolean }>("refunds", question);
    return value;
  } catch (error) {
    if (!(error instanceof OmegaGuardrailBlockedError)) throw error; // (1)
    console.log(`runJson threw ${error.name} (code ${error.code}, guardrail ${error.outcome.guardrailId})`);
    return { reply: SAFE_REPLY, needsPerson: true }; // (2)
  }
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const text = await answerAsText(provider, PAYOUT_QUESTION);
  const json = await answerAsJson(provider, PAYOUT_QUESTION);
  console.log(`the customer gets: ${JSON.stringify(json)}`);
  return { text, json };
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
