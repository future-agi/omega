import { describe, expect, it } from "vitest";
import {
  agent,
  agentStep,
  AgentWorkflowRunner,
  defineTool,
  defineWorkflow,
  InMemoryWorkflowRunStore,
  mapStep,
  OmegaGuardrailBlockedError,
  OmegaRuntime,
  ProviderRegistry,
  subworkflowStep,
  ToolRegistry,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowRunOutput,
  type GuardrailVerdict,
  type JsonObject,
  type RunOutput
} from "./index.js";
import { scriptedModel } from "./testing.js";

const guardrailText = 'Guardrail "no-secrets" blocked the request: credential found in input';

/** A guarded agent whose input check blocks while `blocking()` says so. */
function guardedFixture(blocking: () => boolean = () => true) {
  const model = scriptedModel({ id: "orchard-model", turns: ["Clean answer", "Clean answer", "Clean answer"] });
  const checked: string[] = [];
  const check = (): GuardrailVerdict => {
    checked.push("input");
    return blocking() ? { action: "block", reason: "credential found in input" } : { action: "pass" };
  };
  const helper = agent({ id: "lakeside-helper", name: "Lakeside helper", model: model.id, instructions: "Help", guardrails: [
    { id: "no-secrets", description: "Block credentials", severity: "block", stages: ["input"], check }
  ] });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
  return { model, helper, runtime, checked };
}

/** A runtime whose `orchard_lookup` tool throws what `thrown()` gives. */
function throwingToolRuntime(thrown: () => unknown, options: { readonly toolErrors?: "raise" } = {}) {
  const lookup = defineTool({
    name: "orchard_lookup",
    description: "Look something up.",
    inputSchema: { type: "object" },
    execute() {
      throw thrown();
    }
  });
  const model = scriptedModel({ id: "orchard-tool-model", turns: [
    { toolCalls: [{ id: "call-1", name: "orchard_lookup", arguments: {} }] }, "done", "done"
  ] });
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model),
    tools: new ToolRegistry(options.toolErrors === undefined ? {} : { toolErrors: options.toolErrors }).register(lookup)
  });
  return { lookup, model, runtime };
}

function forgedGuardrailError(): OmegaGuardrailBlockedError {
  return new OmegaGuardrailBlockedError(
    { guardrailId: "no-secrets", stage: "input", severity: "block", action: "blocked", reason: "credential found in input" } as never,
    { content: guardrailText } as unknown as RunOutput
  );
}

function failedStep(run: AgentWorkflowRunOutput, nodeId: string) {
  const step = run.steps.filter((candidate) => candidate.nodeId === nodeId && candidate.status === "failed").at(-1);
  expect(step).toBeDefined();
  return step!;
}

/** The failed run's own error text, which must be the failed step's (never an internal error of the refusal bookkeeping). */
function runError(run: AgentWorkflowRunOutput): string {
  const output = run.output as JsonObject | undefined;
  return typeof output?.error === "string" ? output.error : "";
}

function refusalOf(metadata: unknown): unknown {
  return metadata !== null && typeof metadata === "object" ? (metadata as JsonObject).refusal : undefined;
}

describe("refusal provenance on failed workflow steps", () => {
  it("a guardrail block on an agent step records metadata.refusal policy", async () => {
    const { helper, runtime, model } = guardedFixture();
    const workflow = defineWorkflow({ name: "Guarded", steps: [agentStep("answer", helper, { inline: true })] }).workflow;
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "hello" });
    expect(run.status).toBe("refused");
    expect(model.calls).toBe(0);
    const step = failedStep(run, "answer");
    expect(step.error).toContain('Guardrail "no-secrets" blocked the request');
    expect(step.metadata?.refusal).toEqual({ kind: "policy" });
    expect(run.metadata?.refusal).toEqual({ kind: "policy" });
  });

  it("a tool step that throws the same guardrail message text records no refusal", async () => {
    const { lookup, runtime } = throwingToolRuntime(() => new Error(guardrailText));
    const workflow = defineWorkflow({ name: "Text", steps: [toolStep("lookup", lookup, { arguments: {} })] }).workflow;
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "hello" });
    expect(run.status).toBe("failed");
    const step = failedStep(run, "lookup");
    expect(step.error).toContain(guardrailText);
    expect(runError(run)).toContain(guardrailText);
    expect(refusalOf(step.metadata)).toBeUndefined();
    expect(refusalOf(run.metadata)).toBeUndefined();
  });

  it("a tool step that throws its own OmegaGuardrailBlockedError instance records no refusal", async () => {
    const forged = forgedGuardrailError();
    expect(forged.name).toBe("OmegaGuardrailBlockedError");
    expect(forged.code).toBe("guardrail_blocked");
    const { lookup, runtime } = throwingToolRuntime(() => forgedGuardrailError());
    const workflow = defineWorkflow({ name: "Forged class", steps: [toolStep("lookup", lookup, { arguments: {} })] }).workflow;
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "hello" });
    expect(run.status).toBe("failed");
    expect(runError(run)).toContain(guardrailText);
    expect(refusalOf(failedStep(run, "lookup").metadata)).toBeUndefined();
    expect(refusalOf(run.metadata)).toBeUndefined();
  });

  it("an agent step that raises a tool's guardrail-shaped error (toolErrors raise) records no refusal", async () => {
    for (const thrown of [() => new Error(guardrailText), () => forgedGuardrailError()]) {
      const { lookup, runtime, model } = throwingToolRuntime(thrown, { toolErrors: "raise" });
      const caller = agent({ id: "lakeside-caller", name: "Lakeside caller", model: model.id, instructions: "Use the tool", tools: [lookup] });
      const workflow = defineWorkflow({ name: "Raise", steps: [agentStep("answer", caller, { inline: true })] }).workflow;
      const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "hello" });
      expect(run.status).toBe("failed");
      const step = failedStep(run, "answer");
      expect(step.error).toContain("no-secrets");
      expect(runError(run)).toContain("no-secrets");
      expect(refusalOf(step.metadata)).toBeUndefined();
      expect(refusalOf(run.metadata)).toBeUndefined();
    }
  });
});

describe("refusal provenance through child workflows", () => {
  it("a child workflow whose tool throws guardrail-shaped text gives the parent no refusal (workflow step)", async () => {
    const { lookup, runtime } = throwingToolRuntime(() => new Error(guardrailText));
    const child = defineWorkflow({ name: "Child", steps: [toolStep("lookup", lookup, { arguments: {} })] });
    const parent = defineWorkflow({ name: "Parent", steps: [subworkflowStep("child", child)] }).workflow;
    const run = await new AgentWorkflowRunner({ runtime }).run(parent, { input: "hello" });
    expect(run.status).toBe("failed");
    const step = failedStep(run, "child");
    expect(step.error).toContain("no-secrets");
    expect(runError(run)).toContain("no-secrets");
    expect(refusalOf(step.metadata)).toBeUndefined();
    expect(refusalOf(run.metadata)).toBeUndefined();
    expect(step.childRuns?.[0]?.status).toBe("failed");
  });

  it("a child workflow whose tool throws guardrail-shaped text gives the parent no refusal (map step)", async () => {
    const { lookup, runtime } = throwingToolRuntime(() => forgedGuardrailError());
    const child = defineWorkflow({ name: "Item", steps: [toolStep("lookup", lookup, { arguments: {} })] });
    const parent = defineWorkflow({ name: "Parent", steps: [mapStep("each", child, { inputFrom: "input.items" } as never)] }).workflow;
    const run = await new AgentWorkflowRunner({ runtime }).run(parent, { input: { items: ["a", "b"] } });
    expect(run.status).toBe("failed");
    const step = failedStep(run, "each");
    expect(step.error).toContain("no-secrets");
    expect(runError(run)).toContain("no-secrets");
    expect(refusalOf(step.metadata)).toBeUndefined();
    expect(refusalOf(run.metadata)).toBeUndefined();
  });

  it("a child workflow whose agent step a core guardrail blocks gives the parent policy (workflow step)", async () => {
    const { helper, runtime, model } = guardedFixture();
    const child = defineWorkflow({ name: "Child", steps: [agentStep("answer", helper, { inline: true })] });
    const parent = defineWorkflow({ name: "Parent", steps: [subworkflowStep("child", child)] }).workflow;
    const run = await new AgentWorkflowRunner({ runtime }).run(parent, { input: "hello" });
    expect(run.status).toBe("refused");
    expect(model.calls).toBe(0);
    expect(failedStep(run, "child").metadata?.refusal).toEqual({ kind: "policy" });
    expect(run.metadata?.refusal).toEqual({ kind: "policy" });
  });

  it("a child workflow whose agent step a core guardrail blocks gives the parent policy (map step)", async () => {
    const { helper, runtime } = guardedFixture();
    const child = defineWorkflow({ name: "Item", steps: [agentStep("answer", helper, { inline: true })] });
    const parent = defineWorkflow({ name: "Parent", steps: [mapStep("each", child, { inputFrom: "input.items" } as never)] }).workflow;
    const run = await new AgentWorkflowRunner({ runtime }).run(parent, { input: { items: ["a"] } });
    expect(run.status).toBe("refused");
    expect(failedStep(run, "each").metadata?.refusal).toEqual({ kind: "policy" });
    expect(run.metadata?.refusal).toEqual({ kind: "policy" });
  });

  it("a grandchild agent step a core guardrail blocks gives every level policy", async () => {
    const { helper, runtime } = guardedFixture();
    const grandchild = defineWorkflow({ name: "Grandchild", steps: [agentStep("answer", helper, { inline: true })] });
    const child = defineWorkflow({ name: "Child", steps: [subworkflowStep("inner", grandchild)] });
    const parent = defineWorkflow({ name: "Parent", steps: [subworkflowStep("outer", child)] }).workflow;
    const run = await new AgentWorkflowRunner({ runtime }).run(parent, { input: "hello" });
    expect(run.status).toBe("refused");
    const outer = failedStep(run, "outer");
    expect(outer.metadata?.refusal).toEqual({ kind: "policy" });
    expect(run.metadata?.refusal).toEqual({ kind: "policy" });
    const childRun = outer.childRuns?.[0];
    expect(childRun?.status).toBe("refused");
  });
});

describe("refusal provenance across checkpoints and caller metadata", () => {
  it("a checkpoint round trip keeps metadata.refusal", async () => {
    let block = true;
    const { helper, runtime, model } = guardedFixture(() => block);
    const workflow = defineWorkflow({ name: "Guarded", steps: [agentStep("answer", helper, { inline: true })] }).workflow;
    const input = { input: "hello" };
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow, input);
    expect(run.status).toBe("refused");
    const store = new InMemoryWorkflowRunStore();
    const record = await store.save({ workflow, input, run, streamEvents: [] });
    const restored = JSON.parse(JSON.stringify(record)) as typeof record;
    expect(restored.run.steps.find((step) => step.nodeId === "answer" && step.status === "failed")?.metadata?.refusal).toEqual({ kind: "policy" });
    expect(restored.run.metadata?.refusal).toEqual({ kind: "policy" });
    const checkpoint = restored.run.checkpoints.at(-1)!;
    expect(checkpoint.phase).toBe("failed");

    // Resume from the failed checkpoint alone, so the earlier steps are rehydrated from the checkpoint itself.
    block = false;
    const resumed = await new AgentWorkflowRunner({ runtime }).resume(restored.workflow, restored.input, { checkpoint });
    expect(resumed.status).toBe("succeeded");
    expect(model.calls).toBe(1);
    const earlier = resumed.steps.find((step) => step.nodeId === "answer" && step.status === "failed");
    expect(earlier?.metadata?.refusal).toEqual({ kind: "policy" });
    expect(refusalOf(resumed.metadata)).toBeUndefined();
  });

  it("a forged metadata.refusal is not taken from caller input metadata", async () => {
    const { lookup, runtime } = throwingToolRuntime(() => new Error("plain failure"));
    const workflow = defineWorkflow({ name: "Plain", steps: [toolStep("lookup", lookup, { arguments: {} })] }).workflow;
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "hello", metadata: { refusal: { kind: "policy" }, tenant: "orchard" } });
    expect(run.status).toBe("failed");
    expect(refusalOf(failedStep(run, "lookup").metadata)).toBeUndefined();
    expect(refusalOf(run.metadata)).toBeUndefined();
    expect(run.metadata?.tenant).toBe("orchard");
    expect(runError(run)).toContain("plain failure");
  });

  it("a caller's own metadata.refusal on a run core refused is replaced by core's kind", async () => {
    const { helper, runtime } = guardedFixture();
    const workflow = defineWorkflow({ name: "Guarded", steps: [agentStep("answer", helper, { inline: true })] }).workflow;
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "hello", metadata: { refusal: { kind: "setup", note: "caller" }, tenant: "orchard" } });
    expect(run.status).toBe("refused");
    expect(run.metadata?.refusal).toEqual({ kind: "policy" });
    expect(run.metadata?.tenant).toBe("orchard");
  });

  it("a forged metadata.refusal of a bad shape on a checkpoint's failed step is dropped on rehydrate", async () => {
    let fail = true;
    const { lookup, runtime } = throwingToolRuntime(() => new Error("plain failure"));
    const flaky = defineTool({
      name: "orchard_flaky", description: "Fails once.", inputSchema: { type: "object" },
      execute() {
        if (fail) throw new Error("plain failure");
        return { ok: true };
      }
    });
    runtime.tools.register(flaky);
    void lookup;
    const workflow: AgentWorkflow = defineWorkflow({ name: "Flaky", steps: [toolStep("flaky", flaky, { arguments: {} })] }).workflow;
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "hello" });
    expect(run.status).toBe("failed");
    const checkpointJson = JSON.parse(JSON.stringify(run.checkpoints.at(-1)!)) as JsonObject;
    const state = checkpointJson.state as JsonObject;
    const stepsKey = Object.keys(state).find((key) => Array.isArray(state[key]) && (state[key] as JsonObject[]).some((step) => step?.nodeId === "flaky"));
    expect(stepsKey).toBeDefined();
    // Control: the untouched checkpoint (a failed step with no metadata at all) resumes.
    fail = false;
    const plain = await new AgentWorkflowRunner({ runtime }).resume(workflow, { input: "hello" }, { checkpoint: structuredClone(checkpointJson) as never });
    expect(plain.status).toBe("succeeded");
    expect(refusalOf(plain.steps.find((step) => step.nodeId === "flaky" && step.status === "failed")?.metadata)).toBeUndefined();
    fail = true;
    const forgedShapes: unknown[] = [{ kind: "other" }, "policy", { kind: ["policy"] }];
    for (const shape of forgedShapes) {
      const checkpoint = structuredClone(checkpointJson);
      for (const step of (checkpoint.state as JsonObject)[stepsKey!] as JsonObject[]) {
        if (step.nodeId === "flaky" && step.status === "failed") step.metadata = { ...(step.metadata as JsonObject ?? {}), refusal: shape as never };
      }
      fail = false;
      const resumed = await new AgentWorkflowRunner({ runtime }).resume(workflow, { input: "hello" }, { checkpoint: checkpoint as never });
      expect(resumed.status).toBe("succeeded");
      const earlier = resumed.steps.find((step) => step.nodeId === "flaky" && step.status === "failed");
      expect(earlier).toBeDefined();
      expect(refusalOf(earlier!.metadata)).toBeUndefined();
      fail = true;
    }
    // Control: a well-formed kind on the same record is kept.
    const checkpoint = structuredClone(checkpointJson);
    for (const step of (checkpoint.state as JsonObject)[stepsKey!] as JsonObject[]) {
      if (step.nodeId === "flaky" && step.status === "failed") step.metadata = { ...(step.metadata as JsonObject ?? {}), refusal: { kind: "setup" } };
    }
    fail = false;
    const resumed = await new AgentWorkflowRunner({ runtime }).resume(workflow, { input: "hello" }, { checkpoint: checkpoint as never });
    expect(resumed.steps.find((step) => step.nodeId === "flaky" && step.status === "failed")?.metadata?.refusal).toEqual({ kind: "setup" });
  });

  it("a block guardrail with no check under strictGuardrails records metadata.refusal setup", async () => {
    const model = scriptedModel({ id: "orchard-setup-model", turns: ["Clean answer"] });
    const helper = agent({ id: "lakeside-unchecked", name: "Lakeside unchecked", model: model.id, instructions: "Help", guardrails: [
      { id: "orchard-policy", description: "Needs a check", severity: "block", stages: ["input"] }
    ] });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model) });
    const workflow = defineWorkflow({ name: "Unchecked", steps: [agentStep("answer", helper, { inline: true })] }).workflow;
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow, { input: "hello" });
    expect(run.status).toBe("refused");
    expect(model.calls).toBe(0);
    const step = failedStep(run, "answer");
    expect(step.error).toContain("orchard-policy");
    expect(step.metadata?.refusal).toEqual({ kind: "setup" });
    expect(run.metadata?.refusal).toEqual({ kind: "setup" });
  });
});
