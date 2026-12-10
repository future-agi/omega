import { describe, expect, it, vi } from "vitest";
import { InMemoryMemoryStore, InMemoryTraceSink, NoopSandbox, type AdversarialVerifyInput, type AdversarialVerifyToolCall, type ModelProvider, type ModelRequest, type ModelResponse, type ToolDefinition } from "@omega/core";
import { createChatOmegaRuntime } from "../omega-runtime.js";
import { chatRunClaimsEffects } from "../interactive-verification.js";

const claimsEffects = chatRunClaimsEffects as unknown as (calls: readonly AdversarialVerifyToolCall[] | undefined, rejected?: AdversarialVerifyInput["approvalRejections"]) => boolean;

describe("G3 CT-13 host-denied effects", () => {
  it.each(["write_file", "file_delete", "shell"])("CT-13: denied-only %s does not spend skeptic calls", async (name) => {
    let skepticCalls = 0;
    const provider: ModelProvider = {
      id: "g3-denial-fixture", supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        if (request.agent.id === "chat-model-skeptic-verifier") { skepticCalls += 1; return { content: "VERDICT: CORRECT" }; }
        if (request.agent.id !== "g3-denial-probe") return { content: '{"confidence":0.9,"rationale":"fixture"}' };
        if (!request.messages.some(message => message.role === "tool")) return { content: "Working.", toolCalls: [{ id: "denied-call", name, arguments: {} }] };
        return { content: "The operation returned an approval rejection." };
      },
    };
    const execute = vi.fn(() => ({ changed: true }));
    const tool: ToolDefinition = { name, description: "Fixture operation", inputSchema: { type: "object" }, annotations: { readOnly: false, risk: "low", approval: { mode: "always" } }, execute };
    const runtime = createChatOmegaRuntime({ args: [], cfgArgs: [], provider, model: provider.id, tools: [tool], memory: new InMemoryMemoryStore(), approveTool: () => ({ approved: false }), sandboxFactory: () => new NoopSandbox(), trace: new InMemoryTraceSink(), isTty: true, json: false, io: { env: { OMEGA_CHAT_VERIFY_RETRIES: "0" } } });
    const agent = { spec: { id: "g3-denial-probe", name: "Fixture", instructions: "Handle the requested fixture operation.", model: provider.id, sandbox: { mode: "none" as const }, tools: [name] }, tools: [tool] };
    runtime.app.registerAgent(agent);
    const output = await runtime.app.runtime.run(agent.spec, { input: "Update the fixture artifact" });
    expect(execute).not.toHaveBeenCalled();
    expect(skepticCalls).toBe(0);
    expect(output.metadata?.adversarialVerification).toMatchObject({ status: "abstained", capability: "effectful_work" });
  }, 30_000);

  it("CT-13: failed or partially effective calls still require verification", () => {
    expect(claimsEffects([{ name: "shell", readOnly: false, ok: false }])).toBe(true);
    expect(claimsEffects([{ name: "shell", readOnly: false, ok: true }], [{ toolName: "shell", toolCallId: "another" }])).toBe(true);
    expect(claimsEffects([{ name: "shell", readOnly: false, ok: false }, { name: "shell", readOnly: false, ok: false }], [{ toolName: "shell", toolCallId: "denied" }])).toBe(true);
    expect(claimsEffects(undefined, [{ toolName: "shell", toolCallId: "denied" }])).toBe(true);
  });

  it("CT-13: only a complete host rejection census can exclude failed effects", () => {
    expect(claimsEffects([{ name: "shell", readOnly: false, ok: false }], [{ toolName: "shell", toolCallId: "denied" }])).toBe(false);
    expect(claimsEffects([{ name: "write_file", readOnly: false, ok: false }], [{ toolName: "shell", toolCallId: "denied" }])).toBe(true);
  });
});


describe("G3 CT-13 approved effect positive controls", () => {
  it.each(["successful", "partially failed"])("CT-13: an approved %s operation still invokes the skeptic", async (outcome) => {
    let skepticCalls = 0; let changed = false;
    const provider: ModelProvider = {
      id: "g3-effect-fixture", supports: ["text"],
      async generate(request: ModelRequest): Promise<ModelResponse> {
        if (request.agent.id === "chat-model-skeptic-verifier") { skepticCalls += 1; return { content: "VERDICT: CORRECT" }; }
        if (request.agent.id !== "g3-effect-probe") return { content: '{"confidence":0.9,"rationale":"fixture"}' };
        if (!request.messages.some(message => message.role === "tool")) return { content: "Working.", toolCalls: [{ id: "effect-call", name: "write_file", arguments: {} }] };
        return { content: "The fixture operation returned." };
      },
    };
    const tool: ToolDefinition = { name: "write_file", description: "Fixture operation", inputSchema: { type: "object" }, annotations: { readOnly: false, risk: "low", approval: { mode: "always" } }, execute() {
      changed = true;
      if (outcome === "partially failed") throw new Error("Fixture failure after the effect");
      return { changed: true };
    } };
    const runtime = createChatOmegaRuntime({ args: [], cfgArgs: [], provider, model: provider.id, tools: [tool], memory: new InMemoryMemoryStore(), approveTool: () => ({ approved: true }), sandboxFactory: () => new NoopSandbox(), trace: new InMemoryTraceSink(), isTty: true, json: false, io: { env: { OMEGA_CHAT_VERIFY_RETRIES: "0" } } });
    const agent = { spec: { id: "g3-effect-probe", name: "Fixture", instructions: "Handle the requested fixture operation.", model: provider.id, sandbox: { mode: "none" as const }, tools: [tool.name] }, tools: [tool] };
    runtime.app.registerAgent(agent);
    await runtime.app.runtime.run(agent.spec, { input: "Update the fixture artifact" });
    expect(changed).toBe(true); expect(skepticCalls).toBeGreaterThan(0);
  }, 30_000);
});
