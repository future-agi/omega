// PermissionRequestFilter and PermissionGrantFilter: read one slice of the queue for a review screen.
import {
  InMemoryPermissionStore,
  PermissionController,
  type AgentSpec,
  type PermissionStore,
  type RuntimeContext,
  type ToolApprovalRequest
} from "@omega/core";

export async function reviewScreen(store: PermissionStore) {
  return {
    adaPending: await store.listRequests({ status: "pending", userId: "ada" }), // (1)
    oneRun: await store.listRequests({ runId: "run-2", sessionId: "chat-2" }), // (2)
    acmeExports: await store.listRequests({ toolName: "export_report", workspaceId: "acme" }),
    reporterGrants: await store.listGrants({ status: "active", agentId: "reporter" }), // (3)
    lapsed: await store.listGrants({ status: "expired" }) // (4)
  };
}

// Plumbing for the example: queue calls from two users, then decide some of them.
function call(toolName: string, callId: string): ToolApprovalRequest {
  return {
    id: `approval-${callId}`,
    toolName,
    callId,
    arguments: {},
    reason: "Needs a reviewer.",
    annotations: { approval: { mode: "always" } }
  };
}

function runContext(userId: string, run: number, agentId = "reporter"): RuntimeContext {
  const agent = { id: agentId } as AgentSpec;
  const ids = { runId: `run-${run}`, traceId: `run-${run}`, sessionId: `chat-${run}` };
  return { ...ids, agent, userId, workspaceId: "acme" };
}

export async function main() {
  const controller = new PermissionController(new InMemoryPermissionStore());
  const queue = async (name: string, callId: string, context: RuntimeContext) =>
    (await controller.requestFromToolApproval(call(name, callId), context)).id;

  await queue("export_report", "call-1", runContext("ada", 1));
  await queue("send_invoice", "call-2", runContext("ada", 1));
  const bob = await queue("export_report", "call-3", runContext("bob", 2));
  const bobRefund = await queue("issue_refund", "call-4", runContext("bob", 2, "cashier"));
  await controller.approve(bob, { reviewerId: "ops-lead" });
  await controller.approve(bobRefund, { expiresAt: "2000-01-01T00:00:00.000Z" });

  return reviewScreen(controller.store);
}

if (process.argv[1] === import.meta.filename) console.log(await main());
