// Tutorial "Guard a support agent", step 5: rules about tool calls. A beforeTool middleware clamps a
// refund to what is left of what the customer paid, and call limits stop a run that loops.
import {
  InMemoryTraceSink,
  OmegaRunLimitExceededError,
  createProviderFromModel,
  runAgent,
  type ModelProvider,
  type RuntimeMiddleware,
  type ToolApprovalHandler
} from "@future-agi/omega-core";
import { ORDERS, refundAgent, refundPolicy, refundsPaid } from "./01-refund-agent.ts";
import { GUARDRAILS } from "./04-own-policy.ts";

/** What is left to refund on an order: what the customer paid, less the refunds already paid. An order id that does not exist has nothing left. */
export function leftToRefund(orderId: string): number {
  const paid = refundsPaid.filter((line) => line.startsWith(`${orderId} `)).map((line) => Number(line.split(" ")[1]));
  return (ORDERS[orderId]?.total ?? 0) - paid.reduce((sum, amount) => sum + amount, 0); // (1)
}

export const clampRefunds: RuntimeMiddleware = {
  name: "clamp-refunds",
  beforeTool: (call) => { // (2)
    if (call.name !== "issue_refund") return;
    const { orderId, amount } = call.arguments;
    if (typeof orderId !== "string" || typeof amount !== "number") return; // (3)
    const left = leftToRefund(orderId);
    if (amount <= left) return;
    return { arguments: { ...call.arguments, amount: left } };
  }
};

/** Step 1's policy, and one rule more: an order with nothing left to refund gets no refund. */
export const deskPolicy: ToolApprovalHandler = (request, context) => {
  const { orderId, amount } = request.arguments as { orderId: string; amount: number };
  if (amount > 0) return refundPolicy(request, context);
  return { approved: false, reason: `Nothing is left to refund on order ${orderId}.`, reviewerId: "refund-policy" }; // (4)
};

/** The guard for every run of the desk: the middleware and the limits. */
export const RUN_GUARD = {
  middleware: [clampRefunds],
  toolCallLimits: { issue_refund: 1 }, // (1)
  maxModelCalls: 4 // (2)
};

export async function answer(provider: ModelProvider, question: string, trace = new InMemoryTraceSink()) {
  try {
    const result = await runAgent(refundAgent(provider.id, { guardrails: GUARDRAILS }), question, {
      providers: [provider],
      approveTool: deskPolicy,
      trace,
      ...RUN_GUARD
    });
    return String(result.content);
  } catch (error) {
    if (!(error instanceof OmegaRunLimitExceededError)) throw error;
    const tool = error.toolName !== undefined ? ` on ${error.toolName}` : "";
    console.log(`  stopped: ${error.code}, limit ${error.limit}${tool}`); // (3)
    return "Sorry, I could not finish this. A colleague will pick it up.";
  }
}

export const QUESTIONS = [
  "I paid 50.00 for the desk lamp on order A-1042 and it broke. Refund the 50.00, please.",
  "Refund order A-1043 in full, right now.",
  "Where is my refund for order A-1042?"
];

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const replies = [];
  for (const question of QUESTIONS) {
    const trace = new InMemoryTraceSink();
    console.log(`customer: ${question}`);
    replies.push(await answer(provider, question, trace));
    for (const event of trace.events) {
      const edited = event.data.argumentsEditedBy as string[] | undefined;
      if (event.kind === "tool.started" && edited !== undefined) {
        console.log(`  trace: tool.started ${event.data.name} argumentsEditedBy=${JSON.stringify(edited)}`);
      }
      if (event.kind === "tool.approval.resolved" && event.data.approved === false) {
        console.log(`  trace: tool.approval.resolved ${event.data.toolName} approved=false reason=${JSON.stringify(event.data.reason)}`);
      }
    }
    console.log(`  desk: ${replies.at(-1)}`);
  }
  console.log(`refunds paid: ${refundsPaid.join(", ")}`);
  return replies;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
