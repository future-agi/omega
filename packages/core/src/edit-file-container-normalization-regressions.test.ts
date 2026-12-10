import { describe, expect, it } from "vitest";
import { makeCompositeTool } from "./agent-toolkit-compose.js";
import { createBaselineBashTools } from "./baseline-bash-tools.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { AgentSpec, JsonObject, ModelProvider, ToolCall } from "./types.js";

// Scripted providers and in-memory tools only; no model, filesystem or shell calls.
function providerFor(calls: ToolCall[]): ModelProvider {
  let requests = 0;
  return {
    id: "edit-container-regressions",
    supports: ["text"],
    async generate() {
      requests += 1;
      if (requests === 1) return { content: "", toolCalls: calls };
      if (requests === 2) return { content: "Fixture complete." };
      throw new Error("Unexpected additional scripted request");
    }
  };
}

function agentFor(provider: ModelProvider, tools: string[]): AgentSpec {
  return {
    id: "edit-container-regressions-agent",
    name: "Edit container regression fixture",
    instructions: "Run the scripted tools.",
    model: provider.id,
    tools,
    sandbox: { mode: "none" }
  };
}

describe("edit_file container recovery regressions", () => {
  it("keeps independent read-only tools concurrent with approvalRequired and no host middleware", async () => {
    let inFlight = 0;
    let maxObserved = 0;
    const names = ["read_alpha", "read_beta", "read_gamma"];
    const tools = new ToolRegistry({ validateInput: true });
    for (const name of names) {
      tools.register(defineTool({
        name,
        description: "Independent read-only concurrency probe.",
        inputSchema: { type: "object", properties: {}, additionalProperties: false },
        annotations: { readOnly: true },
        async execute() {
          inFlight += 1;
          maxObserved = Math.max(maxObserved, inFlight);
          // As in runtime.test.ts's concurrency probe, yield a real timer tick to overlap.
          await new Promise((resolve) => setTimeout(resolve, 15));
          inFlight -= 1;
          return { name };
        }
      }));
    }
    const provider = providerFor(names.map((name, index) => ({ id: `read-${index}`, name, arguments: {} })));
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools,
      toolConcurrency: 3,
      approvalRequired: () => undefined,
      maxModelCalls: 2
    });

    const output = await runtime.run(agentFor(provider, names), { input: "Read all three." });

    expect(output.toolResults).toHaveLength(names.length);
    expect(output.toolResults.every((result) => result.ok)).toBe(true);
    expect(output.toolResults.map((result) => result.content)).toEqual(names.map((name) => ({ name })));
    expect(maxObserved).toBeGreaterThanOrEqual(2);
    expect(inFlight).toBe(0);
  });

  it("preserves string edits for a distinct nested edit_file while the built-in is registered", async () => {
    const edits = JSON.stringify([{ oldString: "alpha", newString: "ALPHA" }]);
    const received: JsonObject[] = [];
    const custom = defineTool({
      name: "edit_file",
      description: "Custom nested tool whose edits are an opaque string.",
      inputSchema: {
        type: "object",
        properties: { edits: { type: "string" } },
        required: ["edits"],
        additionalProperties: false
      },
      async execute(input: JsonObject) {
        const { callId: _callId, ...args } = input;
        received.push(args);
        return args;
      }
    });
    const composite = makeCompositeTool(
      new ToolRegistry({ validateInput: true }).register(custom),
      "echo_nested_edits",
      "Run the custom edit_file through the nested tool-call runner.",
      [{ tool: custom.name, argsFrom: "input" }]
    );
    const builtIn = createBaselineBashTools({ allowNetwork: false })
      .find((tool) => tool.name === "edit_file")!;
    const tools = new ToolRegistry({ validateInput: true }).register(builtIn).register(composite);
    expect(tools.get(custom.name)).toBe(builtIn);
    expect(tools.get(custom.name)).not.toBe(custom);
    const provider = providerFor([{ id: "composite-call", name: composite.name, arguments: { edits } }]);
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools,
      maxModelCalls: 2
    });

    const output = await runtime.run(agentFor(provider, [composite.name]), { input: "Echo the nested edits." });

    expect(output.toolResults).toHaveLength(1);
    expect(output.toolResults[0]).toMatchObject({
      ok: true,
      content: {
        ok: true,
        result: { edits },
        trace: [{ tool: "edit_file", result: { edits } }]
      }
    });
    expect(received).toEqual([{ edits }]);
  });
});
