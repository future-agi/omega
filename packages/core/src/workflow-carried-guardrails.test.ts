import { describe, expect, it } from "vitest";
import { agent, agentStep, AgentWorkflowRunner, createOmega, defineWorkflow, InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry, secretsCheck, subworkflowStep, type GuardrailCheck } from "./index.js";
import { scriptedModel } from "./testing.js";

const secret = "sk-" + "abcdefghijklmnopqrstuvwxyz012345";
function fixture() {
  const model = scriptedModel({ id: "guarded-model", turns: ["Clean answer"] });
  const keeper = agent({ id: "keeper", name: "Keeper", model: model.id, instructions: "Help", guardrails: [
    { id: "no-secrets", description: "Block credentials", severity: "block", stages: ["input"], check: secretsCheck() }
  ] });
  const runtime = (checks?: readonly GuardrailCheck[]) => new OmegaRuntime({ providers: new ProviderRegistry().register(model), ...(checks ? { guardrailChecks: checks } : {}) });
  return { keeper, model, runtime };
}

describe("carried checks on bare workflow runners", () => {
  it("uses the same checks for nested inline agents as app workflow runs and evals", async () => {
    const { keeper, model, runtime } = fixture();
    const child = defineWorkflow({ name: "Child", steps: [agentStep("answer", keeper, { inline: true })] });
    const parent = defineWorkflow({ name: "Parent", steps: [subworkflowStep("child", child)] });
    const result = await new AgentWorkflowRunner({ runtime: runtime() }).run(parent.workflow, { input: secret });
    expect(result.status).toBe("refused");
    expect(JSON.stringify(result.output)).toContain("no-secrets");
    expect(model.calls).toBe(0);
  });

  it("enforces carried AgentSpecs on a fresh-runner resume of a JSON-round-tripped record", async () => {
    const { keeper, model, runtime } = fixture();
    const graph = { id: "guarded", name: "Guarded", nodes: [
      { id: "review", kind: "approval" as const, config: { approvalId: "release" } },
      { id: "answer", kind: "agent" as const, config: { agentId: keeper.spec.id } }
    ], edges: [{ id: "e", source: "review", target: "answer" }] };
    const input = { input: secret };
    const run = await new AgentWorkflowRunner({ runtime: runtime(), agents: [keeper.spec] }).run(graph, input);
    const store = new InMemoryWorkflowRunStore();
    const record = await store.save({ workflow: graph, input, run, streamEvents: [] });
    const restored = JSON.parse(JSON.stringify(record)) as typeof record;
    const result = await new AgentWorkflowRunner({ runtime: runtime(), agents: [keeper.spec] }).resume(restored.workflow,
      { ...restored.input, metadata: { workflowApprovals: { release: true } } },
      { checkpoint: restored.run.checkpoints.at(-1)!, previousSteps: restored.run.steps, previousCheckpoints: restored.run.checkpoints });
    expect(result.status).toBe("failed");
    expect(JSON.stringify(result.output)).toContain("no-secrets");
    expect(model.calls).toBe(0);
  });

  it("preserves explicit OmegaAgent checks selected by app preparation when the runner receives its spec", async () => {
    const { keeper, model } = fixture();
    const selected = { ...keeper, guardrailChecks: [{ id: "no-secrets", check: () => ({ action: "block" as const, reason: "explicit workflow policy" }) }] };
    const app = createOmega({ providers: [model] });
    const graph = defineWorkflow({ name: "Explicit checks", steps: [agentStep("answer", selected)] });
    const result = await app.runWorkflow(graph, "clean input still requires review");
    expect(result.status).toBe("refused");
    expect(JSON.stringify(result.output)).toContain("explicit workflow policy");
    expect(model.calls).toBe(0);
  });

  it("keeps explicit runtime checks on plain serialized specs and permits clean input", async () => {
    const { keeper, model, runtime } = fixture();
    const spec = JSON.parse(JSON.stringify(keeper.spec)) as typeof keeper.spec;
    const explicit = runtime();
    explicit.guardrailChecks.setAgentChecks(spec.id, [{ id: "no-secrets", stages: ["input"], check: secretsCheck() }]);
    const runner = new AgentWorkflowRunner({ runtime: explicit, agents: [spec] });
    const graph = defineWorkflow({ name: "Guarded", steps: [agentStep("answer", spec)] }).workflow;
    expect((await runner.run(graph, { input: secret })).status).toBe("refused");
    expect(model.calls).toBe(0);
    expect((await runner.run(graph, { input: "hello" })).status).toBe("succeeded");
    expect(model.calls).toBe(1);
  });
});
