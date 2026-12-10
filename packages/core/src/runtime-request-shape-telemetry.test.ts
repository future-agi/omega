import { describe, expect, it } from "vitest";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse, TraceEvent } from "./types.js";

class GrowingRequestProvider implements ModelProvider {
  readonly id = "request-shape-model";
  readonly supports = ["text"] as const;
  readonly requestShapes: Array<{ readonly messageCount: number; readonly toolCount: number }> = [];

  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requestShapes.push({ messageCount: request.messages.length, toolCount: request.tools.length });
    if (this.requestShapes.length === 1) {
      return {
        content: "Checking.",
        toolCalls: [{ id: "call_lookup", name: "lookup", arguments: { query: "private lookup" } }]
      };
    }
    return { content: "Done." };
  }
}

const agent: AgentSpec = {
  id: "request-shape-agent",
  name: "Request Shape Agent",
  instructions: "Use the lookup tool once, then finish.",
  model: "request-shape-model",
  tools: ["lookup"],
  sandbox: { mode: "none" }
};

function requestedEvents(trace: InMemoryTraceSink): TraceEvent[] {
  return trace.events.filter((event) => event.kind === "model.requested");
}

describe("runtime model request-shape telemetry", () => {
  it("reports bounded numeric request growth without recording request content", async () => {
    const sensitiveInput = "secret-request-value https://private.example.test/input /private/request/path";
    const sensitiveToolResult = "secret-tool-value https://private.example.test/result /private/result/path";
    const provider = new GrowingRequestProvider();
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(
        defineTool({
          name: "lookup",
          description: "Look up a value.",
          inputSchema: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"]
          },
          async execute() {
            return { result: sensitiveToolResult };
          }
        })
      ),
      trace,
      maxTurns: 4
    });

    await runtime.run(agent, { input: sensitiveInput, sessionId: "request-shape-session" });

    const events = requestedEvents(trace);
    expect(events).toHaveLength(2);
    expect(provider.requestShapes).toHaveLength(2);

    for (const [index, event] of events.entries()) {
      const requestShape = provider.requestShapes[index]!;
      expect(event.data).toMatchObject({
        messageCount: requestShape.messageCount,
        toolCount: requestShape.toolCount,
        approximateRequestCharacters: expect.any(Number),
        requestShapeCapped: false
      });
      expect(Number.isSafeInteger(event.data.approximateRequestCharacters)).toBe(true);
      expect(Number(event.data.approximateRequestCharacters)).toBeGreaterThan(0);
    }

    expect(Number(events[1]!.data.messageCount)).toBeGreaterThan(Number(events[0]!.data.messageCount));
    expect(Number(events[1]!.data.approximateRequestCharacters)).toBeGreaterThan(
      Number(events[0]!.data.approximateRequestCharacters)
    );
    expect(events[1]!.data.toolCount).toBe(events[0]!.data.toolCount);

    const telemetryJson = JSON.stringify(events.map((event) => event.data));
    expect(telemetryJson).not.toContain(sensitiveInput);
    expect(telemetryJson).not.toContain(sensitiveToolResult);
    expect(telemetryJson).not.toContain("private.example.test");
    expect(telemetryJson).not.toContain("/private/");
  });
});
