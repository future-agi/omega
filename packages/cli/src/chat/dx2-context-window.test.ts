// Tests-first qualification revision; NOT_RUN at creation. Scripted providers only.
import { describe, expect, it } from "vitest";
import { DEFAULT_CONTEXT_WINDOW_TOKENS, InMemoryMemoryStore, InMemoryTraceSink, NoopSandbox, estimateContextTokens, modelContextWindow, type Message, type ModelProvider } from "@omega/core";
import { createChatOmegaRuntime } from "./omega-runtime.js";
import { createDynamicChatModelProvider } from "./provider-ref.js";

let calls = 0;
const provider = (id: string, extras: Partial<ModelProvider> = {}): ModelProvider => ({
  id, supports: ["text"], async generate() { calls++; throw new Error("No provider dispatch in a composition control"); },
  async *stream() { calls++; throw new Error("No stream dispatch in a composition control"); }, ...extras
});
function runtime(selection: ModelProvider | (() => ModelProvider)) {
  const getProvider = typeof selection === "function" ? selection : () => selection;
  // The fallback must NOT win over getProvider(), including for context limit resolution.
  return createChatOmegaRuntime({ args: [], cfgArgs: [], provider: provider("fallback"), getProvider,
    model: getProvider().id, tools: [], memory: new InMemoryMemoryStore(), trace: new InMemoryTraceSink(),
    approveTool: () => ({ approved: true }), sandboxFactory: () => new NoopSandbox(),
    isTty: false, json: true, io: { env: {} } });
}

describe("DX2 terminal selected-provider declarations", () => {
  it("rebinds one retained runtime in both directions, including login and alias routes", async () => {
    let selected = provider("echo");
    const chat = runtime(() => selected);
    const manager = chat.app.runtime.contextManager!;
    const messages: Message[] = Array.from({ length: 8 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user", content: `retained-${i}:` + "x".repeat(25_000)
    }));
    const before = JSON.stringify(messages);
    const anchor = { systemPrompt: "Keep the transcript.", goal: "Continue.", constraints: [] };
    const assemble = async (tokens: number) => {
      // Assemble BEFORE reading .window, so the diagnostic getter cannot repair the test.
      const view = await manager.assemble({ turn: 1, anchor, messages });
      expect(chat.app.runtime.contextManager).toBe(manager);
      expect(manager.window.tokens).toBe(tokens);
      expect(view.engaged).toBe(true);
      expect(view.budgetTokens).toBe(Math.floor(tokens * 0.6));
      expect(estimateContextTokens(view.turnMessages)).toBeLessThan(tokens);
      expect(JSON.stringify(messages)).toBe(before);
      expect(calls).toBe(0);
      return view;
    };
    await assemble(DEFAULT_CONTEXT_WINDOW_TOKENS);
    selected = provider("gemini-3.5-flash");
    expect((await assemble(1_048_576)).droppedFromView?.messages ?? 0).toBe(0);
    selected = provider("deployment", { limits: { inputTokens: { value: 32_000, source: "catalog" } } });
    expect((await assemble(32_000)).droppedFromView!.messages).toBeGreaterThan(0);
    // Same id, different declared limit: identity comparisons alone cannot refresh this.
    selected = provider("deployment", { limits: { inputTokens: { value: 64_000, source: "catalog" } } });
    await assemble(64_000);
    selected = provider("alias", { route: { providerId: "fixture", endpointId: "fixture", modelId: "gemini-3.5-flash" } });
    const expanded = await assemble(1_048_576);
    expect(expanded.droppedFromView?.messages ?? 0).toBe(0);
    expect(expanded.turnMessages.some((m) => m.content === messages[0]!.content)).toBe(true);
    selected = provider("deployment", { limits: { inputTokens: { value: 32_000, source: "catalog" } } });
    await assemble(32_000);
    selected = provider("unknown-dx2");
    expect((await assemble(DEFAULT_CONTEXT_WINDOW_TOKENS)).droppedFromView?.messages ?? 0).toBe(0);
    expect(manager.freshStartsUsed).toBe(0);
  });
  it.each([32_000, 64_000])("reaches the actual alpha consumer with the deployment input ceiling %s", (tokens) => {
    const selected = provider("gemini-3.5-flash", { limits: {
      inputTokens: { value: tokens, source: "catalog" }, contextTokens: { value: 1_048_576, source: "catalog" }
    } });
    expect(runtime(selected).app.runtime.contextManager!.window).toMatchObject({ tokens, source: "route" });
    expect(calls).toBe(0);
  });
  it("resolves a deployment alias using its declared route model, not the wrapper id", () => {
    const selected = provider("deployment-alias", { route: {
      providerId: "fixture", endpointId: "fixture", modelId: "gemini-3.5-flash"
    } });
    expect(modelContextWindow(selected).tokens).toBe(1_048_576);
    expect(runtime(selected).app.runtime.contextManager!.window).toEqual(modelContextWindow(selected));
    expect(calls).toBe(0);
  });
  it("keeps wrapper declarations live across selection changes, with an unknown-model fallback", () => {
    let selected = provider("deployment-alias", { limits: { inputTokens: { value: 32_000, source: "catalog" } } });
    const wrapped = createDynamicChatModelProvider(() => selected);
    expect(modelContextWindow(wrapped)).toEqual(modelContextWindow(selected));
    selected = provider("another-alias", { route: { providerId: "fixture", endpointId: "fixture", modelId: "gemini-3.5-flash" } });
    expect(wrapped.limits).toBeUndefined(); expect(wrapped.route).toBe(selected.route);
    expect(modelContextWindow(wrapped)).toEqual(modelContextWindow(selected));
    selected = provider("unknown-dx2");
    expect(wrapped.route).toBeUndefined();
    expect(runtime(selected).app.runtime.contextManager!.window).toMatchObject({ tokens: DEFAULT_CONTEXT_WINDOW_TOKENS, source: "default" });
    expect(calls).toBe(0);
  });
});
