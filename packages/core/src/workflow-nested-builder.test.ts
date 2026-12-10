// subworkflowStep: the builder for a step that runs another workflow.
import { describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  agentStep,
  approvalStep,
  createFrameworkBundle,
  createOmega,
  defineWorkflow,
  inputStep,
  outputStep,
  subworkflowStep,
  tool,
  toolStep,
  waitStep,
  type AgentWorkflow
} from "./index.js";

describe("subworkflowStep", () => {
  it("carries the child's agents and tools so app.runWorkflow can run them", async () => {
    let looked = 0;
    const lookup = tool({
      name: "lookup_order",
      description: "Look up an order.",
      inputSchema: { order: "string" },
      execute: ({ order }: { order: string }) => {
        looked += 1;
        return { order, status: "shipped" };
      }
    });
    const writer = { id: "status-writer", name: "Writer", instructions: "Write the status.", model: "echo", tools: [] };
    const status = defineWorkflow({
      name: "Order status",
      steps: [
        inputStep(),
        toolStep("lookup", lookup, { arguments: { order: "{{input.order}}" } }),
        agentStep("write", writer, { input: "Order {{nodes.lookup.content.order}} is {{nodes.lookup.content.status}}." }),
        outputStep("final", { inputFrom: "nodes.write.content" })
      ]
    });
    const support = defineWorkflow({
      name: "Support",
      steps: [
        inputStep(),
        subworkflowStep("status", status, { input: { order: "{{input.orderId}}" } }),
        approvalStep("send", { required: false }),
        outputStep("final", { inputFrom: "nodes.status" })
      ]
    });

    expect(support.workflow.nodes.find((node) => node.id === "status")?.kind).toBe("workflow");
    expect(support.agents.map((agent) => ("spec" in agent ? agent.spec.id : agent.id))).toContain("status-writer");
    expect(support.tools.map((item) => item.name)).toContain("lookup_order");

    const run = await createOmega().runWorkflow(support, { orderId: "C-1" });
    expect(run.status).toBe("succeeded");
    expect(run.output).toBe("Echo: Order C-1 is shipped.");
    expect(looked).toBe(1);
  });

  it("is refused when the child is not a workflow", () => {
    expect(() => subworkflowStep("bad", { id: "x" } as unknown as AgentWorkflow)).toThrow(/the child is not a workflow/);
  });

  it("a waitStep in a child built with the builders resumes through createOmega", async () => {
    const child = defineWorkflow({ name: "Ask", steps: [inputStep(), waitStep("reply"), outputStep("final", { inputFrom: "nodes.reply.value" })] });
    const parent = defineWorkflow({ name: "Parent", steps: [inputStep(), subworkflowStep("ask", child), outputStep("final", { inputFrom: "nodes.ask" })] });
    const app = createOmega();
    const parked = await app.runWorkflow(parent, "hi");
    expect(parked.status).toBe("waiting");
    const resumed = await new AgentWorkflowRunner({ runtime: app.runtime }).resume(
      parent.workflow,
      { input: "hi", metadata: { workflowResumes: { "ask/reply": "hello back" } } },
      { checkpoint: parked.checkpoints.at(-1)! }
    );
    expect(resumed.status).toBe("succeeded");
    expect(resumed.output).toBe("hello back");
  });
});

describe("generated framework conformance cases for nested workflows", () => {
  it("pre-answer the approvals and waits inside child workflows under the step's scoped ids, so the suite passes", async () => {
    const issued: string[] = [];
    const issue = tool({
      name: "issue_refund",
      description: "Issue a refund.",
      inputSchema: { order: "string" },
      execute: ({ order }: { order: string }) => {
        issued.push(order);
        return { refunded: order };
      }
    });
    const confirm = defineWorkflow({
      name: "Confirm with the customer",
      steps: [inputStep(), waitStep("confirm", { resumeKey: "customer-confirm" }), outputStep("final", { inputFrom: "input" })]
    });
    const refund = defineWorkflow({
      name: "Refund",
      steps: [
        inputStep(),
        approvalStep("approve", { reason: "Approve the refund." }),
        subworkflowStep("check", confirm),
        toolStep("issue", issue, { arguments: { order: "{{input.order}}" } }),
        outputStep("final", { inputFrom: "nodes.issue.content" })
      ]
    });
    const support = defineWorkflow({
      name: "Support",
      steps: [inputStep(), subworkflowStep("refund", refund, { input: { order: "{{input.order}}" } }), outputStep("final", { inputFrom: "nodes.refund" })]
    });
    const bundle = createFrameworkBundle({ name: "Support Bundle", workflows: [support], cases: [{ id: "refund", input: { order: "A-1" } }] });
    const suite = bundle.workflowEvalSuites[0]!;
    const generated = suite.cases[0]!;
    expect(generated.metadata).toMatchObject({
      workflowApprovals: { "refund/approve": { approved: true } },
      workflowResumes: { "refund/check/customer-confirm": { resumed: true } }
    });

    const app = createOmega();
    const result = await app.evaluateWorkflow(support, suite);
    expect(result.caseResults[0]?.output.status).toBe("succeeded");
    expect(result.caseResults[0]?.judgeResults.filter((judge) => !judge.passed).map((judge) => `${judge.id}: ${judge.reason}`)).toEqual([]);
    expect(result.passed).toBe(true);
    expect(issued).toEqual(["A-1"]);

    // Control: without the generated answers the run waits at the child's approval.
    const { workflowApprovals: _approvals, workflowResumes: _resumes, ...withoutAnswers } = generated.metadata ?? {};
    const waiting = await app.evaluateWorkflow(support, { ...suite, cases: [{ ...generated, metadata: withoutAnswers }] });
    expect(waiting.caseResults[0]?.output.status).toBe("waiting");
  });
});
