import { describe, expect, it } from "vitest";

import { patternCheck } from "./guardrails.js";
import { InMemoryModelResponseCache, withModelResponseCache } from "./model-response-cache.js";
import { AnthropicMessagesProvider, ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

const capped = (content: string): ModelResponse => ({ content, raw: { stopReason: "max_tokens" } });
const done: ModelResponse = { content: "Done", raw: { stopReason: "end_turn" } };

function fixture(maxTurns: number, respond: (request: ModelRequest, turn: number) => ModelResponse) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "bounded-finalization",
    supports: ["text"],
    async generate(request) {
      const turn = requests.length;
      if (turn > maxTurns) throw new Error("Unexpected dispatch past finalization");
      requests.push(request);
      return respond(request, turn);
    }
  };
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(defineTool({
      name: "lookup", description: "Look up the result.", inputSchema: { type: "object" }, execute: () => "ready"
    })),
    maxTurns
  });
  const run = () => runtime.run({
    id: "answer", name: "Answer", instructions: "Answer the question.", model: provider.id, tools: ["lookup"]
  }, { input: "What is the result?" }, { continueOnOutputTruncation: true, initialReasoningEffort: "high" });
  return { requests, run };
}

describe("bounded output-cap finalization", () => {
  it.each(["retained", "dropped"] as const)("re-asks for the final answer after a %s capped draft", async (mode) => {
    const draft = mode === "retained" ? "Visible partial" : "Blocked partial";
    const replies = [
      mode === "retained"
        ? { content: [{ type: "tool_use", id: "lookup-1", name: "lookup", input: {} }], stop_reason: "tool_use" }
        : { content: [], stop_reason: "end_turn" },
      { content: [{ type: "text", text: draft }], stop_reason: "max_tokens" },
      { content: [{ type: "text", text: "Done" }], stop_reason: "end_turn" }
    ];
    const bodies: { messages: { role: string; content: unknown }[]; thinking?: unknown }[] = [];
    const adapter = new AnthropicMessagesProvider({
      id: "messages", model: "claude-test", authMode: "apiKey", token: () => "test",
      // Lift system instructions out of the wire conversation, as on non-caching routes.
      promptCaching: false, thinkingEffort: "high",
      fetch: async (_url, init) => {
        const reply = replies[bodies.length];
        if (!reply) throw new Error("Unexpected dispatch after final answer");
        bodies.push(JSON.parse(String(init?.body)));
        return Response.json(reply);
      }
    });
    const provider = mode === "retained" ? adapter : withModelResponseCache(adapter, new InMemoryModelResponseCache());
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), streaming: "off", maxTurns: 6, maxModelCalls: 3,
      tools: new ToolRegistry().register(defineTool({
        name: "lookup", description: "Get the result.", inputSchema: { type: "object" }, execute: () => "ready"
      })),
      guardrailChecks: [{ id: "no-blocked", stages: ["output"], check: patternCheck(/Blocked partial/u) }]
    });
    const output = await runtime.run({
      id: "answer", name: "Answer", instructions: "Answer the question.", model: provider.id, tools: ["lookup"],
      guardrails: [{ id: "no-blocked", description: "Withhold blocked drafts.", severity: "block" }]
    }, { input: "What is the result?" }, { maxToolCalls: 1, continueOnOutputTruncation: true });

    expect(output.content).toBe("Done");
    expect(bodies).toHaveLength(3); // The dropped draft must not replay the second request's cached cap.
    const retry = bodies[2]!;
    expect(bodies[1]?.thinking).toEqual(mode === "retained" ? { type: "adaptive" } : undefined);
    expect(retry.messages.at(-1)?.role).toBe("user");
    expect(retry.thinking).toBeUndefined();
    const reask = output.messages.find((message) => message.metadata?.runtimeContinuation === "output_truncation");
    expect(reask).toMatchObject({ role: "user", content: expect.stringMatching(/final answer/i) });
    expect(JSON.stringify(retry.messages.at(-1)?.content)).toContain(String(reask!.content));
    expect(JSON.stringify(retry.messages).includes(draft)).toBe(mode === "retained");
  });

  it("turns reasoning off after a thinking-only cap on the last regular turn", async () => {
    const { requests, run } = fixture(1, (request) => request.reasoningEffort === "" ? done : capped(""));
    expect((await run()).content).toBe("Done");
    expect(requests.map((request) => request.reasoningEffort)).toEqual(["high", ""]);
    expect(requests[1]?.toolChoice).toBe("none");
  });

  it("retries a capped early finalization without reopening tools", async () => {
    const { requests, run } = fixture(4, (_, turn) => turn === 0 ? { content: "" } : turn === 1 ? capped("Part") : done);
    expect((await run()).content).toBe("Done");
    expect(requests.map((request) => request.toolChoice)).toEqual([undefined, "none", "none"]);
  });

  it("stops capped early finalization when no regular turns remain", async () => {
    const { requests, run } = fixture(4, (_, turn) => turn === 0 ? { content: "" } : capped("Part"));
    await expect(run()).rejects.toMatchObject({ reason: "output_truncated", turn: 3, providerFinishReason: "max_tokens" });
    expect(requests.map((request) => request.toolChoice)).toEqual([undefined, "none", "none", "none"]);
  });

  it("never retries a cap on the required turn beyond the turn limit", async () => {
    const { requests, run } = fixture(1, () => capped("Part"));
    await expect(run()).rejects.toMatchObject({ reason: "output_truncated", turn: 1, providerFinishReason: "max_tokens" });
    expect(requests.map((request) => request.toolChoice)).toEqual([undefined, "none"]);
  });

  it("does not dispatch a protocol retry beyond the last ordinary turn after an early finalization cap", async () => {
    for (const [response, reason] of [
      [{ content: "", toolCalls: [{ id: "denied", name: "lookup", arguments: {} }] }, "tool_call_during_finalization"],
      [{ content: "", raw: { finishReason: "MALFORMED_FUNCTION_CALL" } }, "empty_response"]
    ] satisfies [ModelResponse, string][]) {
      const { requests, run } = fixture(3, (_, turn) =>
        turn === 0 ? { content: "" } : turn === 1 ? capped("Part") : turn === 2 ? response : done);
      await expect(run()).rejects.toMatchObject({ code: "OMEGA_FINAL_RESPONSE_REQUIRED", reason, turn: 2 });
      expect(requests.map((request) => request.toolChoice)).toEqual([undefined, "none", "none"]);
    }
  });
});
