import { describe, expect, it } from "vitest";
import {
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createToolRateLimiter,
  defineTool,
  type AgentSpec,
  type ToolCall,
  type TraceEvent,
} from "./index.js";
import { scriptedModel } from "./testing/scripted-model.js";

// Three changes meet in one turn here: parallel read-only calls with a host `approvalRequired`
// (the scheduler's reason is kept for the approval check), per-API-key slots from `toolRateLimits`
// (taken only around the tool body, after approval), and the batch fields (`batchId`, `lane`) on a
// parallel batch's events and results. Each keeps its meaning when the others are on.

const KEY = "SEARCH_API_KEY";
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("parallel reads under toolRateLimits with approvalRequired and batch fields", () => {
  it("caps a batch at the key's slots, asks once for the call the scheduler placed with a reason, and names each batch", async () => {
    const limiter = createToolRateLimiter({ perApiKey: { [KEY]: 2 } });
    let running = 0;
    let peakRunning = 0;
    const policyReads = new Map<string, number>();
    const asked: string[] = [];
    const duringApproval: Array<{ running: number; slotsHeld: number }> = [];
    const lookup = defineTool({
      name: "lookup",
      description: "Look one key up through the search API.",
      inputSchema: { type: "object", properties: { k: { type: "string" } } },
      annotations: { readOnly: true, approval: { mode: "never" }, metadata: { rateLimitKey: KEY } },
      execute: async (input: { k?: string }) => {
        running += 1;
        peakRunning = Math.max(peakRunning, running);
        await pause(5);
        running -= 1;
        return { k: String(input.k) };
      },
    });
    const calls: ToolCall[] = Array.from({ length: 9 }, (_, index) => ({
      id: `c${index}`,
      name: "lookup",
      arguments: { k: `k${index}` },
    }));
    const provider = scriptedModel({
      id: "batch-limits-approval",
      turns: [{ content: "", toolCalls: calls }, "Done."],
    });
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      autoTracing: false,
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(lookup),
      trace,
      toolConcurrency: 4,
      toolRateLimits: limiter,
      approvalRequired: (_tool, call) => {
        policyReads.set(call.id, (policyReads.get(call.id) ?? 0) + 1);
        return call.id === "c4" ? "This lookup needs a reviewer." : undefined;
      },
      approveTool: async (request) => {
        asked.push(request.callId);
        duringApproval.push({
          running,
          slotsHeld: limiter.stats()[`apiKey:${KEY}`]?.inFlight ?? 0,
        });
        await pause(5);
        return { approved: true };
      },
    });
    const agent: AgentSpec = {
      id: "reader",
      name: "Reader",
      instructions: "Run the supplied tool plan.",
      model: provider.id,
      tools: ["lookup"],
      sandbox: { mode: "none" },
    };

    const output = await runtime.run(agent, { input: "go" });

    // Every call ran, and results keep the model's order.
    expect(output.toolResults.map((result) => [result.id, result.ok])).toEqual(
      calls.map((call) => [call.id, true]),
    );

    // toolConcurrency 4, but the key has 2 slots: never more than 2 bodies at once.
    expect(peakRunning).toBe(2);
    expect(limiter.stats()[`apiKey:${KEY}`]).toMatchObject({
      limit: 2,
      peakInFlight: 2,
      inFlight: 0,
    });

    // c4's placing reading gave a reason: it was asked about once, with no second reading, and no
    // tool body ran or held a slot while the approval was pending.
    expect(asked).toEqual(["c4"]);
    expect(policyReads.get("c4")).toBe(1);
    expect(duringApproval).toEqual([{ running: 0, slotsHeld: 0 }]);
    // A "no reason" reading is read again just before the call runs.
    for (const id of ["c0", "c1", "c2", "c3", "c5", "c6", "c7", "c8"])
      expect(policyReads.get(id)).toBe(2);

    // The two parallel batches are named by their first plan index; c4 ran alone and has no fields.
    const slot = (data: Record<string, unknown> | undefined) => ({
      batchId: data?.batchId,
      lane: data?.lane,
    });
    const expected = (id: string) => {
      const index = Number(id.slice(1));
      if (index < 4) return { batchId: "turn-0.call-0", lane: index };
      if (index === 4) return { batchId: undefined, lane: undefined };
      return { batchId: "turn-0.call-5", lane: index - 5 };
    };
    const toolEvents = trace.events.filter(
      (event: TraceEvent) => event.kind === "tool.started" || event.kind === "tool.finished",
    );
    expect(toolEvents).toHaveLength(18);
    for (const event of toolEvents)
      expect(slot(event.data)).toEqual(expected(String(event.data.callId)));
    for (const result of output.toolResults) {
      expect(slot(result.metadata as Record<string, unknown> | undefined)).toEqual(
        expected(result.id),
      );
    }
  });
});
