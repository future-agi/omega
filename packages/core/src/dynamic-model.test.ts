import { describe, expect, it } from "vitest";
import * as core from "./index.js";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./types.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";

// A cast keeps this file compiling before the helper exists.
const api = core as unknown as {
  dynamicModel?: (pick: (request: ModelRequest, context: { turn: number }) => string | undefined | Promise<string | undefined>) => RuntimeMiddleware;
};

const agent: AgentSpec = { id: "dyn", name: "Dyn", instructions: "Help.", model: "bound-model", tools: [], sandbox: { mode: "none" } };

function scripted(id: string, content: string, usage?: ModelResponse["usage"]) {
  const seen: ModelRequest[] = [];
  const provider: ModelProvider = {
    id, supports: ["text"], billing: "free", honorsMaxOutputTokens: true, hardBudget: { estimateInputTokens: () => 1 },
    async generate(request) { seen.push(request); return { content, ...(usage === undefined ? {} : { usage }) }; }
  };
  return { provider, seen };
}

function build(middleware: RuntimeMiddleware[], providers: readonly ModelProvider[], extra: Partial<ConstructorParameters<typeof OmegaRuntime>[0]> = {}) {
  const registry = new ProviderRegistry();
  for (const provider of providers) registry.register(provider);
  const trace = new InMemoryTraceSink();
  return { trace, runtime: new OmegaRuntime({ providers: registry, tools: new ToolRegistry(), trace, middleware, ...extra }) };
}

describe("dynamicModel", () => {
  it("is exported as a function", () => {
    expect(typeof api.dynamicModel).toBe("function");
  });

  it("sends the call to the configured model it returns and names it in the trace", async () => {
    const bound = scripted("bound-model", "from bound");
    const other = scripted("other-model", "from other");
    const { runtime, trace } = build([api.dynamicModel!(() => "other-model")], [bound.provider, other.provider]);
    const output = await runtime.run(agent, { input: "hi" });
    expect(output.content).toBe("from other");
    expect(other.seen).toHaveLength(1);
    expect(bound.seen).toHaveLength(0);
    const requested = trace.events.filter((event) => event.kind === "model.requested");
    expect(requested.at(-1)?.data).toMatchObject({ model: "other-model", providerId: "other-model" });
  });

  it("refuses an unknown model with the typed error and sends nothing", async () => {
    const bound = scripted("bound-model", "from bound");
    const { runtime } = build([api.dynamicModel!(() => "missing-model")], [bound.provider]);
    await expect(runtime.run(agent, { input: "hi" })).rejects.toMatchObject({ name: "OmegaModelSelectionError", code: "model_unknown", model: "missing-model" });
    expect(bound.seen).toHaveLength(0);
  });

  it("keeps the bound model when the function returns undefined", async () => {
    const bound = scripted("bound-model", "from bound");
    const other = scripted("other-model", "from other");
    const { runtime } = build([api.dynamicModel!(() => undefined)], [bound.provider, other.provider]);
    expect((await runtime.run(agent, { input: "hi" })).content).toBe("from bound");
    expect(other.seen).toHaveLength(0);
  });

  it("passes the request and the turn to the function", async () => {
    const bound = scripted("bound-model", "from bound");
    const calls: Array<{ messages: number; turn: number }> = [];
    const { runtime } = build([api.dynamicModel!((request, context) => { calls.push({ messages: request.messages.length, turn: context.turn }); return undefined; })], [bound.provider]);
    await runtime.run(agent, { input: "hi" });
    expect(calls).toEqual([{ messages: 2, turn: 0 }]);
  });

  it("is refused with dualProcess, with the wrapModelCall error", () => {
    const bound = scripted("bound-model", "from bound");
    const fast = scripted("fast-model", "fast");
    expect(() => build([api.dynamicModel!(() => undefined)], [bound.provider], {
      dualProcess: { fast: fast.provider, slow: bound.provider } as never
    })).toThrow(/wrapModelCall hook cannot be combined with dualProcess/);
  });

  it("applies the run spend guard to the chosen model", async () => {
    const bound = scripted("bound-model", "from bound");
    const other = scripted("other-model", "from other");
    const { runtime } = build([api.dynamicModel!(() => "other-model")], [bound.provider, other.provider], {
      spendBudget: { mode: "block", maxRunTokens: 1 }
    });
    await expect(runtime.run(agent, { input: "hi" })).rejects.toMatchObject({ name: "OmegaSpendBudgetExceededError" });
    expect(other.seen).toHaveLength(0);
    expect(bound.seen).toHaveLength(0);
  });

  it("counts the chosen model's usage against the run spend", async () => {
    const bound = scripted("bound-model", "from bound");
    const other = scripted("other-model", "from other", { inputTokens: 30, outputTokens: 10, totalTokens: 40 });
    const { runtime } = build([api.dynamicModel!(() => "other-model")], [bound.provider, other.provider], {
      spendBudget: { mode: "block", maxRunTokens: 100000 }
    });
    const output = await runtime.run(agent, { input: "hi" });
    expect(output.usage?.totalTokens).toBe(40);
  });

  it("rejects a non-function", () => {
    expect(() => api.dynamicModel!(3 as never)).toThrow(TypeError);
  });
});
