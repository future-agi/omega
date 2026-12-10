import { afterEach, describe, expect, it, vi } from "vitest";
import {
  agent, agentStep, AgentWorkflowRunner, createProviderFromModel, defineWorkflow, mapStep,
  OmegaRuntime, ProviderRegistry, resetKnownSecretValuesSourcesForTests, StructuredResponsesProvider, subworkflowStep,
  type AgentWorkflowRunOutput, type ModelProvider, type ModelResponse, type ModelStreamEvent
} from "./index.js";
import { resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";

function answerStep(provider: ModelProvider) {
  const helper = agent({ id: "orchard-helper", name: "Helper", model: provider.id, instructions: "Help" });
  return agentStep("answer", helper, { inline: true });
}

function expectRefusal(run: AgentWorkflowRunOutput, kind: "policy" | "setup", nodeId = "answer") {
  expect(run.status).toBe("refused");
  const step = run.steps.find(step => step.nodeId === nodeId && step.status === "failed");
  expect(step?.metadata?.refusal).toEqual({ kind });
  expect(run.metadata?.refusal).toEqual({ kind });
}

describe("gateway refusals on workflow steps", () => {
  const root = "https://orchard.example.invalid/v1";
  afterEach(() => {
    resetOneKeyCatalogueCacheForTests();
    resetKnownSecretValuesSourcesForTests();
  });

  it.each([
    { name: "chat permission denied", code: "permission_denied", status: 403, source: "chat", kind: "policy", streaming: "off" },
    { name: "stream permission denied", code: "permission_denied", status: 403, source: "chat", kind: "policy", streaming: "auto" },
    { name: "chat key rejected", code: "invalid_api_key", status: 401, source: "chat", kind: "setup", streaming: "off" },
    { name: "catalogue key rejected", code: "invalid_api_key", status: 401, source: "catalogue", kind: "setup", streaming: "off" },
    { name: "model absent from catalogue", code: "", status: 200, source: "catalogue", kind: "setup", streaming: "off" }
  ] as const)("$name records $kind", async ({ code, status, source, kind, streaming }) => {
    const paths: string[] = [];
    const chatStreams: boolean[] = [];
    const transport: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      paths.push(url);
      if (url === `${root}/models` && (source === "chat" || status === 200)) {
        return Response.json({ data: [{ id: source === "chat" ? "openai/gpt-4o-mini" : "other/model" }] });
      }
      if (url === `${root}/chat/completions`) {
        chatStreams.push(JSON.parse(String(init?.body)).stream === true);
      }
      return Response.json({ error: { code } }, { status, headers: { "x-agentcc-dispatched": "false" } });
    };
    const provider = createProviderFromModel("openai:gpt-4o-mini", {
      env: { AGENTCC_API_KEY: "sk-agentcc-public-test-fixture", AGENTCC_BASE_URL: root }, fetch: transport,
      retry: { maxRetries: 1, baseDelayMs: 0 }
    });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), streaming });
    const workflow = defineWorkflow({ name: "Gateway", steps: [answerStep(provider)] });
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow.workflow, { input: "hello" });
    expect(paths).toEqual(source === "catalogue" ? [`${root}/models`] : [`${root}/models`, `${root}/chat/completions`]);
    expect(chatStreams).toEqual(source === "chat" ? [streaming === "auto"] : []);
    expectRefusal(run, kind);
  });
});

describe("provider and guardrail refusals on workflow steps", () => {
  it.each(["off", "auto"] as const)("an opted-in model refusal records policy (streaming %s)", async streaming => {
    const response: ModelResponse = { content: "No", decline: { kind: "classifier_refusal", providerReason: "refusal" } };
    const generate = vi.fn(async () => response);
    const stream = vi.fn(async function* (): AsyncIterable<ModelStreamEvent> {
      yield { kind: "model.stream.completed", response };
    });
    const provider: ModelProvider = { id: "orchard", supports: ["text"], generate, stream };
    // The host opts into refusal errors on runtime.run; workflow step hooks only compose listeners.
    class RefusalAsErrorRuntime extends OmegaRuntime {
      override run(...[spec, input, options]: Parameters<OmegaRuntime["run"]>) {
        return super.run(spec, input, { ...options, onModelRefusal: "error" });
      }
    }
    const runtime = new RefusalAsErrorRuntime({ providers: new ProviderRegistry().register(provider), streaming });
    const workflow = defineWorkflow({ name: "Model", steps: [answerStep(provider)] });
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow.workflow, { input: "hello" });
    expect(generate).toHaveBeenCalledTimes(streaming === "off" ? 1 : 0);
    expect(stream).toHaveBeenCalledTimes(streaming === "auto" ? 1 : 0);
    expectRefusal(run, "policy");
  });

  it("a provider that cannot honor a search-tool denial records policy", async () => {
    const transport = vi.fn(async () => Response.json({ id: "result", object: "response", status: "completed", model: "orchard", output: [{ type: "web_search_call", id: "call" }] }));
    const provider = new StructuredResponsesProvider({ id: "orchard", model: "orchard", baseUrl: "https://orchard.example.invalid/v1", fetch: transport });
    const helper = agent({ id: "helper", name: "Helper", instructions: "Help", model: provider.id, deniedTools: ["web_search"] });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), streaming: "off" });
    const workflow = defineWorkflow({ name: "Search", steps: [agentStep("answer", helper, { inline: true })] });
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow.workflow, { input: "hello" });
    expect(transport).toHaveBeenCalledOnce();
    expect(run.steps.find(step => step.status === "failed")?.error).toContain("searched anyway");
    expectRefusal(run, "policy");
  });

  it("a parallel input guardrail that blocks after the model starts records policy", async () => {
    let started!: () => void;
    const modelStarted = new Promise<void>(resolve => { started = resolve; });
    const generate = vi.fn(async () => { started(); return { content: "answer" }; });
    const provider: ModelProvider = { id: "orchard", supports: ["text"], generate };
    const helper = agent({ id: "helper", name: "Helper", model: provider.id, instructions: "Help", guardrails: [
      { id: "review", description: "Review input", severity: "block", stages: ["input"] }
    ] });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), guardrailChecks: [
      { id: "review", stages: ["input"], executionMode: "parallel", async check() { await modelStarted; return { action: "block", reason: "review failed" }; } }
    ] });
    const workflow = defineWorkflow({ name: "Review", steps: [agentStep("answer", helper, { inline: true })] });
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow.workflow, { input: "hello" });
    expect(generate).toHaveBeenCalledOnce();
    expectRefusal(run, "policy");
  });

  it("a retried output guardrail block reaches a parent through a mapped child", async () => {
    const generate = vi.fn(async () => ({ content: "answer" }));
    const provider: ModelProvider = { id: "orchard", supports: ["text"], generate };
    const helper = agent({ id: "helper", name: "Helper", model: provider.id, instructions: "Help", guardrails: [
      { id: "review", description: "Review output", severity: "block", stages: ["output"], check: () => ({ action: "block", reason: "review failed" }) }
    ] });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
    const leaf = defineWorkflow({ name: "Leaf", steps: [agentStep("answer", helper, { inline: true, retry: { maxAttempts: 2 } })] });
    const middle = defineWorkflow({ name: "Middle", steps: [mapStep("each", leaf)] });
    const outer = defineWorkflow({ name: "Outer", steps: [subworkflowStep("batch", middle)] });
    const run = await new AgentWorkflowRunner({ runtime }).run(outer.workflow, { input: ["item"] });
    expect(generate).toHaveBeenCalledTimes(2);
    expectRefusal(run, "policy", "batch");
  });
});
