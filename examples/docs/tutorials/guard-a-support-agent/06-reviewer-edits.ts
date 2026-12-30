// Tutorial "Guard a support agent", step 6: a refund the policy will not pay goes to a person, who
// approves it with a lower amount. First in the run itself, then through a durable inbox that a
// reviewer decides from the command line, and last: which later calls one approval covers.
import { randomUUID } from "node:crypto";
import {
  FilePermissionStore,
  InMemoryPermissionStore,
  PermissionController,
  createPermissionApprovalHandler,
  createProviderFromModel,
  runAgent,
  type AgentSpec,
  type ModelProvider,
  type PermissionDecisionInput,
  type RuntimeContext,
  type ToolApprovalHandler,
  type ToolApprovalRequest,
  type ToolDefinition
} from "@future-agi/omega-core";
import { issueRefund, lookUpOrder, refundAgent, refundsPaid } from "./01-refund-agent.ts";
import { GUARDRAILS } from "./04-own-policy.ts";
import { deskPolicy, RUN_GUARD } from "./05-run-middleware.ts";

/** The policy pays what it may; a reviewer decides the rest. */
export function withReviewer(reviewer: ToolApprovalHandler): ToolApprovalHandler {
  return async (request, context) => {
    const automatic = await deskPolicy(request, context);
    return automatic.approved ? automatic : reviewer(request, context); // (1)
  };
}

/** Maria reviews the monitor arm: it came back scratched, so she refunds half. */
export const maria: ToolApprovalHandler = (request) => ({
  approved: true,
  arguments: { ...request.arguments, amount: 60 }, // (2)
  reason: "The arm came back scratched: we refund half.",
  reviewerId: "maria"
});

export const FULL_REFUND = "Refund order A-1043 in full, please.";

export async function reviewInTheRun(provider: ModelProvider) {
  const result = await runAgent(refundAgent(provider.id, { guardrails: GUARDRAILS }), FULL_REFUND, {
    providers: [provider],
    approveTool: withReviewer(maria),
    ...RUN_GUARD
  });
  const refund = result.toolResults.find((call) => call.name === "issue_refund")!;
  const read = result.messages.find((message) => message.role === "tool" && message.name === "issue_refund");
  console.log(`ran: ${JSON.stringify(refund.content)}`);
  console.log(`the model read: ${read?.content}`); // (1)
  console.log(`agent: ${result.content}`);
  return result;
}

/** issue_refund with a permission: an approval becomes a grant for later calls in the same conversation. */
export const issueRefundWithGrants: ToolDefinition = {
  ...issueRefund,
  annotations: {
    ...issueRefund.annotations,
    permissions: [
      {
        id: "refunds.over-limit",
        label: "Refund more than the automatic limit",
        surface: "process",
        grants: ["execute"],
        scope: "workspace",
        reason: "Moves money back to a customer's card.",
        risk: "high",
        duration: "session" // (1)
      }
    ]
  }
};

export function openInbox(storePath: string) {
  const controller = new PermissionController(new FilePermissionStore(storePath));
  return { controller, approveTool: withReviewer(createPermissionApprovalHandler(controller)) }; // (2)
}

export async function runTurn(provider: ModelProvider, storePath: string, sessionId: string, text: string) {
  const { approveTool } = openInbox(storePath);
  return runAgent(refundAgent(provider.id, { guardrails: GUARDRAILS, tools: [lookUpOrder, issueRefundWithGrants] }), text, {
    providers: [provider],
    approveTool,
    run: { sessionId, userId: "customer-7" }, // (3)
    ...RUN_GUARD
  });
}

const withoutIds = (text: unknown) => String(text).replace(/perm_req_[\w-]+/g, "<id>");

export async function reviewFromAnInbox(provider: ModelProvider, storePath: string) {
  const sessionId = `chat-${randomUUID()}`; // (1)
  const first = await runTurn(provider, storePath, sessionId, FULL_REFUND); // queued for review
  const queued = first.toolResults.find((call) => call.name === "issue_refund")!;
  console.log(`turn 1: issue_refund ok=${queued.ok}: ${withoutIds(queued.error)}`);

  const { controller } = openInbox(storePath);
  const [pending] = await controller.store.listRequests({ status: "pending", sessionId });
  if (pending === undefined) return { first }; // (2)
  await controller.approve(pending.id, {
    reviewerId: "maria",
    reason: "The arm came back scratched: we refund half.",
    arguments: { orderId: "A-1043", amount: 60 } // (3)
  });
  console.log(`maria approved ${withoutIds(pending.id)} with {"orderId":"A-1043","amount":60}`);

  const second = await runTurn(provider, storePath, sessionId, "Any news on my refund for order A-1043?");
  const ran = second.toolResults.find((call) => call.name === "issue_refund")!;
  console.log(`turn 2: issue_refund ok=${ran.ok}: ${JSON.stringify(ran.content)}`);
  console.log(`agent: ${second.content}`);
  return { first, second };
}

/** The same request approved three ways, then asked about two calls later in the conversation. */
export const WAYS: readonly (readonly [string, Omit<PermissionDecisionInput, "approved">])[] = [
  ["approve(id)", {}],
  ['argumentScope: "any"', { argumentScope: "any" }],
  ["arguments: amount 60", { arguments: { orderId: "A-1043", amount: 60 } }]
];

const context = (runId: string): RuntimeContext => ({
  runId,
  traceId: runId,
  sessionId: "chat-9",
  userId: "customer-7",
  agent: { id: "refunds" } as AgentSpec
});
const refundCall = (amount: number): ToolApprovalRequest => ({
  id: `approval-${amount}`,
  toolName: "issue_refund",
  callId: `call-${amount}`,
  arguments: { orderId: "A-1043", amount },
  reason: "Refunds move money.",
  annotations: issueRefundWithGrants.annotations!
});

export async function grantScopes() {
  const cell = (decision: { approved: boolean; arguments?: unknown }) =>
    !decision.approved ? "asks again" : decision.arguments === undefined ? "covered" : `covered, runs ${JSON.stringify(decision.arguments)}`;
  console.log(`${"approved with".padEnd(24)}${"refund 120 again".padEnd(48)}refund 100`);
  for (const [label, decision] of WAYS) {
    const controller = new PermissionController(new InMemoryPermissionStore());
    const request = await controller.requestFromToolApproval(refundCall(120), context("run-1"));
    await controller.approve(request.id, decision);
    const same = await controller.resolveToolApproval(refundCall(120), context("run-2"));
    const other = await controller.resolveToolApproval(refundCall(100), context("run-3"));
    console.log(`${label.padEnd(24)}${cell(same).padEnd(48)}${cell(other)}`);
  }
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna"),
  storePath = ".omega/refund-permissions.json"
) {
  // The two routes are two ways to pay the same refund, so each starts from an unpaid order. Step 5's
  // middleware would otherwise clamp the second route to the 60.00 the first one left.
  refundsPaid.length = 0;
  const inTheRun = await reviewInTheRun(provider);
  const paidInTheRun = refundsPaid.splice(0);
  const inbox = await reviewFromAnInbox(provider, storePath);
  await grantScopes();
  return { inTheRun, paidInTheRun, inbox };
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine(), process.argv.find((arg) => arg.endsWith(".json")));
}
