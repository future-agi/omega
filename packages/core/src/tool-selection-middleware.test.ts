import { describe, expect, it, vi } from "vitest";
import type { RuntimeMiddleware, RuntimeMiddlewareContext } from "./runtime-middleware.js";
import type { AgentSpec, Message, ModelRequest } from "./types.js";

type SelectorInput = {
  tools: readonly { readonly name: string; readonly description: string }[];
  messages: Message[];
  signal?: AbortSignal;
};
type Factory = (options: {
  select: (input: SelectorInput) => Promise<readonly string[]>;
  maxTools: number;
  alwaysInclude?: readonly string[];
  onError?: "throw" | "keep-all";
}) => RuntimeMiddleware;

// A variable import defers resolution until each test runs. Missing BASE code must fail
// the assertion here, not test collection or an uncaught module-resolution exception.
async function factory(): Promise<Factory> {
  const path = "./tool-selection-middleware.js";
  const module = await import(path).catch(() => ({})) as { toolSelectionMiddleware?: Factory };
  expect(module.toolSelectionMiddleware, "toolSelectionMiddleware export").toBeTypeOf("function");
  return module.toolSelectionMiddleware!;
}
const agent: AgentSpec = {
  id: "selection", name: "Selection", model: "fixture", instructions: "Help.",
  tools: ["alpha", "beta", "gamma", "delta"], sandbox: { mode: "none" }
};
function request(names = ["alpha", "beta", "gamma", "delta"]): ModelRequest {
  return {
    agent, modalities: ["text"], messages: [{ role: "user", content: "Find an answer." }],
    tools: names.map((name) => ({
      name, description: `Use ${name}.`,
      inputSchema: { type: "object", properties: { query: { type: "string" } } },
      metadata: { annotations: { readOnly: true } }
    }))
  };
}
async function apply(middleware: RuntimeMiddleware, input: ModelRequest, runId = "run"): Promise<ModelRequest> {
  const context: RuntimeMiddlewareContext = {
    runId, traceId: runId, sessionId: runId, agent: input.agent, turn: 0, state: new Map()
  };
  expect(middleware.beforeModel).toBeTypeOf("function");
  const result = await middleware.beforeModel!(input, context);
  expect(result).toBeDefined();
  return result!;
}
const names = (input: ModelRequest) => input.tools.map((tool) => tool.name);

describe("toolSelectionMiddleware", () => {
  it("filters offered schemas to selected names", async () => {
    const create = await factory();
    const input = request();
    const select = vi.fn(async (_input: SelectorInput) => ["delta", "beta", "gamma"]);
    const output = await apply(create({ select, maxTools: 2 }), input);
    expect(names(output)).toEqual(["beta", "delta"]);
    expect(output.tools).toEqual([input.tools[1], input.tools[3]]);
    expect(select).toHaveBeenCalledTimes(1);
    expect(select.mock.calls[0]![0].tools).toEqual(input.tools.map(({ name, description }) => ({ name, description })));
    expect(select.mock.calls[0]![0].messages).toEqual(input.messages);
    expect(output).not.toBe(input);
  });

  it("alwaysInclude does not consume maxTools", async () => {
    const create = await factory();
    const output = await apply(create({
      select: async () => ["alpha", "delta", "beta"], maxTools: 2, alwaysInclude: ["alpha", "alpha"]
    }), request());
    expect(names(output)).toEqual(["alpha", "beta", "delta"]);
  });

  it("never introduces a tool absent from the current request", async () => {
    const create = await factory();
    const input: ModelRequest = {
      ...request(["beta"]), toolChoice: { type: "tool", name: "delta" },
      messages: [{ role: "assistant", content: "", toolCalls: [{ id: "old", name: "gamma", arguments: {} }] }]
    };
    const select = vi.fn(async (_input: SelectorInput) => ["delta", "beta", "outside"]);
    const output = await apply(create({ select, maxTools: 1, alwaysInclude: ["alpha", "outside"] }), input);
    expect(names(output)).toEqual(["beta"]);
    expect(select.mock.calls[0]![0].tools).toEqual([{ name: "beta", description: "Use beta." }]);
    expect(input.agent.tools).toEqual(["alpha", "beta", "gamma", "delta"]);
  });

  it("preserves forced tool and historical replay schemas", async () => {
    const create = await factory();
    const input: ModelRequest = {
      ...request(), toolChoice: { type: "tool", name: "delta" },
      messages: [
        { role: "assistant", content: "", toolCalls: [{ id: "old", name: "gamma", arguments: {} }] },
        { role: "tool", content: "done", toolCallId: "old", name: "gamma" },
        { role: "user", content: "Continue." }
      ]
    };
    const output = await apply(create({ select: async () => ["gamma", "delta", "beta"], maxTools: 1 }), input);
    expect(names(output)).toEqual(["beta", "gamma", "delta"]);
    expect(output.toolChoice).toEqual(input.toolChoice);
    expect(output.messages).toEqual(input.messages);
  });

  it("does not mutate transcript or source schemas", async () => {
    const create = await factory();
    const input = request();
    const before = structuredClone(input);
    const middleware = create({
      maxTools: 1,
      select: async ({ tools, messages }) => {
        messages.push({ role: "assistant", content: "Selector-private mutation." });
        Object.assign(tools[0]!, { name: "changed", description: "changed" });
        return ["alpha"];
      }
    });
    const output = await apply(middleware, input);
    expect(input).toEqual(before);
    expect(output.messages).toEqual(before.messages);
    expect(output.tools).toEqual([before.tools[0]]);
    // The transcript passes through by identity (secret-mask provenance is identity-based).
    expect(output.messages).toBe(input.messages);
    expect(output.tools[0]).not.toBe(input.tools[0]);
    expect(output.tools[0]!.inputSchema).not.toBe(input.tools[0]!.inputSchema);
    output.tools[0]!.inputSchema["changed"] = true;
    output.tools[0]!.metadata!["changed"] = true;
    // No post-call transcript mutation: the outgoing messages ARE the caller's (identity kept on purpose).
    expect(input).toEqual(before);
    expect(middleware.beforeTool).toBeUndefined();
    expect(middleware.afterTool).toBeUndefined();
  });

  it("ignores duplicate and unknown selected names", async () => {
    const create = await factory();
    const returned = [null, {}, 42, "", "missing", "gamma", "gamma", "beta", "alpha"];
    const output = await apply(create({
      select: async () => returned as unknown as string[], maxTools: 2
    }), request());
    expect(names(output)).toEqual(["beta", "gamma"]);
  });

  it("rejects a non-positive maxTools", async () => {
    const create = await factory();
    for (const maxTools of [0, -1, 0.5, NaN, Infinity]) {
      expect(() => create({ select: async () => [], maxTools })).toThrow(RangeError);
    }
    expect(() => create({ select: async () => [], maxTools: 1 })).not.toThrow();
  });

  it("passes the abort signal to the selector", async () => {
    const create = await factory();
    const controller = new AbortController();
    controller.abort();
    const select = vi.fn(async (_input: SelectorInput) => ["alpha"]);
    const input = { ...request(), signal: controller.signal };
    const output = await apply(create({ select, maxTools: 1 }), input);
    expect(select.mock.calls[0]![0].signal).toBe(controller.signal);
    expect(select.mock.calls[0]![0].signal!.aborted).toBe(true);
    expect(output.signal).toBe(controller.signal);
  });

  it("concurrent runs select independently", async () => {
    const create = await factory();
    let release!: (names: string[]) => void;
    const pending = new Promise<string[]>((resolve) => { release = resolve; });
    const middleware = create({
      maxTools: 1,
      select: async ({ tools }) => tools[0]?.name === "alpha" ? pending : ["delta"]
    });
    const first = apply(middleware, request(["alpha", "beta"]), "first");
    const second = await apply(middleware, request(["gamma", "delta"]), "second");
    expect(names(second)).toEqual(["delta"]);
    release(["beta"]);
    expect(names(await first)).toEqual(["beta"]);
  });

  it("throws selector errors by default and when explicitly requested", async () => {
    const create = await factory();
    const error = new Error("selector failed");
    const select = async (): Promise<string[]> => { throw error; };
    await expect(apply(create({ select, maxTools: 1 }), request())).rejects.toBe(error);
    await expect(apply(create({ select, maxTools: 1, onError: "throw" }), request())).rejects.toBe(error);
  });

  it("keeps all offered tools on selector errors only when opted in", async () => {
    const create = await factory();
    const input = request();
    const before = structuredClone(input);
    const output = await apply(create({
      maxTools: 1, onError: "keep-all",
      select: async ({ messages }) => { messages.length = 0; throw new Error("selector failed"); }
    }), input);
    expect(output).toEqual(before);
    expect(output).not.toBe(input);
    expect(output.tools[0]).not.toBe(input.tools[0]);
    expect(input).toEqual(before);
  });

  it("rejects invalid selector returns unless keep-all is explicit", async () => {
    const create = await factory();
    for (const invalid of [undefined, null, "alpha", { names: ["alpha"] }]) {
      const select = async () => invalid as unknown as string[];
      const input = request();
      await expect(apply(create({ select, maxTools: 1 }), input)).rejects.toThrow(TypeError);
      expect(await apply(create({ select, maxTools: 1, onError: "keep-all" }), input)).toEqual(input);
    }
  });

  it("handles empty selections and deduplicates offered schemas", async () => {
    const create = await factory();
    const input = request(["alpha", "alpha", "beta"]);
    const selected = await apply(create({ select: async () => ["alpha"], maxTools: 1 }), input);
    expect(names(selected)).toEqual(["alpha"]);
    const empty = await apply(create({ select: async () => [], maxTools: 1 }), input);
    expect(empty.tools).toEqual([]);
    const noTools = await apply(create({ select: async () => ["alpha"], maxTools: 1 }), request([]));
    expect(noTools.tools).toEqual([]);
  });
});
