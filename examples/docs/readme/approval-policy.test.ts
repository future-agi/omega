// The README's approval claim: annotations alone do not ask a person. Policy and the configured
// risk threshold decide; a required approval with no handler or a refusal never runs the tool.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent, tool, type ToolAnnotations, type ToolRiskLevel } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";

async function callTool(
  annotations: ToolAnnotations,
  approvalRiskThreshold?: ToolRiskLevel,
  withHandler = true
) {
  let approvals = 0;
  let executions = 0;
  const action = tool({
    name: "action",
    description: "A test action.",
    inputSchema: {},
    annotations,
    execute: () => { executions += 1; return "executed"; }
  });
  const provider = scriptedModel({
    id: "approval-policy",
    turns: [{ toolCalls: [{ id: "c1", name: "action", arguments: {} }] }, "Done."]
  });
  const result = await runAgent(
    { name: "Approval example", instructions: "Use action.", model: provider.id, tools: [action] },
    "Use action.",
    {
      providers: [provider],
      ...(approvalRiskThreshold === undefined ? {} : { approvalRiskThreshold }),
      ...(withHandler ? { approveTool: () => {
        approvals += 1;
        return { approved: false, reason: "A person refused it." };
      } } : {})
    }
  );
  return { approvals, executions, call: result.toolResults[0]! };
}

test("annotated low-risk tools run without asking at the default high threshold", async () => {
  const { approvals, executions, call } = await callTool({ readOnly: true, risk: "low" });
  assert.deepEqual([approvals, executions, call.ok, call.content], [0, 1, true, "executed"]);
});

test("high risk or a lower configured threshold asks, and refusal prevents execution", async () => {
  for (const [risk, threshold] of [["high", undefined], ["low", "low"]] as const) {
    const { approvals, executions, call } = await callTool({ risk }, threshold);
    assert.deepEqual([approvals, executions, call.ok], [1, 0, false]);
    assert.equal(call.error, "A person refused it.");
  }
});

test("explicit always and never policies override risk-based approval", async () => {
  const always = await callTool({ risk: "low", approval: { mode: "always" } });
  assert.deepEqual([always.approvals, always.executions, always.call.ok], [1, 0, false]);
  const never = await callTool({ risk: "high", approval: { mode: "never" } });
  assert.deepEqual([never.approvals, never.executions, never.call.ok], [0, 1, true]);
});

test("a required approval without a handler refuses execution", async () => {
  const { approvals, executions, call } = await callTool({ risk: "high" }, undefined, false);
  assert.deepEqual([approvals, executions, call.ok], [0, 0, false]);
  assert.match(call.error ?? "", /no approval handler is configured/);
});
