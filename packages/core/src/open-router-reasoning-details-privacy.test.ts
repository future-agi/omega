import { describe, expect, it } from "vitest";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { AgentSpec, ModelProvider, ModelRequest } from "./types.js";

const BLOB = "ENCRYPTED-REASONING-BLOB";
const details = [{ type: "reasoning.encrypted", id: "r1", data: BLOB }];

describe("OpenRouter reasoning_details in a runtime run", () => {
  it("replays the blocks in the next request and keeps them out of trace events", async () => {
    const seen: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "or-model", supports: ["text"],
      async generate(request) {
        seen.push(structuredClone(request));
        return seen.length === 1
          ? { content: "", toolCalls: [{ id: "c1", name: "lookup", arguments: {}, providerMetadata: { chatCompletions: { reasoningDetails: details } } }] }
          : { content: "Done." };
      }
    };
    const agent: AgentSpec = { id: "or-agent", name: "OR agent", instructions: "Help.", model: "or-model", tools: ["lookup"], sandbox: { mode: "none" } };
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), trace,
      tools: new ToolRegistry().register(defineTool({ name: "lookup", description: "Fixture", inputSchema: { type: "object", properties: {} }, async execute() { return "ok"; } }))
    });
    await runtime.run(agent, { input: "Go." });
    // The second request carries the blocks on the assistant tool-call message (the replay).
    expect(JSON.stringify(seen[1]!.messages)).toContain(BLOB);
    // No trace event carries them.
    expect(trace.events.length).toBeGreaterThan(0);
    expect(JSON.stringify(trace.events)).not.toContain(BLOB);
  });
});
