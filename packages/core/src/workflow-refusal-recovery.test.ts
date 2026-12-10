import { expect, it, vi } from "vitest";
import { agent, agentStep, approvalStep, AgentWorkflowRunner, defineWorkflow, OmegaRuntime, ProviderRegistry } from "./index.js";

it.each(["success", "ordinary failure"] as const)("retains the retried guardrail refusal separately from the final %s", async ending => {
  let checks = 0;
  const generate = vi.fn(async () => {
    if (checks > 0 && ending === "ordinary failure") throw new Error("offline");
    return { content: "answer" };
  });
  const helper = agent({ id: "helper", name: "Helper", model: "local", instructions: "Help", guardrails: [
    { id: "review", description: "Review output", severity: "block", stages: ["output"], check: () => ++checks === 1
      ? { action: "block", reason: "first attempt blocked" } : { action: "pass" } }
  ] });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register({ id: "local", supports: ["text"], generate }) });
  const workflow = defineWorkflow({ name: "Retry", steps: [agentStep("answer", helper, { inline: true, retry: { maxAttempts: 2 } }), approvalStep("gate")] }).workflow;
  const runner = new AgentWorkflowRunner({ runtime });
  const run = await runner.run(workflow, { input: "hello" });
  const answer = run.steps.find(step => step.nodeId === "answer");
  expect(generate).toHaveBeenCalledTimes(2);
  expect(answer?.status).toBe(ending === "success" ? "succeeded" : "failed");
  expect(answer?.metadata?.refusal).toBeUndefined();
  expect(run.metadata?.refusal).toBeUndefined();
  expect(answer?.metadata?.refusalObserved).toBe(true);
  if (ending === "success") {
    expect(run.status).toBe("waiting");
    const resumed = await runner.resume(workflow, { input: "hello", metadata: { workflowApprovals: { gate: true } } }, {
      checkpoint: JSON.parse(JSON.stringify(run.checkpoints.at(-1)))
    });
    expect(resumed.status).toBe("succeeded");
    expect(resumed.steps.find(step => step.nodeId === "answer")?.metadata).toEqual({ refusalObserved: true });
    expect(generate).toHaveBeenCalledTimes(2);
  }
});
