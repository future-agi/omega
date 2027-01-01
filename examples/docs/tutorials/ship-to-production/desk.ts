// Ship to production, step 1: the support desk you are shipping. Three tools over an order book, a
// refund that needs approval, and an app factory the later steps add budgets and tracing to.
import {
  agent,
  createOmega,
  tool,
  type OmegaAppOptions,
  type ToolApprovalHandler
} from "@future-agi/omega-core";
import { providerFromModel } from "./model.ts";

const ORDERS: Record<string, { status: string; totalUsd: number; daysSinceDelivery?: number }> = {
  "A-100": { status: "delivered", totalUsd: 40, daysSinceDelivery: 3 },
  "B-200": { status: "delivered", totalUsd: 25, daysSinceDelivery: 45 },
  "C-300": { status: "shipped", totalUsd: 60 }
};

export const lookupOrder = tool({
  name: "lookup_order",
  description: "Status, total and days since delivery of one order.",
  inputSchema: { orderId: "string" },
  annotations: { readOnly: true },
  execute: ({ orderId }: { orderId: string }) => ({
    orderId,
    ...(ORDERS[orderId] ?? { status: "unknown" })
  })
});

export const checkRefundPolicy = tool({
  name: "check_refund_policy",
  description: "Whether an order delivered N days ago can be refunded (30-day window).",
  inputSchema: { daysSinceDelivery: "number" },
  annotations: { readOnly: true },
  execute: ({ daysSinceDelivery }: { daysSinceDelivery: number }) => ({
    eligible: daysSinceDelivery <= 30,
    windowDays: 30
  })
});

export const issueRefund = tool({
  name: "issue_refund",
  description: "Refund an order. Only after check_refund_policy said it is eligible.",
  inputSchema: { orderId: "string", amountUsd: "number" },
  annotations: {
    risk: "high",
    approval: { mode: "always", reason: "Refunds move money." }, // (1)
    evidence: { required: true, kinds: ["argument_keys", "permission_decision"] }
  },
  execute: ({ orderId, amountUsd }: { orderId: string; amountUsd: number }) => ({
    refundId: `rf_${orderId}`,
    orderId,
    amountUsd
  })
});

export const deskModel = (env = process.env) => env.DESK_MODEL ?? "openai:gpt-6-luna"; // (1)

export function supportDesk(model = deskModel()) {
  return agent({
    id: "support-desk",
    name: "Support desk",
    instructions:
      "Handle order questions. Always call lookup_order first. For a refund request, call " +
      "check_refund_policy, and call issue_refund only if it says eligible.",
    model,
    tools: [lookupOrder, checkRefundPolicy, issueRefund],
    sandbox: { mode: "local", root: ".omega/workspace" } // (2)
  });
}

export const refundLimit: ToolApprovalHandler = (request) => { // (3)
  const reviewerId = "refund-limit";
  if (Number(request.arguments.amountUsd) <= 50) return { approved: true, reviewerId };
  return { approved: false, reason: "Refunds over $50 need a person.", reviewerId };
};

type DeskOptions = Omit<OmegaAppOptions, "agents" | "providers" | "approveTool">;

export function createDesk(options: DeskOptions = {}) {
  const desk = supportDesk();
  return createOmega({
    ...options, // (4)
    agents: [desk],
    providers: [providerFromModel(desk.spec.model)], // (5)
    approveTool: refundLimit
  });
}

export async function main(question = "Where is my order C-300?") {
  const result = await createDesk().run(question);
  console.log(`tools: ${result.toolResults.map((call) => call.name).join(" > ")}`);
  console.log(`answer: ${result.content}`);
  return result;
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2]);
