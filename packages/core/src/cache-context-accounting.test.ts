import { describe, expect, it } from "vitest";
import {
  OmegaRuntime, ProviderRegistry, RuntimeContextManager, ToolRegistry,
  defineTool, estimateContextTokens, estimatePromptOverheadTokens,
  type AgentSpec, type ModelProvider, type ModelRequest
} from "./index.js";
import type { ContextAssembleInput, ContextReviewInput } from "./runtime-context-manager.js";

// Deterministic local fixtures: no model-backed monitor or transport.
class CapturingManager extends RuntimeContextManager {
  readonly reviews: ContextReviewInput[] = [];
  readonly bases: number[] = [];

  override async assemble(input: ContextAssembleInput) {
    this.bases.push(input.messages.length);
    return { turnMessages: [...input.messages], estTokens: estimateContextTokens(input.messages), evictedCount: 0, recalled: [] };
  }

  override async reviewTurn(input: ContextReviewInput) {
    // Snapshot before the runtime appends another turn to this mutable transcript.
    this.reviews.push({ ...input, messages: structuredClone(input.messages) });
    return super.reviewTurn(input);
  }
}

const read = defineTool({
  name: "read_fixture", description: "Read a local fixture.",
  inputSchema: { type: "object", properties: {} },
  execute: async () => ({ ok: true, value: "fixture text" })
});

describe("the tools in the context budget", () => {
  it("count in full until the provider counts a request, and then as what it counted of them", async () => {
    const big = defineTool({ ...read, description: "d".repeat(40_000) });
    const SENT = 700;
    const assembled: number[] = [];
    class Manager extends CapturingManager {
      override async assemble(input: ContextAssembleInput) {
        assembled.push(input.promptOverheadTokens ?? 0);
        return super.assemble(input);
      }
    }
    let calls = 0;
    const provider: ModelProvider = {
      id: "fixture", supports: ["text"], keepsTurnHints: true,
      async generate(request) {
        calls += 1;
        const usage = { inputTokens: estimateContextTokens(request.messages) + SENT, outputTokens: 5 };
        return calls <= 2
          ? { content: "Reading.", toolCalls: [{ id: `read-${calls}`, name: big.name, arguments: {} }], usage }
          : { content: "Done.", usage };
      }
    };
    const manager = new Manager({ windowMax: 100_000, thresholds: {
      compactAtTokenFraction: 0.99, consolidateAtEpisodicPressure: 1_000_000,
      stuckRepeatCount: 100, stallTurns: 100, maxFreshStarts: 0
    } });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(big), contextManager: manager, maxTurns: 9
    });
    const spec: AgentSpec = { id: "fixture", name: "Fixture", instructions: "Read and answer.", model: provider.id, tools: [big.name] };
    expect((await runtime.run(spec, { input: "go" })).content).toBe("Done.");
    expect(assembled[0]).toBeGreaterThan(10_000);
    expect(assembled[1]).toBe(SENT);
    expect(manager.reviews[0]!.promptOverheadTokens).toBe(SENT);
  });
});

describe("context review hint accounting", () => {
  it.each([
    { name: "retained hints count only in the transcript", keepsTurnHints: true, optOut: false, maxTurns: 2, retained: true, hasHints: true },
    { name: "non-retaining routes still count transient hints in overhead", keepsTurnHints: false, optOut: false, maxTurns: 2, retained: false, hasHints: true },
    { name: "agent opt-out still counts transient hints in overhead", keepsTurnHints: true, optOut: true, maxTurns: 2, retained: false, hasHints: true },
    { name: "retaining routes without a hint tail add no transient overhead", keepsTurnHints: true, optOut: false, maxTurns: 5, retained: false, hasHints: false }
  ])("$name", async ({ keepsTurnHints, optOut, maxTurns, retained, hasHints }) => {
    const requests: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "fixture", supports: ["text"], keepsTurnHints,
      async generate(request) {
        requests.push(structuredClone(request));
        return requests.length === 1
          ? { content: "Reading.", toolCalls: [{ id: "read-1", name: read.name, arguments: {} }] }
          : { content: "Done." };
      }
    };
    const manager = new CapturingManager({ windowMax: 100_000, thresholds: {
      compactAtTokenFraction: 0.99, consolidateAtEpisodicPressure: 1_000_000,
      stuckRepeatCount: 100, stallTurns: 100, maxFreshStarts: 0
    } });
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(read), contextManager: manager, maxTurns
    });
    const spec: AgentSpec = {
      id: "fixture", name: "Fixture", instructions: "Read and answer.", model: provider.id,
      tools: [read.name], ...(optOut ? { promptCaching: false } : {})
    };
    const result = await runtime.run(spec, { input: "go" });
    expect(result.content).toBe("Done.");
    expect(requests).toHaveLength(2);
    expect(manager.reviews).toHaveLength(1);
    const request = requests[0]!;
    const review = manager.reviews[0]!;
    const tail = request.messages.slice(manager.bases[0]!);
    expect(tail.length > 0).toBe(hasHints);
    if (hasHints) expect(JSON.stringify(tail)).toContain("[BUDGET]");
    expect(review.messages.some((message) => message.metadata?.omegaTurnHint === true)).toBe(retained);
    expect(JSON.stringify(review.messages).includes("[BUDGET]")).toBe(retained);
    expect(review.estTokens).toBe(estimateContextTokens(review.messages));
    const staticOverhead = estimatePromptOverheadTokens({ tools: request.tools });
    expect(staticOverhead).toBeGreaterThan(0);
    expect(review.promptOverheadTokens).toBe(staticOverhead + (retained ? 0 : estimateContextTokens(tail)));
  });

  it.each([
    { name: "pending-tool resume counts checkpoint-retained hints only in the transcript", keepsTurnHints: true, optOut: false, retained: true },
    { name: "pending-tool resume preserves non-retaining transient overhead", keepsTurnHints: false, optOut: false, retained: false },
    { name: "pending-tool resume preserves opted-out transient overhead", keepsTurnHints: true, optOut: true, retained: false }
  ])("$name", async ({ keepsTurnHints, optOut, retained }) => {
    const requests: ModelRequest[] = [];
    let executions = 0;
    const tool = defineTool({
      ...read, annotations: { approval: { mode: "always" } },
      execute: async () => { executions++; return { ok: true, value: "fixture text" }; }
    });
    const provider: ModelProvider = {
      id: "fixture", supports: ["text"], keepsTurnHints,
      async generate(request) {
        requests.push(structuredClone(request));
        return requests.length === 1
          ? { content: "Reading.", toolCalls: [{ id: "read-1", name: tool.name, arguments: {} }] }
          : { content: "Done." };
      }
    };
    const manager = new CapturingManager({ windowMax: 100_000, thresholds: {
      compactAtTokenFraction: 0.99, consolidateAtEpisodicPressure: 1_000_000,
      stuckRepeatCount: 100, stallTurns: 100, maxFreshStarts: 0
    } });
    const makeRuntime = (resuming: boolean) => new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(tool), contextManager: manager, maxTurns: 2,
      approveTool: () => {
        if (!resuming) throw new Error("WAIT_FOR_APPROVAL");
        return { approved: true };
      }
    });
    const spec: AgentSpec = {
      id: "fixture", name: "Fixture", instructions: "Read and answer.", model: provider.id,
      tools: [tool.name], ...(optOut ? { promptCaching: false } : {})
    };
    let checkpoint: import("./runtime.js").RuntimePendingToolTurn | undefined;
    await expect(makeRuntime(false).run(spec, { input: "go" }, {
      onToolApprovalPending: (pending) => { checkpoint = structuredClone(pending); }
    })).rejects.toThrow("WAIT_FOR_APPROVAL");
    expect(checkpoint).toBeDefined();
    expect(executions).toBe(0);
    expect(requests).toHaveLength(1);
    expect(manager.reviews).toHaveLength(0);
    const tail = requests[0]!.messages.slice(manager.bases[0]!);
    expect(JSON.stringify(tail)).toContain("[BUDGET]");
    const checkpointHints = checkpoint!.messages.filter((message) => message.metadata?.omegaTurnHint === true);
    expect(checkpointHints).toHaveLength(retained ? 1 : 0);

    const result = await makeRuntime(true).run(spec, { input: "go" }, { pendingToolTurn: checkpoint! });
    expect(result.content).toBe("Done.");
    expect(executions).toBe(1);
    // Resume executes the saved tool call without another model request for that turn.
    expect(requests).toHaveLength(2);
    expect(manager.reviews).toHaveLength(1);
    const review = manager.reviews[0]!;
    expect(review.messages.filter((message) => message.metadata?.omegaTurnHint === true)).toEqual(checkpointHints);
    expect(JSON.stringify(review.messages).includes("[BUDGET]")).toBe(retained);
    expect(review.estTokens).toBe(estimateContextTokens(review.messages));
    // What only the host knows of a tool is not sent.
    const staticOverhead = estimatePromptOverheadTokens({ tools: requests[0]!.tools.map(({ metadata: _host, ...tool }) => tool) });
    expect(staticOverhead).toBeGreaterThan(0);
    // Retained checkpoint hints are already in estTokens. The rebuilt warning was never sent;
    // preserve legacy transient accounting only for non-retaining / opted-out routes.
    expect(review.promptOverheadTokens).toBe(staticOverhead + (retained ? 0 : estimateContextTokens(tail)));
  });
});
