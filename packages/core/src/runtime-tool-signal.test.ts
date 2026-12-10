import { describe, expect, it } from "vitest";
import { OmegaRuntime, ProviderRegistry, ToolRegistry, defineTool } from "./index.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

/** First call asks for the tool; every later call answers in text. */
function toolThenAnswerProvider(): ModelProvider {
  let calls = 0;
  return {
    id: "tool-signal-fixture",
    supports: ["text"],
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      calls += 1;
      return calls === 1
        ? { content: "", toolCalls: [{ id: "call-1", name: "observe_signal", arguments: {} }] }
        : { content: "done" };
    },
  };
}

function runtimeWithSignalProbe(seen: (AbortSignal | undefined)[]): OmegaRuntime {
  const provider = toolThenAnswerProvider();
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(defineTool({
      name: "observe_signal",
      description: "Records the execution context's signal",
      inputSchema: { type: "object", properties: {} },
      execute: async (_input, context) => {
        seen.push(context.signal);
        return { ok: true };
      },
    })),
  });
}

const agent = {
  id: "signal-agent",
  name: "Signal agent",
  model: "tool-signal-fixture",
  instructions: "Call the tool, then answer.",
  tools: ["observe_signal"],
  sandbox: { mode: "none" as const },
};

describe("runtime hands the run's cancellation signal to tool bodies", () => {
  it("a tool sees the run's own signal, so a nested model call or fan-out can stop with the run", async () => {
    const seen: (AbortSignal | undefined)[] = [];
    const controller = new AbortController();
    await runtimeWithSignalProbe(seen).run(agent, { input: "go", signal: controller.signal });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(controller.signal);
  });

  it("a run without a signal gives its tools none (behaviour unchanged)", async () => {
    const seen: (AbortSignal | undefined)[] = [];
    await runtimeWithSignalProbe(seen).run(agent, { input: "go" });
    expect(seen).toEqual([undefined]);
  });
});
