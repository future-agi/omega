// The deploy call both files of the grant-arguments upgrade pair ask about: an until-revoked permission,
// so one approval can cover later runs.
import type { AgentSpec, RuntimeContext, ToolApprovalRequest } from "@omega/core";

const agent = { id: "release-bot" } as AgentSpec;

export const context = (runId: string): RuntimeContext => ({ runId, traceId: runId, sessionId: runId, agent });

export const deployCall = (version: string): ToolApprovalRequest => ({
  id: `approval-${version}`,
  toolName: "deploy",
  callId: `call-${version}`,
  arguments: { version },
  reason: "Deploys change what customers run.",
  annotations: {
    approval: { mode: "always" },
    permissions: [{
      id: "deploy.prod",
      label: "Deploy to production",
      surface: "process",
      grants: ["execute"],
      scope: "workspace",
      reason: "Ships a new version to customers.",
      risk: "high",
      duration: "until-revoked"
    }]
  }
});
