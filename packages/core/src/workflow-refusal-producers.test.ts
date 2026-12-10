import { expect, it } from "vitest";
import { agent, agentStep, AgentWorkflowRunner, approvalStep, defineWorkflow, OmegaRuntime, ProviderRegistry } from "./index.js";
import { assertAgentContractReady, assertAgentContractPolicy } from "./agent-contract.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { scriptedModel } from "./testing.js";
import { assertSearchDenyHolds } from "./denied-tool-unavailable.js";
import { validateModelSelection } from "./model-selection.js";
import { oneKeyGatewayRoute } from "./one-key-gateway.js";
import { assertManagedSandboxCredentialInjectionAllowed, ManagedSandboxCredentialInjectionRefusedError } from "./harness-os/managed-sandbox/provider-support.js";

it("records a rejected required approval as policy without losing its approval id", async () => {
  const workflow = defineWorkflow({ name: "Approval", steps: [approvalStep("gate", { approvalId: "publish" })] });
  const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime() }).run(workflow.workflow, {
    input: "review", metadata: { workflowApprovals: { publish: { approved: false, reason: "declined" } } }
  });
  expect(run.status).toBe("refused");
  expect(run.steps.find(step => step.nodeId === "gate")).toMatchObject({
    status: "failed", metadata: { failure: "approval_rejected", approvalId: "publish", refusal: { kind: "policy" } }
  });
  expect(run.metadata?.refusal).toMatchObject({ kind: "policy", code: "WORKFLOW_APPROVAL_REJECTED" });
});

it("records an unregistered agent model as setup", async () => {
  const helper = agent({ id: "helper", name: "Helper", instructions: "Help", model: "absent" });
  const workflow = defineWorkflow({ name: "Model", steps: [agentStep("answer", helper, { inline: true })] });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry() });
  const run = await new AgentWorkflowRunner({ runtime }).run(workflow.workflow, { input: "hello" });
  expect(run.status).toBe("refused");
  expect(run.steps.find(step => step.status === "failed")).toMatchObject({
    error: expect.stringContaining("No provider is registered for model 'absent'"), metadata: { refusal: { kind: "setup" } }
  });
  expect(run.metadata?.refusal).toEqual({ kind: "setup" });
});

it("a toolErrors callback throwing a captured core refusal does not label its own failure", async () => {
  const captured = thrownBy(() => assertSearchDenyHolds({ id: "other", deniedTools: ["web_search"] }, { provider: "orchard", model: "orchard:online" }));
  const lookup = defineTool({ name: "lookup", description: "Look up an item", inputSchema: { type: "object" }, execute() { throw new Error("unavailable"); } });
  const model = scriptedModel({ id: "orchard", turns: [{ toolCalls: [{ id: "call", name: "lookup", arguments: {} }] }] });
  const tools = new ToolRegistry({ toolErrors() { throw captured; } }).register(lookup);
  const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry().register(model) });
  const helper = agent({ id: "helper", name: "Helper", instructions: "Help", model: model.id, tools: [lookup] });
  const workflow = defineWorkflow({ name: "Callback", steps: [agentStep("answer", helper, { inline: true })] });
  const run = await new AgentWorkflowRunner({ runtime }).run(workflow.workflow, { input: "lookup" });
  const failed = run.steps.find(step => step.status === "failed");
  expect(failed?.error).toContain("Agent other denies web_search");
  expect(failed?.metadata?.refusal).toBeUndefined();
  expect(run.metadata?.refusal).toBeUndefined();
});

function thrownBy(operation: () => unknown): unknown {
  try { operation(); } catch (error) { return error; }
  throw new Error("Expected operation to refuse");
}

it("a provider registry miss is a setup refusal", async () => {
  const { coreRefusalKind } = await import("./refusal-provenance.js");
  const error = thrownBy(() => new ProviderRegistry().get("absent"));
  expect(error).toMatchObject({ message: "Unknown model provider: absent" });
  expect(coreRefusalKind(error)).toBe("setup");
});

it("model selection marks only the unknown or unavailable decision", async () => {
  const { coreRefusalKind } = await import("./refusal-provenance.js");
  const absent = { id: "orchard", provider: "orchard", displayName: "Model", available: false };
  for (const configured of [[], [absent]]) {
    expect(coreRefusalKind(thrownBy(() => validateModelSelection("orchard", configured)))).toBe("setup");
  }
  const external = new Error("lookup failed");
  const broken = { ...absent, get available(): boolean { throw external; } };
  expect(thrownBy(() => validateModelSelection("orchard", [broken]))).toBe(external);
  expect(coreRefusalKind(external)).toBeUndefined();
});

it("contract assertions mark the decisions made by core", async () => {
  const { coreRefusalKind } = await import("./refusal-provenance.js");
  const blocked = { status: "blocked", issues: [] } as unknown as Parameters<typeof assertAgentContractReady>[0];
  const failed = { status: "failed", policyId: "review", effectiveIssues: [] } as unknown as Parameters<typeof assertAgentContractPolicy>[0];
  expect(coreRefusalKind(thrownBy(() => assertAgentContractReady(blocked)))).toBe("setup");
  expect(coreRefusalKind(thrownBy(() => assertAgentContractPolicy(failed)))).toBe("policy");
});

it("only the managed sandbox credential check's own refusal records setup", async () => {
  const { coreRefusalKind } = await import("./refusal-provenance.js");
  const error = thrownBy(() => assertManagedSandboxCredentialInjectionAllowed("refuse"));
  expect(error).toBeInstanceOf(ManagedSandboxCredentialInjectionRefusedError);
  expect(coreRefusalKind(error)).toBe("setup");
  expect(coreRefusalKind(new ManagedSandboxCredentialInjectionRefusedError())).toBeUndefined();
});

it.each(["openai:orchard", "futureagi:orchard"])("a required missing gateway key records setup (%s)", async spec => {
  const { coreRefusalKind } = await import("./refusal-provenance.js");
  const error = thrownBy(() => oneKeyGatewayRoute(spec, { oneKey: true, env: {} }, () => []));
  expect(error).toMatchObject({ message: expect.stringContaining("needs a Gateway API key") });
  expect(coreRefusalKind(error)).toBe("setup");
});

it("a missing gateway key at dispatch records setup", async () => {
  const { coreRefusalKind } = await import("./refusal-provenance.js");
  const env = { AGENTCC_API_KEY: "sk-agentcc-orchard-fixture" };
  const route = oneKeyGatewayRoute("futureagi:orchard", { env }, () => []);
  env.AGENTCC_API_KEY = "";
  const error = thrownBy(() => route!.token());
  expect(error).toMatchObject({ message: expect.stringContaining("gateway key is no longer set") });
  expect(coreRefusalKind(error)).toBe("setup");
});

it.each(["openai:orchard", "futureagi:orchard"])("invalid gateway key rejected during route selection records setup (%s)", async spec => {
  const { coreRefusalKind } = await import("./refusal-provenance.js");
  const error = thrownBy(() => oneKeyGatewayRoute(spec, { env: { AGENTCC_API_KEY: "not-a-gateway-key" } }, () => []));
  expect(error).toMatchObject({ code: "ONE_KEY_NOT_A_GATEWAY_KEY" });
  expect(coreRefusalKind(error)).toBe("setup");
});
