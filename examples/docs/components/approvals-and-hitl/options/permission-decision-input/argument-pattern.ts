// PermissionDecisionInput.argumentScope "pattern" with matchPatterns: one approval covers a family of
// later calls. A deploy of 2.4.0 is covered for any 2.x version, and a refund of 40 for any amount up to 150.
import {
  InMemoryPermissionStore,
  PermissionController,
  type AgentSpec,
  type JsonObject,
  type PermissionDecisionInput,
  type RuntimeContext,
  type ToolApprovalRequest
} from "@omega/core";

const agent = { id: "release-bot" } as AgentSpec;
const context = (runId: string): RuntimeContext => ({ runId, traceId: runId, sessionId: runId, agent });
const call = (toolName: string, args: JsonObject): ToolApprovalRequest => ({
  id: `approval-${JSON.stringify(args)}`,
  toolName,
  callId: `call-${JSON.stringify(args)}`,
  arguments: args,
  reason: "The call changes something outside the run.",
  annotations: {
    approval: { mode: "on-risk" },
    permissions: [{
      id: `${toolName}.run`,
      label: toolName,
      surface: "process",
      grants: ["execute"],
      scope: "workspace",
      reason: "Acts for customers.",
      risk: "high",
      duration: "until-revoked"
    }]
  }
});

type Row = { label: string; tool: string; asked: JsonObject; decision: Omit<PermissionDecisionInput, "approved">; later: JsonObject[] };

export const ROWS: readonly Row[] = [
  {
    label: 'version: { glob: "2.*" }', // (1)
    tool: "deploy",
    asked: { version: "2.4.0", environment: "staging" },
    decision: { argumentScope: "pattern", matchPatterns: { version: { glob: "2.*" } } },
    later: [
      { version: "2.4.1", environment: "staging" },
      { version: "3.0.0", environment: "staging" },
      { version: "2.4.1", environment: "prod" }
    ]
  },
  {
    label: "amount: { min: 0, max: 150 }", // (2)
    tool: "refund",
    asked: { amount: 40, orderId: "A1" },
    decision: { argumentScope: "pattern", matchPatterns: { amount: { min: 0, max: 150 } } },
    later: [
      { amount: 150, orderId: "A1" },
      { amount: 150.01, orderId: "A1" },
      { amount: 150, orderId: "B2" }
    ]
  }
];

export async function covers(row: Row, decision: Omit<PermissionDecisionInput, "approved"> = row.decision) {
  const controller = new PermissionController(new InMemoryPermissionStore());
  const request = await controller.requestFromToolApproval(call(row.tool, row.asked), context("run-1"));
  await controller.approve(request.id, decision);
  const results: string[] = [];
  for (const args of row.later) {
    const answer = await controller.resolveToolApproval(call(row.tool, args), context("run-2"));
    results.push(answer.approved ? "covered" : "asks");
  }
  return results;
}

export async function main() {
  const lines = [];
  for (const row of ROWS) {
    const results = await covers(row);
    lines.push(row.label);
    row.later.forEach((args, index) => lines.push(`  ${JSON.stringify(args).padEnd(48)}${results[index]}`));
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
