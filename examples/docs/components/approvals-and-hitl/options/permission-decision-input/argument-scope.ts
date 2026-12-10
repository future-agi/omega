// PermissionDecisionInput.argumentScope and .arguments: which later calls one approval covers. A
// request to deploy 2.4.0 is approved three ways, then asked about two later calls in another run.
import {
  InMemoryPermissionStore,
  PermissionController,
  type AgentSpec,
  type PermissionDecisionInput,
  type RuntimeContext,
  type ToolApprovalDecision,
  type ToolApprovalRequest
} from "@omega/core";

const agent = { id: "release-bot" } as AgentSpec;
const context = (runId: string): RuntimeContext => ({ runId, traceId: runId, sessionId: runId, agent });
const deployCall = (version: string): ToolApprovalRequest => ({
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

export const WAYS: readonly (readonly [string, Omit<PermissionDecisionInput, "approved">])[] = [
  ["approve(id)", {}], // (1)
  ['argumentScope: "any"', { argumentScope: "any" }], // (2)
  ['arguments: { version: "2.4.1" }', { arguments: { version: "2.4.1" } }] // (3)
];

export async function covers(decision: Omit<PermissionDecisionInput, "approved">) {
  const controller = new PermissionController(new InMemoryPermissionStore());
  const request = await controller.requestFromToolApproval(deployCall("2.4.0"), context("run-1"));
  await controller.approve(request.id, decision);
  const later = (version: string) => controller.resolveToolApproval(deployCall(version), context("run-2"));
  return { same: await later("2.4.0"), other: await later("9.9.9") };
}

function describe(decision: ToolApprovalDecision): string {
  if (!decision.approved) return "asks";
  return decision.arguments === undefined ? "covered" : `covered, runs ${JSON.stringify(decision.arguments)}`;
}

export async function main() {
  const lines = [`${"approved with".padEnd(34)}${"deploy 2.4.0".padEnd(36)}deploy 9.9.9`];
  for (const [label, decision] of WAYS) {
    const { same, other } = await covers(decision);
    lines.push(`${label.padEnd(34)}${describe(same).padEnd(36)}${describe(other)}`);
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
