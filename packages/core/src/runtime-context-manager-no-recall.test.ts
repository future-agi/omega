import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  RuntimeContextManager,
  ToolRegistry,
  defineTool,
  type AgentSpec,
  type ModelProvider,
  type ModelResponse,
  type RuntimeContextManagerOptions
} from "./index.js";

class ReadThenAnswer implements ModelProvider {
  readonly id = "reader-model";
  readonly supports = ["text"] as const;
  private calls = 0;
  async generate(): Promise<ModelResponse> {
    this.calls += 1;
    return this.calls === 1
      ? { content: "", toolCalls: [{ id: "call_1", name: "read_page", arguments: { page: 1 } }] }
      : { content: "Page 1 is the summary." };
  }
}

const readPage = defineTool({
  name: "read_page",
  description: "Read one page.",
  inputSchema: { type: "object", properties: { page: { type: "number" } }, required: ["page"] },
  annotations: { readOnly: true },
  execute: ({ page }: { page: number }) => ({ page, text: `Page ${page}` })
});

const agent: AgentSpec = { id: "reader", name: "Reader", instructions: "Read, then answer.", model: "reader-model", tools: ["read_page"] };

async function run(options: Partial<RuntimeContextManagerOptions>) {
  const trace = new InMemoryTraceSink();
  const contextManager = new RuntimeContextManager({
    windowMax: 10_000,
    thresholds: {
      compactAtTokenFraction: 0.7,
      stuckRepeatCount: 3,
      stallTurns: 6,
      maxFreshStarts: 2,
      consolidateAtEpisodicPressure: 1_000_000,
      lowConfidence: 0.3
    },
    ...options
  });
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(new ReadThenAnswer()),
    tools: new ToolRegistry().register(readPage),
    trace,
    contextManager
  });
  const output = await runtime.run(agent, { input: "Read page 1." });
  return { output, kinds: trace.events.map((event) => event.kind), trace };
}

describe("lowConfidence with no recall port", () => {
  it("does not escalate after the first tool turn: there is no coverage to report", async () => {
    const { output, kinds, trace } = await run({});

    expect(kinds).not.toContain("context.escalated");
    expect(trace.events.find((event) => event.kind === "context.reviewed")?.data.action).toBe("continue");
    expect(output.content).toBe("Page 1 is the summary.");
  });

  it("still escalates when a recall port is set and recalls nothing", async () => {
    const { kinds } = await run({ recall: () => [] });

    expect(kinds).toContain("context.escalated");
  });

  it("reports hasRecall", () => {
    const base = { windowMax: 1_000, thresholds: { compactAtTokenFraction: 0.7, stuckRepeatCount: 3, stallTurns: 6, maxFreshStarts: 2 } };
    expect(new RuntimeContextManager(base as RuntimeContextManagerOptions).hasRecall).toBe(false);
    expect(new RuntimeContextManager({ ...base, recall: () => [] } as RuntimeContextManagerOptions).hasRecall).toBe(true);
  });
});
