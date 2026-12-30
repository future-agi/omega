// Challenge 1 of "Build a support desk": the refund policy still approves duplicate charges on
// its own, and asks a manager about every other refund instead of refusing it.
import {
  createProviderFromModel,
  runAgent,
  type ModelProvider,
  type ToolApprovalHandler,
  type ToolApprovalRequest
} from "@future-agi/omega-core";
import { billingAgent, refundPolicy, refundsPaid } from "../02-gate-refunds.ts";

/** Your manager's answer: a chat button, a ticket, a queue. The run waits for it. */
export type AskManager = (request: ToolApprovalRequest) => Promise<boolean>;

export function refundPolicyWithManager(askManager: AskManager): ToolApprovalHandler {
  return async (request, context) => {
    const automatic = await refundPolicy(request, context);
    if (automatic.approved) return automatic;
    const approved = await askManager(request); // (1)
    const reason = approved ? "Approved by a manager." : "A manager refused the refund.";
    return { approved, reason, reviewerId: "manager" };
  };
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  askManager: AskManager = async () => true
) {
  const question = "Please refund order A-1043. I changed my mind.";
  const result = await runAgent(billingAgent(provider.id), question, {
    providers: [provider],
    approveTool: refundPolicyWithManager(askManager)
  });
  console.log(`billing: ${result.content}`);
  console.log(`refunds paid: ${refundsPaid.join(", ")}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main();
