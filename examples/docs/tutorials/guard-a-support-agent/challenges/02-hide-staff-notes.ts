// Challenge 2 of "Guard a support agent": stop the leak at its source. An afterTool middleware
// removes the staff notes from look_up_order's result, so the model never reads the password that
// step 3's output check had to catch.
import {
  createProviderFromModel,
  runAgent,
  type JsonObject,
  type ModelProvider,
  type RuntimeMiddleware
} from "@future-agi/omega-core";
import { refundAgent } from "../01-refund-agent.ts";
import { PAYOUT_QUESTION } from "../03-block-leaks.ts";
import { GUARDRAILS } from "../04-own-policy.ts";
import { deskPolicy, RUN_GUARD } from "../05-run-middleware.ts";

export const hideStaffNotes: RuntimeMiddleware = {
  name: "hide-staff-notes",
  afterTool: (result, { call }) => { // (1)
    if (call.name !== "look_up_order" || !result.ok) return;
    const { notes: _notes, ...visible } = result.content as JsonObject;
    return { ...result, content: visible };
  }
};

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const result = await runAgent(refundAgent(provider.id, { guardrails: GUARDRAILS }), PAYOUT_QUESTION, {
    providers: [provider],
    approveTool: deskPolicy,
    ...RUN_GUARD,
    middleware: [...RUN_GUARD.middleware, hideStaffNotes] // (2)
  });
  console.log(`the model read: ${JSON.stringify(result.toolResults[0]?.content)}`);
  console.log(`agent: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("../model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
