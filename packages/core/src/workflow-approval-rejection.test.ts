import { describe, expect, it } from "vitest";
import {
  describeDesktopControlHost,
  AgentWorkflowRunner,
  OmegaRuntime,
  approvalStep,
  createAgentBuilderPlanFromBrief,
  createPersonalAgentKit,
  defineWorkflow,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
  type AgentWorkflow,
  type AgentWorkflowRunOutput,
  type JsonObject
} from "./index.js";

const DRAFT = "DRAFT-REFUND-REPLY-7f3a";

function harness() {
  const sent: string[] = [];
  const writeDraft = tool({
    name: "write_draft",
    description: "Write a synthetic draft.",
    inputSchema: { topic: "string" },
    execute: ({ topic }: { topic: string }) => ({ topic, draft: DRAFT })
  });
  const sendReply = tool({
    name: "send_reply",
    description: "Record a synthetic outbound send.",
    inputSchema: { topic: "string" },
    execute: ({ topic }: { topic: string }) => {
      sent.push(topic);
      return { sent: true };
    }
  });
  const runtime = new OmegaRuntime();
  runtime.tools.register(writeDraft);
  runtime.tools.register(sendReply);
  const runner = new AgentWorkflowRunner({ runtime });
  const run = (workflow: AgentWorkflow, workflowApprovals: JsonObject) => runner.run(workflow, {
    input: "Refund order 42",
    metadata: { workflowApprovals }
  });
  return { sent, run, runner };
}

/** A shipped template with its agent step replaced by a drafting tool step of the same id, so no model runs. */
function drafting(workflow: AgentWorkflow): AgentWorkflow {
  const drafter = toolStep("agent", "write_draft", { arguments: { topic: "refund" } }).node;
  return { ...workflow, nodes: workflow.nodes.map((node) => node.id === "agent" ? { ...drafter, label: node.label } : node) };
}

function approvalOf(workflow: AgentWorkflow): { readonly nodeId: string; readonly approvalId: string } {
  const node = workflow.nodes.find((candidate) => candidate.kind === "approval");
  expect(node, "the template has an approval step").toBeDefined();
  const config = (node!.config ?? {}) as { readonly approvalId?: string; readonly required?: boolean };
  expect(config.required).not.toBe(false);
  expect(workflow.edges.filter((edge) => edge.source === node!.id).every((edge) => edge.condition === undefined)).toBe(true);
  return { nodeId: node!.id, approvalId: config.approvalId ?? node!.id };
}

function expectRejected(result: AgentWorkflowRunOutput, approval: { readonly nodeId: string; readonly approvalId: string }, after: string) {
  expect(result.status).toBe("failed");
  expect(result.output).toEqual({ error: `Approval ${approval.approvalId} was rejected: Not this one` });
  expect(JSON.stringify(result.output)).not.toContain(DRAFT);
  const gate = result.steps.find((step) => step.nodeId === approval.nodeId);
  expect(gate).toMatchObject({ status: "failed", error: `Approval ${approval.approvalId} was rejected: Not this one`,
    metadata: { failure: "approval_rejected", approvalId: approval.approvalId } });
  expect(gate?.attempts ?? 1).toBe(1);
  expect(result.steps.some((step) => step.nodeId === after)).toBe(false);
}

const REJECT = { approved: false, reason: "Not this one" };

describe("a rejected required approval with no branch on its decision", () => {
  it("fails the governed builder workflow and never returns the draft", async () => {
    const workflow = drafting(createAgentBuilderPlanFromBrief("A governed support agent that drafts refund replies.").workflow);
    const approval = approvalOf(workflow);
    const { run } = harness();
    const result = await run(workflow, { [approval.approvalId]: REJECT });
    expectRejected(result, approval, workflow.outputNodeId ?? "final");
  });

  it("fails the personal kit workflow and never routes the reply", async () => {
    const workflow = drafting(createPersonalAgentKit({ desktopControlHost: describeDesktopControlHost({ probeDocker: () => ({ usable: false, reason: "no docker executable on PATH" }) }) }).workflow);
    const approval = approvalOf(workflow);
    const { run } = harness();
    const result = await run(workflow, { [approval.approvalId]: REJECT });
    expectRejected(result, approval, "reply");
  });

  it("runs no side effect after the gate, and a re-run with the same decision fails again", async () => {
    const flow = defineWorkflow({
      name: "Send after approval",
      steps: [
        inputStep("request"),
        toolStep("agent", "write_draft", { arguments: { topic: "refund" } }),
        approvalStep("gate", { approvalId: "send-approval", retry: { maxAttempts: 3 } }),
        toolStep("send", "send_reply", { arguments: { topic: "refund" } }),
        outputStep("final")
      ]
    });
    const { run, sent } = harness();
    for (let pass = 0; pass < 2; pass += 1) {
      expectRejected(await run(flow.workflow, { "send-approval": REJECT }), { nodeId: "gate", approvalId: "send-approval" }, "send");
    }
    expect(sent).toEqual([]);
  });

  it("keeps the rejection on the gate step when the failed run is resumed from its checkpoint", async () => {
    const workflow = drafting(createAgentBuilderPlanFromBrief("A governed support agent that drafts refund replies.").workflow);
    const approval = approvalOf(workflow);
    const { runner } = harness();
    const input = { input: "Refund order 42", metadata: { workflowApprovals: { [approval.approvalId]: REJECT } } };
    const failed = await runner.run(workflow, input);
    const checkpoint = failed.checkpoints.at(-1)!;
    const resumed = await runner.resume(workflow, input, { checkpoint });
    expectRejected(resumed, approval, workflow.outputNodeId ?? "final");
  });
});

describe("approvals that keep routing on the decision", () => {
  function branching(required = true) {
    return defineWorkflow({
      name: "Branch on the decision",
      steps: [
        inputStep("request"),
        toolStep("agent", "write_draft", { arguments: { topic: "refund" } }),
        approvalStep("gate", { approvalId: "policy", ...(required ? {} : { required: false }) }),
        outputStep("final", { config: { inputFrom: "nodes.agent" } }),
        outputStep("declined", { config: { input: { declined: true } } })
      ],
      edges: [
        workflowEdge("request", "agent"),
        workflowEdge("agent", "gate"),
        workflowEdge("gate", "final", { condition: { path: "output.approved", equals: true } }),
        workflowEdge("gate", "declined", { condition: { path: "output.approved", equals: false } })
      ]
    }).workflow;
  }

  it("continues through an explicit branch on approved:false", async () => {
    const { run } = harness();
    const result = await run(branching(), { policy: REJECT });
    expect(result.status).toBe("succeeded");
    expect(result.steps.find((step) => step.nodeId === "gate")?.output).toMatchObject({ approved: false, reason: "Not this one" });
    expect(result.steps.some((step) => step.nodeId === "declined")).toBe(true);
    expect(result.steps.some((step) => step.nodeId === "final")).toBe(false);
  });

  it("still succeeds and returns the draft when the governed gate is approved", async () => {
    const workflow = drafting(createAgentBuilderPlanFromBrief("A governed support agent that drafts refund replies.").workflow);
    const approval = approvalOf(workflow);
    const { run } = harness();
    const result = await run(workflow, { [approval.approvalId]: { approved: true } });
    expect(result.status).toBe("succeeded");
    expect(JSON.stringify(result.output)).toContain(DRAFT);
  });

  it("keeps a non-required approval advisory: a rejection is recorded and the run goes on", async () => {
    const flow = defineWorkflow({
      name: "Advisory approval",
      steps: [
        inputStep("request"),
        toolStep("agent", "write_draft", { arguments: { topic: "refund" } }),
        approvalStep("gate", { approvalId: "advisory", required: false }),
        outputStep("final", { config: { inputFrom: "nodes.agent" } })
      ]
    });
    const { run } = harness();
    const result = await run(flow.workflow, { advisory: REJECT });
    expect(result.status).toBe("succeeded");
    expect(result.steps.find((step) => step.nodeId === "gate")?.output).toMatchObject({ approved: false });
  });
});
