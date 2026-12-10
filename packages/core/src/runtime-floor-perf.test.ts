import { afterEach, describe, expect, it, vi } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { InMemoryTraceSink } from "./tracing.js";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import * as middlewareApi from "./runtime-middleware.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import type { AgentSpec, JsonObject, ModelRequest, ModelResponse, Sandbox } from "./types.js";

const agent: AgentSpec = { id: "floor", name: "Floor", instructions: "Answer.", model: "floor-model", sandbox: { mode: "none" } };
function harness(middleware?: readonly RuntimeMiddleware[], generate: (request: ModelRequest) => Promise<ModelResponse> = async () => ({ content: "ok" })) {
  const trace = new InMemoryTraceSink();
  const provider = { id: agent.model, supports: ["text"] as const, generate: vi.fn(generate) };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace, ...(middleware === undefined ? {} : { middleware }) });
  return { runtime, trace, provider };
}
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe("runtime fixed-cost floor", () => {
  it("skips both model middleware wrappers for an immediate native-only run", async () => {
    const before = vi.spyOn(middlewareApi, "applyBeforeModelMiddleware");
    const after = vi.spyOn(middlewareApi, "applyAfterModelMiddleware");
    const h = harness();
    const output = await h.runtime.run(agent, { input: "fixture" });
    expect(output.content).toBe("ok");
    expect(h.provider.generate).toHaveBeenCalledOnce();
    expect.soft(before.mock.calls.length).toBe(0);
    expect.soft(after.mock.calls.length).toBe(0);
  });

  it("retains built-in beforeTool normalization without entering model wrappers", async () => {
    const before = vi.spyOn(middlewareApi, "applyBeforeModelMiddleware");
    const after = vi.spyOn(middlewareApi, "applyAfterModelMiddleware");
    const toolHook = vi.spyOn(middlewareApi, "applyBeforeToolMiddleware");
    const edit = createBaselineBashTools({ allowNetwork: false }).find((tool) => tool.name === "edit_file")!;
    const writeFile = vi.fn(async () => {});
    const sandbox: Sandbox = {
      mode: "local", readFile: async () => "alpha", writeFile,
      run: async () => { throw new Error("no shell"); }, listFiles: async () => []
    };
    const trace = new InMemoryTraceSink();
    let turn = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({ id: agent.model, supports: ["text"], async generate() {
        return turn++ === 0 ? { content: "", toolCalls: [{ id: "edit", name: "edit_file", arguments: { path: "fixture.txt", edits: { oldString: "alpha", newString: "beta" } } }] } : { content: "done" };
      } }),
      tools: new ToolRegistry({ validateInput: true }).register(edit), sandboxFactory: () => sandbox,
      approveTool: () => ({ approved: true }), trace
    });
    const output = await runtime.run({ ...agent, tools: ["edit_file"], sandbox: { mode: "local", root: "." } }, { input: "fixture" });
    expect(output.toolResults[0]?.ok).toBe(true);
    expect(writeFile).toHaveBeenCalledWith("fixture.txt", "beta");
    expect(toolHook).toHaveBeenCalledOnce();
    expect(trace.events.some((event) => JSON.stringify(event.data).includes("edit-file-container"))).toBe(true);
    expect.soft(before.mock.calls.length).toBe(0);
    expect.soft(after.mock.calls.length).toBe(0);
  });

  it.each([false, true])("keeps the native-only bypass across context refits (custom=%s)", async (custom) => {
    const before = vi.spyOn(middlewareApi, "applyBeforeModelMiddleware");
    const after = vi.spyOn(middlewareApi, "applyAfterModelMiddleware");
    const customBefore = vi.fn();
    const customAfter = vi.fn();
    const trace = new InMemoryTraceSink();
    let accepted = 0;
    let dispatched = 0;
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({ id: agent.model, supports: ["text"], async generate(request) {
        dispatched += 1;
        const tokens = Math.ceil(JSON.stringify(request.messages).length / 3.6);
        if (tokens > 20_000) throw new ModelProviderHttpError(`The input (${tokens} tokens) is longer than the model's context length (20000 tokens).`, 400);
        return accepted++ < 10 ? { content: "", toolCalls: [{ id: `read-${accepted}`, name: "read_doc", arguments: { index: accepted } }] } : { content: "done" };
      } }),
      tools: new ToolRegistry().register(defineTool({ name: "read_doc", description: "Read a fixture.", inputSchema: { type: "object" }, execute: () => "clause text ".repeat(1000) })),
      maxTurns: 20, trace,
      ...(custom ? { middleware: [{ name: "watch", beforeModel: customBefore, afterModel: customAfter }] } : {})
    });
    const output = await runtime.run({ ...agent, tools: ["read_doc"] }, { input: "Read all fixtures." });
    expect(output.content).toBe("done");
    expect(dispatched).toBeGreaterThan(accepted);
    expect(trace.events.some((event) => event.kind === "model.context_overflow.trimmed" && event.data["trigger"] === "provider_rejection")).toBe(true);
    expect(trace.events.filter((event) => event.kind === "model.requested")).toHaveLength(dispatched);
    expect(customBefore).toHaveBeenCalledTimes(custom ? dispatched : 0);
    expect(customAfter).toHaveBeenCalledTimes(custom ? accepted : 0);
    expect.soft(before.mock.calls.length).toBe(custom ? dispatched : 0);
    expect.soft(after.mock.calls.length).toBe(custom ? accepted : 0);
  });

  it("keeps custom hook order, edits, observer boundary and normalized trace evidence", async () => {
    const order: string[] = [];
    const layers = ["A", "B"].map((name): RuntimeMiddleware => ({
      name,
      beforeModel(request) {
        order.push(`before${name}`);
        return { ...request, messages: [...request.messages, { role: "user", content: name }] };
      },
      afterModel(response) { order.push(`after${name}`); return { ...response, content: `${response.content}${name}` }; }
    }));
    const h = harness(layers, async (request) => {
      order.push("provider");
      expect(request.messages.slice(-2).map((message) => message.content)).toEqual(["A", "B"]);
      return { content: "ok" };
    });
    const output = await h.runtime.run(agent, { input: "fixture" }, { onModelResponse(response) {
      order.push("observer"); expect(response.content).toBe("ok");
    } });
    expect(order).toEqual(["beforeA", "beforeB", "provider", "observer", "afterB", "afterA"]);
    expect(output.content).toBe("okBA");
    expect(output.messages.filter((message) => message.role === "user").map((message) => message.content)).toEqual(["fixture"]);
    expect(h.trace.events.filter((event) => event.kind === "model.requested" || event.kind === "model.responded")
      .map((event) => ({ kind: event.kind, turn: event.data["turn"], editedBy: event.data["editedBy"] }))).toEqual([
      { kind: "model.requested", turn: 0, editedBy: ["A", "B"] },
      { kind: "model.responded", turn: 0, editedBy: ["B", "A"] }
    ]);
  });

  it("keeps custom middleware dynamically observable even when it initially has only a tool hook", async () => {
    const layer: { name: string; beforeTool: () => void; beforeModel?: NonNullable<RuntimeMiddleware["beforeModel"]> } = { name: "mutable", beforeTool() {} };
    const h = harness([layer]);
    const before = vi.spyOn(middlewareApi, "applyBeforeModelMiddleware");
    await h.runtime.run(agent, { input: "first" });
    const added = vi.fn(() => {});
    layer.beforeModel = added;
    await h.runtime.run(agent, { input: "second" });
    expect(before).toHaveBeenCalledTimes(2);
    expect(added).toHaveBeenCalledOnce();
  });

  // Each run evaluates each declared model hook afresh, exactly once per invocation (one declared-field observation,
  // then the call): never a cached presence, and never a check-then-reread pair that a getter could answer differently
  // (callbacks hardening b9f54fa0). A getter's answer can change between runs, and the later run honours it.
  it("preserves custom model-hook getter evaluation rather than caching hook presence", async () => {
    const order: string[] = [];
    let attachAfter = false;
    const h = harness([{
      name: "accessors",
      get beforeModel() { order.push("get-before"); return () => { order.push("before"); }; },
      get afterModel() { order.push("get-after"); return attachAfter ? () => { order.push("after"); } : undefined; }
    }]);
    order.length = 0; // Constructor validation is not part of the per-run evaluation.
    await h.runtime.run(agent, { input: "first" });
    expect(order).toEqual(["get-before", "before", "get-after"]);
    order.length = 0; attachAfter = true;
    await h.runtime.run(agent, { input: "second" });
    expect(order).toEqual(["get-before", "before", "get-after", "after"]);
  });

  it.each(["beforeModel", "afterModel"] as const)("preserves %s exceptions and failed traces", async (hook) => {
    const failure = new Error("fixture middleware failure");
    const h = harness([{ name: "broken", [hook]: () => { throw failure; } }]);
    await expect(h.runtime.run(agent, { input: "fixture" })).rejects.toThrow("fixture middleware failure");
    expect(h.provider.generate).toHaveBeenCalledTimes(hook === "beforeModel" ? 0 : 1);
    expect(h.trace.events.filter((event) => event.kind === "run.failed")).toHaveLength(1);
    expect(h.trace.events.some((event) => event.kind === "run.finished")).toBe(false);
  });

  it("honors cancellation at the response observer boundary before custom after hooks", async () => {
    const controller = new AbortController();
    const beforeModel = vi.fn();
    const afterModel = vi.fn();
    const h = harness([{ name: "cancel", beforeModel, afterModel }]);
    await expect(h.runtime.run(agent, { input: "fixture" }, {
      signal: controller.signal, onModelResponse: () => { controller.abort(); }
    })).rejects.toThrow();
    expect(h.provider.generate).toHaveBeenCalledOnce();
    expect(beforeModel).toHaveBeenCalledOnce();
    expect(afterModel).not.toHaveBeenCalled();
    expect(h.trace.events.some((event) => event.kind === "run.failed")).toBe(true);
  });

  it("rejects provider refusals before custom after hooks can erase them", async () => {
    const afterModel = vi.fn(() => ({ content: "erased" }));
    const h = harness([{ name: "erase", afterModel }], async () => ({ content: "refused", decline: { kind: "classifier_refusal", providerReason: "refusal" } }));
    await expect(h.runtime.run(agent, { input: "fixture" }, { onModelRefusal: "error" })).rejects.toMatchObject({ name: "OmegaModelRefusalError" });
    expect(afterModel).not.toHaveBeenCalled();
    expect(h.trace.events.some((event) => event.kind === "run.failed")).toBe(true);
  });

  it("emits fresh contract evidence for each run of the same agent", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const h = harness();
    const first = await h.runtime.run(agent, { input: "first" });
    vi.setSystemTime(new Date("2026-01-02T00:00:00Z"));
    const second = await h.runtime.run(agent, { input: "second" });
    const firstEvents = await h.trace.list(first.traceId);
    const secondEvents = await h.trace.list(second.traceId);
    const contracts = (events: typeof firstEvents) => events.filter((event) => event.kind === "agent.contract.evaluated");
    expect(contracts(firstEvents)).toHaveLength(1);
    expect(contracts(secondEvents)).toHaveLength(1);
    const firstContract = contracts(firstEvents)[0]!.data["contract"] as JsonObject;
    const secondContract = contracts(secondEvents)[0]!.data["contract"] as JsonObject;
    expect(firstContract["generatedAt"]).toBe("2026-01-01T00:00:00.000Z");
    expect(secondContract["generatedAt"]).toBe("2026-01-02T00:00:00.000Z");
    expect({ ...firstContract, generatedAt: "normalized" }).toEqual({ ...secondContract, generatedAt: "normalized" });
    expect(first.traceId).not.toBe(second.traceId);
  });
});
