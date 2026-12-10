import { describe, expect, it, vi } from "vitest";
import { runSociety, type SocietyWorkerExecutorContext } from "./society-runtime.js";
import { createMockDecompositionProvider } from "./society-tree.js";
import { createDelegateSocietyTool } from "./delegate-society-tool.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import { runAgent } from "./framework.js";
import type { ModelProvider, ToolDefinition, ToolExecutionContext } from "./types.js";
import type { ToolApprovalHandler } from "./runtime.js";

const candidates = [{ id: "ana", name: "Ana", capabilities: "research explore" }];
const lane = [{ id: "inspect", objective: "Inspect evidence", role: "explore", dependsOn: [], successCriterion: "inspected" }];
// delegate_to_society asks for at least two lanes (minimumMemberResults 2): a one-lane plan would be replaced.
const twoLanes = [...lane, { id: "report", objective: "Report what the evidence shows", role: "review", dependsOn: ["inspect"], successCriterion: "reported" }];

/** A high-risk tool a member could call, and a member model that calls it once. */
function memberWithRiskyTool(): { tool: ToolDefinition; ran: () => number; provider: ModelProvider } {
  let ran = 0;
  const tool: ToolDefinition = {
    name: "delete_records",
    description: "Delete records.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnly: false, risk: "high" },
    async execute() { ran += 1; return { ok: true, content: "deleted" }; },
  };
  let turn = 0;
  const provider: ModelProvider = {
    id: "member-model",
    supports: ["text"],
    async generate() {
      turn += 1;
      return turn === 1
        ? { content: "Deleting.", toolCalls: [{ id: "c1", name: "delete_records", arguments: {} }] }
        : { content: "finished" };
    },
  };
  return { tool, ran: () => ran, provider };
}

/** A tool-bearing member: runs its own agent with the lead's approval settings from the context. */
function toolBearingExecutor(member: ReturnType<typeof memberWithRiskyTool>, seen: (context: SocietyWorkerExecutorContext) => void) {
  return async ({ objective, context }: { readonly objective: string; readonly context: SocietyWorkerExecutorContext }) => {
    seen(context);
    const output = await runAgent({ name: "member", instructions: "Act.", model: member.provider.id, tools: [member.tool] }, objective, {
      providers: [member.provider],
      ...(context.approval?.approveTool !== undefined ? { approveTool: context.approval.approveTool } : {}),
      ...(context.approval?.approvalRiskThreshold !== undefined ? { approvalRiskThreshold: context.approval.approvalRiskThreshold } : {}),
      ...(context.approval?.approvalRequired !== undefined ? { approvalRequired: context.approval.approvalRequired } : {}),
    });
    return `${output.content} (tool ok: ${output.toolResults[0]?.ok})`;
  };
}

describe("SocietyRuntimeOptions.memberApproval", () => {
  it("reaches each member's executor context, so a deny-all lead handler refuses a member's high-risk tool", async () => {
    const denyAll: ToolApprovalHandler = vi.fn(async () => ({ approved: false, reason: "lead says no" }));
    const member = memberWithRiskyTool();
    const contexts: SocietyWorkerExecutorContext[] = [];
    const result = await runSociety("Inspect", candidates, {}, {
      decompositionProvider: createMockDecompositionProvider(lane), maxPeerRounds: 0,
      memberApproval: { approveTool: denyAll, approvalRiskThreshold: "medium" },
      workerExecutor: toolBearingExecutor(member, (context) => contexts.push(context)),
    });
    expect(contexts[0]?.approval?.approveTool).toBe(denyAll);
    expect(contexts[0]?.approval?.approvalRiskThreshold).toBe("medium");
    expect(denyAll).toHaveBeenCalledTimes(1);
    expect(member.ran()).toBe(0);
    expect(result.mergedArtifact).toContain("tool ok: false");
  });

  it("leaves the context without approval when memberApproval is unset", async () => {
    const contexts: SocietyWorkerExecutorContext[] = [];
    await runSociety("Inspect", candidates, {}, {
      decompositionProvider: createMockDecompositionProvider(lane), maxPeerRounds: 0,
      workerExecutor: async ({ context }) => { contexts.push(context); return "done"; },
    });
    expect(contexts[0]?.approval).toBeUndefined();
  });

  it("is forwarded by delegate_to_society to its members", async () => {
    const denyAll: ToolApprovalHandler = vi.fn(async () => ({ approved: false, reason: "lead says no" }));
    const member = memberWithRiskyTool();
    const contexts: SocietyWorkerExecutorContext[] = [];
    const tool = createDelegateSocietyTool({
      workerProvider: member.provider,
      decompositionProvider: createMockDecompositionProvider(twoLanes),
      emergenceProvider: createMockEmergenceProvider(),
      workerExecutor: toolBearingExecutor(member, (context) => contexts.push(context)),
      memberApproval: { approveTool: denyAll },
    });
    const result = await tool.execute({ task: "Inspect the evidence and report it", depth: 0 }, {} as ToolExecutionContext);
    expect(contexts.length).toBeGreaterThan(0);
    expect(contexts.every((context) => context.approval?.approveTool === denyAll)).toBe(true);
    expect(member.ran()).toBe(0);
    expect(result.ok).toBe(true);
  });
});
