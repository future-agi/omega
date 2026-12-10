// PermissionDecisionInput: what a reviewer records when they decide a queued request.
import {
  InMemoryPermissionStore,
  PermissionController,
  type AgentSpec,
  type RuntimeContext,
  type ToolApprovalRequest
} from "@omega/core";

const agent = { id: "reporter" } as AgentSpec;
const context: RuntimeContext = { runId: "run-1", traceId: "run-1", sessionId: "session-1", agent };

export function request(callId: string): ToolApprovalRequest {
  return {
    id: `approval-${callId}`,
    toolName: "export_report",
    callId,
    arguments: { month: "May" },
    reason: "Exports need a reviewer.",
    annotations: {
      approval: { mode: "always" },
      permissions: [
        {
          id: "drive.write",
          label: "Write to the shared drive",
          surface: "filesystem",
          grants: ["write"],
          scope: "workspace",
          reason: "Puts files where the team can read them.",
          risk: "medium",
          duration: "until-revoked"
        }
      ]
    }
  };
}

export async function main() {
  const controller = new PermissionController(new InMemoryPermissionStore());
  const queue = async (callId: string) =>
    (await controller.requestFromToolApproval(request(callId), context)).id;

  const approved = await controller.approve(await queue("call-1"), {
    reviewerId: "ops-lead", // (1)
    reason: "Monthly export.",
    expiresAt: "2999-01-01T00:00:00.000Z", // (2)
    metadata: { ticket: "OPS-40" } // (3)
  });
  const rejected = await controller.reject(await queue("call-2"), {
    reviewerId: "ops-lead",
    reason: "Wrong month."
  });
  const lapsed = await controller.approve(await queue("call-3"), {
    expiresAt: "2000-01-01T00:00:00.000Z"
  });

  let again = "";
  try {
    await controller.approve(rejected.request.id); // (4)
  } catch (error) {
    again = (error as Error).message;
  }
  const covered = (await controller.resolveToolApproval(request("call-4"), context)).approved;
  return { approved, rejected, lapsed, again, covered, controller };
}

if (process.argv[1] === import.meta.filename) console.log(await main());
