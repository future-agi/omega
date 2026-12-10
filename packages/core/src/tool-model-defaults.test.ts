import { describe, expect, it, vi } from "vitest";
import { emulateTools } from "./tool-emulator.js";
import { toolSelectionMiddleware } from "./tool-selection-middleware.js";
import type { RuntimeMiddlewareContext } from "./runtime-middleware.js";
import type { AgentSpec, ModelProvider, ModelRequest, ToolDefinition, ToolExecutionContext } from "./types.js";

const agent: AgentSpec = {
  id: "selection", name: "Selection", model: "fixture", instructions: "Help.",
  tools: ["alpha", "beta", "gamma", "delta"], sandbox: { mode: "none" }
};
const NAMES = ["alpha", "beta", "gamma", "delta"];
function request(): ModelRequest {
  return {
    agent, modalities: ["text"], messages: [{ role: "user", content: "Find an answer." }],
    tools: NAMES.map((name) => ({ name, description: `Use ${name}.`, inputSchema: { type: "object", properties: {} } }))
  };
}
function provider(answer: string | Error) {
  const generate = vi.fn(async (_request: ModelRequest) => {
    if (answer instanceof Error) throw answer;
    return { content: answer };
  });
  const model: ModelProvider = { id: "small", supports: ["text"], generate };
  return { model, generate };
}
function context(): RuntimeMiddlewareContext {
  return { runId: "r", traceId: "r", sessionId: "r", agent, turn: 0, state: new Map() };
}
const names = (input: ModelRequest) => input.tools.map((tool) => tool.name);
const pick = (...tools: string[]) => JSON.stringify({ tools });

describe("toolSelectionMiddleware with a model", () => {
  it("lets the model pick a subset and offers the provider only those tools", async () => {
    const { model, generate } = provider(pick("delta", "beta"));
    const middleware = toolSelectionMiddleware({ model, maxTools: 2 });
    const out = await middleware.beforeModel!(request(), context()) as ModelRequest;
    expect(names(out)).toEqual(["beta", "delta"]);
    expect(generate).toHaveBeenCalledTimes(1);
    const sent = JSON.stringify(generate.mock.calls[0]![0].messages);
    for (const name of NAMES) expect(sent).toContain(`Use ${name}.`);
    expect(generate.mock.calls[0]![0].tools).toEqual([]);
  });

  it("keeps alwaysInclude tools without consuming maxTools", async () => {
    const { model } = provider(pick("beta", "gamma"));
    const middleware = toolSelectionMiddleware({ model, maxTools: 1, alwaysInclude: ["alpha"] });
    const out = await middleware.beforeModel!(request(), context()) as ModelRequest;
    expect(names(out)).toEqual(["alpha", "beta"]);
  });

  it("drops names the request did not offer", async () => {
    const { model } = provider(pick("ghost", "gamma", "__proto__"));
    const middleware = toolSelectionMiddleware({ model, maxTools: 3 });
    const out = await middleware.beforeModel!(request(), context()) as ModelRequest;
    expect(names(out)).toEqual(["gamma"]);
  });

  it("offers every tool and reports an event when the model fails", async () => {
    const { model } = provider(new Error("boom"));
    const events: unknown[] = [];
    const middleware = toolSelectionMiddleware({ model, maxTools: 1, onEvent: (event: unknown) => events.push(event) });
    const out = await middleware.beforeModel!(request(), context()) as ModelRequest;
    expect(names(out)).toEqual(NAMES);
    expect(events).toEqual([expect.objectContaining({ type: "tool_selection_failed_open" })]);
  });

  it("offers every tool when the model answer is not a list of names", async () => {
    const { model } = provider("not json");
    const out = await toolSelectionMiddleware({ model, maxTools: 1 }).beforeModel!(request(), context()) as ModelRequest;
    expect(names(out)).toEqual(NAMES);
  });

  it("rejects an aborted run instead of failing open", async () => {
    const { model } = provider(new Error("boom"));
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    await expect(toolSelectionMiddleware({ model, maxTools: 1 }).beforeModel!({ ...request(), signal: controller.signal }, context())).rejects.toThrow();
  });

  it("requires a select callback or a model", () => {
    expect(() => toolSelectionMiddleware({ maxTools: 1 } as never)).toThrow(TypeError);
  });
});

describe("emulateTools with a model", () => {
  const ctx = {} as ToolExecutionContext;
  function tool() {
    const execute = vi.fn(() => ({ real: true }));
    const definition: ToolDefinition = {
      name: "lookup", description: "Look up a record.",
      inputSchema: { type: "object", properties: { key: { type: "string" } } }, execute
    };
    return { definition, execute };
  }

  it("returns the model's text as the result and never runs the real tool", async () => {
    const { model, generate } = provider("  record 7 found  ");
    const { definition, execute } = tool();
    const [wrapped] = emulateTools([definition], { model });
    expect(await wrapped!.execute({ key: "7" }, ctx)).toBe("record 7 found");
    expect(execute).not.toHaveBeenCalled();
    expect(wrapped!.annotations?.metadata?.emulated).toBe(true);
    const sent = JSON.stringify(generate.mock.calls[0]![0].messages);
    expect(sent).toContain("lookup");
    expect(sent).toContain("Look up a record.");
    expect(sent).toContain("Arguments: {\\\"key\\\":\\\"7\\\"}");
  });

  it("prefers an explicit emulate callback over the model", async () => {
    const { model, generate } = provider("model text");
    const [wrapped] = emulateTools([tool().definition], { model, emulate: () => "callback" });
    expect(await wrapped!.execute({ key: "7" }, ctx)).toBe("callback");
    expect(generate).not.toHaveBeenCalled();
  });

  it("lets a model error escape without a real-tool fallback", async () => {
    const { model } = provider(new Error("down"));
    const { definition, execute } = tool();
    const [wrapped] = emulateTools([definition], { model });
    await expect(wrapped!.execute({ key: "7" }, ctx)).rejects.toThrow("down");
    expect(execute).not.toHaveBeenCalled();
  });

  it("requires emulate or a model", () => {
    expect(() => emulateTools([tool().definition], {} as never)).toThrow(TypeError);
  });
});
