import { homedir } from "node:os";
import { expect, it } from "vitest";
import {
  agent, agentStep, AgentWorkflowRunner, approvalStep, defineWorkflow, isRefusal, OmegaRuntime, ProviderRegistry, refusal, RefusalError,
  type RefusalEnvelope, type RefusalKind
} from "./index.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { scriptedModel } from "./testing.js";

const KINDS: readonly RefusalKind[] = ["policy", "setup", "trust", "limit", "auth", "input"];

it("refusal() returns a branded RefusalError whose envelope has the spec shape", () => {
  const envelope: RefusalEnvelope = {
    kind: "trust", code: "TRUST_FOLDER_UNDECIDED", cause: "The folder has no trust decision.", next: "Run omega trust.",
    docs: "docs/public-docs/reference/refusals.md#trust", retryable: false
  };
  const error = refusal(envelope);
  expect(error).toBeInstanceOf(RefusalError);
  expect(error).toBeInstanceOf(Error);
  expect(error.name).toBe("RefusalError");
  expect(error.message).toBe(envelope.cause);
  expect(error.refusal).toEqual(envelope);
  expect(Object.isFrozen(error.refusal)).toBe(true);
  expect(isRefusal(error)).toBe(true);
  for (const kind of KINDS) expect(refusal({ kind, code: "WORKFLOW_KIND_CHECK", cause: "Declined.", next: "Change the request." }).refusal.kind).toBe(kind);
});

it("isRefusal reads the brand, not the message, the name or the class", () => {
  expect(isRefusal(new Error("refused: policy denied"))).toBe(false);
  expect(isRefusal(Object.assign(new Error("Declined."), { name: "RefusalError", refusal: { kind: "policy", code: "X_Y", cause: "c", next: "n" } }))).toBe(false);
  expect(isRefusal(new RefusalError({ kind: "policy", code: "WORKFLOW_COPY", cause: "Declined.", next: "Change it." }))).toBe(false);
  expect(isRefusal(undefined)).toBe(false);
});

it("refusal() rejects an envelope with no code, cause or next", () => {
  expect(() => refusal({ kind: "policy", code: "lowercase", cause: "Declined.", next: "Change it." })).toThrow(TypeError);
  expect(() => refusal({ kind: "policy", code: "WORKFLOW_EMPTY", cause: " ", next: "Change it." })).toThrow(TypeError);
  expect(() => refusal({ kind: "policy", code: "WORKFLOW_EMPTY", cause: "Declined.", next: "" })).toThrow(TypeError);
  expect(() => refusal({ kind: "nope" as RefusalKind, code: "WORKFLOW_EMPTY", cause: "Declined.", next: "Change it." })).toThrow(TypeError);
});

it("refusal() scrubs a key-bearing URL, URL userinfo and the home directory from cause and next", () => {
  const key = "sk-ant-api03-SYNTHETICrefusalKey0000000000000000000000TEST";
  const error = refusal({
    kind: "auth", code: "GATEWAY_KEY_REJECTED",
    cause: `The gateway at https://operator:hunter2secret@gateway.example.test/v1?api_key=${key} rejected the key.`,
    next: `Set a valid key in ${homedir()}/.omega/env and run the request again.`
  });
  expect(error.refusal.cause).not.toContain(key);
  expect(error.refusal.cause).not.toContain("hunter2secret");
  expect(error.refusal.cause).toContain("gateway.example.test");
  expect(error.message).toBe(error.refusal.cause);
  expect(error.refusal.next).toContain("~/.omega/env");
  expect(error.refusal.next).not.toContain(homedir());
});

it("a branded refusal survives the step catch as metadata.refusal with every envelope field", async () => {
  const workflow = defineWorkflow({ name: "Approval", steps: [approvalStep("gate", { approvalId: "publish" })] });
  const run = await new AgentWorkflowRunner({ runtime: new OmegaRuntime() }).run(workflow.workflow, {
    input: "review", metadata: { workflowApprovals: { publish: { approved: false, reason: "declined" } } }
  });
  const step = run.steps.find((item) => item.nodeId === "gate");
  expect(step?.status).toBe("failed");
  expect(step?.metadata?.refusal).toMatchObject({ kind: "policy", code: "WORKFLOW_APPROVAL_REJECTED" });
  expect(step?.metadata?.refusal?.cause).toEqual(expect.any(String));
  expect(step?.metadata?.refusal?.next).toEqual(expect.any(String));
  expect(run.refusal).toEqual(step?.metadata?.refusal);
});

it("a tool error whose text says refused stays a failure, and so does a refusal a tool throws", async () => {
  for (const thrown of [() => new Error("refused: the upstream policy refused this call"),
    () => refusal({ kind: "policy", code: "WORKFLOW_TOOL_COPY", cause: "Refused by the tool.", next: "Ask again." })]) {
    const lookup = defineTool({ name: "lookup", description: "Look up an item", inputSchema: { type: "object" }, execute() { throw thrown(); } });
    const model = scriptedModel({ id: "orchard", turns: [{ toolCalls: [{ id: "call", name: "lookup", arguments: {} }] }] });
    const tools = new ToolRegistry({ toolErrors: "raise" }).register(lookup);
    const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry().register(model) });
    const helper = agent({ id: "helper", name: "Helper", instructions: "Help", model: model.id, tools: [lookup] });
    const workflow = defineWorkflow({ name: "Tool", steps: [agentStep("answer", helper, { inline: true })] });
    const run = await new AgentWorkflowRunner({ runtime }).run(workflow.workflow, { input: "lookup" });
    expect(run.status).toBe("failed");
    expect(run.steps.find((item) => item.status === "failed")?.metadata?.refusal).toBeUndefined();
    expect(run.refusal).toBeUndefined();
  }
});
