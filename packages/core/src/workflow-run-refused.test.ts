import { expect, it } from "vitest";
import {
  agent, agentStep, AgentWorkflowRunner, approvalStep, defineWorkflow, InMemoryTraceSink, OmegaRuntime, ProviderRegistry, refusal, runOutcomeCounts,
  type ModelProvider
} from "./index.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { scriptedModel } from "./testing.js";

const approvals = (decisions: Record<string, boolean>) => ({
  workflowApprovals: Object.fromEntries(Object.entries(decisions).map(([id, approved]) => [id, { approved, reason: approved ? "ok" : "declined" }]))
});

function refusingProvider(id: string): ModelProvider {
  return {
    id, supports: ["text"],
    async generate() {
      throw refusal({ kind: "limit", code: "GATEWAY_AGENT_BUDGET_EXHAUSTED", cause: "The agent budget for this key is spent.", next: "Raise the agent budget and run the request again." });
    }
  } as ModelProvider;
}

it("a run whose terminal step is a core refusal ends refused, carries the refusal, and its statusReason is the code", async () => {
  const workflow = defineWorkflow({ name: "Approval", steps: [approvalStep("gate", { approvalId: "publish" })] });
  const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime() }).run(workflow.workflow, { input: "review", metadata: approvals({ publish: false }) });
  expect(run.status).toBe("refused");
  expect(run.refusal).toMatchObject({ kind: "policy", code: "WORKFLOW_APPROVAL_REJECTED" });
  expect(run.statusReason).toBe(run.refusal?.code);
  expect(run.metadata?.refusal).toEqual(run.refusal);
  expect(run.checkpoints.at(-1)?.phase).toBe("failed");
});

it("a run refused mid-run, after a step succeeded, ends failed and carries the refusal as its cause", async () => {
  const workflow = defineWorkflow({ name: "Two gates", steps: [approvalStep("first", { approvalId: "first" }), approvalStep("second", { approvalId: "second" })] });
  const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime() }).run(workflow.workflow, { input: "review", metadata: approvals({ first: true, second: false }) });
  expect(run.steps.find((step) => step.nodeId === "first")?.status).toBe("succeeded");
  expect(run.status).toBe("failed");
  expect(run.refusal).toMatchObject({ kind: "policy", code: "WORKFLOW_APPROVAL_REJECTED" });
  expect(run.statusReason).toBe("WORKFLOW_APPROVAL_REJECTED");
});

it("a model call refused on the first step ends refused; the same refusal after a succeeded step ends failed with the refusal", async () => {
  const provider = refusingProvider("budget-route");
  const helper = agent({ id: "helper", name: "Helper", instructions: "Help", model: provider.id });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
  const first = await new AgentWorkflowRunner({ runtime }).run(defineWorkflow({ name: "Model", steps: [agentStep("answer", helper, { inline: true })] }).workflow, { input: "hello" });
  expect(first.status).toBe("refused");
  expect(first.refusal).toMatchObject({ kind: "limit", code: "GATEWAY_AGENT_BUDGET_EXHAUSTED" });
  expect(first.statusReason).toBe("GATEWAY_AGENT_BUDGET_EXHAUSTED");
  const later = await new AgentWorkflowRunner({ runtime }).run(defineWorkflow({ name: "Gate then model", steps: [approvalStep("gate", { approvalId: "gate" }), agentStep("answer", helper, { inline: true })] }).workflow,
    { input: "hello", metadata: approvals({ gate: true }) });
  expect(later.status).toBe("failed");
  expect(later.refusal).toMatchObject({ kind: "limit", code: "GATEWAY_AGENT_BUDGET_EXHAUSTED" });
  expect(later.statusReason).toBe("GATEWAY_AGENT_BUDGET_EXHAUSTED");
});

it("a limit refusal stays visible to the audit trail: the run's terminal trace event carries the refusal", async () => {
  const trace = new InMemoryTraceSink();
  const provider = refusingProvider("audit-route");
  const runtime = new OmegaRuntime({ trace, providers: new ProviderRegistry().register(provider) });
  const helper = agent({ id: "helper", name: "Helper", instructions: "Help", model: provider.id });
  const run = await new AgentWorkflowRunner({ runtime }).run(defineWorkflow({ name: "Audit", steps: [agentStep("answer", helper, { inline: true })] }).workflow, { input: "hello" });
  expect(run.status).toBe("refused");
  const terminal = trace.events.filter((event) => event.runId === run.id && event.kind === "workflow.failed");
  expect(terminal).toHaveLength(1);
  expect(terminal[0]?.data).toMatchObject({ outcome: "refused", refusal: { kind: "limit", code: "GATEWAY_AGENT_BUDGET_EXHAUSTED" } });
});

it("a tool error that says refused leaves the run failed with no refusal and no statusReason", async () => {
  const lookup = defineTool({ name: "lookup", description: "Look up an item", inputSchema: { type: "object" }, execute() { throw new Error("refused by upstream"); } });
  const model = scriptedModel({ id: "orchard", turns: [{ toolCalls: [{ id: "call", name: "lookup", arguments: {} }] }] });
  const runtime = new OmegaRuntime({ tools: new ToolRegistry({ toolErrors: "raise" }).register(lookup), providers: new ProviderRegistry().register(model) });
  const helper = agent({ id: "helper", name: "Helper", instructions: "Help", model: model.id, tools: [lookup] });
  const run = await new AgentWorkflowRunner({ runtime }).run(defineWorkflow({ name: "Tool", steps: [agentStep("answer", helper, { inline: true })] }).workflow, { input: "lookup" });
  expect(run.status).toBe("failed");
  expect(run.refusal).toBeUndefined();
  expect(run.statusReason).toBeUndefined();
});

it("run analytics count refused in its own bucket, outside the error rate", () => {
  const counts = runOutcomeCounts([
    { status: "succeeded" }, { status: "succeeded" }, { status: "succeeded" }, { status: "failed" }, { status: "refused" }, { status: "refused" }, { status: "waiting" }
  ]);
  expect(counts).toMatchObject({ succeeded: 3, failed: 1, refused: 2, waiting: 1 });
  expect(counts.errorRate).toBe(0.25);
  expect(runOutcomeCounts([{ status: "refused" }]).errorRate).toBeNull();
});
