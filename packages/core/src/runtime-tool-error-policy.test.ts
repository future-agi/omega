import { describe, expect, it, vi } from "vitest";
import { createOmega, runAgent, type OmegaAppRunOptions } from "./framework.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime, type OmegaRuntimeRunOptions } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse, ToolCall, ToolDefinition } from "./types.js";

type Policy = "return" | "raise" | ((error: unknown, call: ToolCall) => "return" | "raise");
const runOptions = (toolErrors: Policy): OmegaRuntimeRunOptions & { toolErrors: Policy } => ({ toolErrors });
const appOptions = (toolErrors: Policy): OmegaAppRunOptions & { toolErrors: Policy } => ({ toolErrors });

function fixture(errors: readonly unknown[]) {
  const requests: ModelRequest[] = [];
  const model: ModelProvider = {
    id: "error-policy-model", supports: ["text"],
    async generate(request): Promise<ModelResponse> {
      requests.push({ ...request, messages: [...request.messages] });
      const index = requests.length - 1;
      return index < errors.length
        ? { content: "", toolCalls: [{ id: `c${index + 1}`, name: "lookup", arguments: { index } }] }
        : { content: "handled the failure" };
    }
  };
  const lookup: ToolDefinition = {
    name: "lookup", description: "Look up an item.",
    inputSchema: { type: "object", properties: { index: { type: "number" } } },
    execute: async (input) => { throw errors[Number(input.index)]; }
  };
  const agent: AgentSpec = {
    id: "error-policy-agent", name: "Error policy agent", model: model.id,
    instructions: "Look up an item, then answer.", tools: [lookup.name], sandbox: { mode: "none" }
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(model), tools: new ToolRegistry().register(lookup)
  });
  return { model, lookup, agent, runtime, requests };
}

describe("runtime tool error policy", () => {
  it("default and explicit return send failed tool results back to the model", async () => {
    for (const options of [{}, runOptions("return")]) {
      const { runtime, agent, requests } = fixture([new Error("lookup failed")]);
      const output = await runtime.run(agent, { input: "go" }, options);
      expect(output.content).toBe("handled the failure");
      expect(output.toolResults).toHaveLength(1);
      expect(output.toolResults[0]).toMatchObject({ id: "c1", name: "lookup", ok: false, error: "lookup failed" });
      expect(requests).toHaveLength(2);
      const feedback = requests[1]?.messages.find((message) => message.role === "tool");
      expect(feedback).toMatchObject({ role: "tool", toolCallId: "c1" });
      expect(JSON.stringify(feedback?.content)).toContain("lookup failed");
    }
  });

  it("runtime raise rejects with the original error and never calls the model again", async () => {
    const original = new Error("lookup failed");
    const { runtime, agent, requests } = fixture([original]);
    const onToolResult = vi.fn(() => undefined);
    await expect(runtime.run(agent, { input: "go" }, { ...runOptions("raise"), onToolResult })).rejects.toBe(original);
    expect(requests).toHaveLength(1);
    expect(onToolResult).not.toHaveBeenCalled();
  });

  it("runtime callable returns a recoverable error then raises the original fatal error", async () => {
    const recoverable = new Error("try another item");
    const fatal = new RangeError("lookup unavailable");
    const { runtime, agent, requests } = fixture([recoverable, fatal]);
    const select = vi.fn((error: unknown, _call: ToolCall): "return" | "raise" => error instanceof RangeError ? "raise" : "return");
    await expect(runtime.run(agent, { input: "go" }, runOptions(select))).rejects.toBe(fatal);
    expect(requests).toHaveLength(2);
    expect(JSON.stringify(requests[1]?.messages)).toContain("try another item");
    expect(select).toHaveBeenNthCalledWith(1, recoverable, { id: "c1", name: "lookup", arguments: { index: 0 } });
    expect(select).toHaveBeenNthCalledWith(2, fatal, { id: "c2", name: "lookup", arguments: { index: 1 } });
  });

  it("framework app and session forward raise without changing error identity", async () => {
    for (const session of [false, true]) {
      const original = new Error("lookup failed");
      const { model, agent, lookup, requests } = fixture([original]);
      const app = createOmega({ providers: [model], agents: [agent], tools: [lookup], defaultAgent: agent.id });
      const pending = session
        ? app.session({}).run("go", appOptions("raise"))
        : app.run("go", appOptions("raise"));
      await expect(pending).rejects.toBe(original);
      expect(requests).toHaveLength(1);
    }
  });

  it("runAgent forwards callable policy from framework run options", async () => {
    const original = new Error("lookup failed");
    const { model, agent, lookup, requests } = fixture([original]);
    const select = vi.fn((_error: unknown, _call: ToolCall): "raise" => "raise");
    await expect(runAgent({ ...agent, tools: [lookup] }, "go", {
      providers: [model], run: appOptions(select)
    })).rejects.toBe(original);
    expect(select).toHaveBeenCalledWith(original, { id: "c1", name: "lookup", arguments: { index: 0 } });
    expect(requests).toHaveLength(1);
  });
});
