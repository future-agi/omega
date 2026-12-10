// The refund review team: a fixed-order team that turns a queued refund into a brief for the
// manager. The investigator reads the order and the shared case notes; the brief writer turns
// those facts into one recommendation.
import { defineTeam, type OmegaApp, type PermissionRequestRecord } from "@omega/core";
import { supportAgents } from "./agents.ts";
import { WORKSPACE } from "./memory.ts";

export async function prepareBrief(org: OmegaApp, request: PermissionRequestRecord) {
  const { investigator, briefWriter } = supportAgents(org.getAgent("billing").model);
  const team = defineTeam({ name: "Refund review", agents: [investigator, briefWriter], handoff: "previous" }); // (1)
  const { orderId, amount } = request.arguments;
  const customerId = request.userId;
  if (customerId === undefined) throw new Error("A refund request always names its customer.");
  const task = `Refund request: order ${orderId}, amount ${amount}, customer ${customerId}.`;
  const run = await org.runWorkflow(team, task, {
    userId: customerId, // (2)
    workspaceId: WORKSPACE,
    sessionId: `review-${request.id}`
  });
  const members = run.steps.filter((step) => step.kind === "agent").map((step) => step.nodeId);
  return { members, brief: String(run.output) }; // (3)
}
