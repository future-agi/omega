import { describe, expect, it } from "vitest";
import {
  ChatCompletionsCompatibleProvider,
  RuntimeContextManager,
  createProviderFromModel,
  estimateMessageTokens,
  type AgentSpec,
  type Message,
  type ModelProvider,
  type ToolCall
} from "./index.js";

// GLM-5 on Vertex model-as-a-service returns its thinking as `reasoning_content` next to its tool calls, streamed and
// not (probed 2026-10-18), and expects it back on that assistant message in the rest of the tool loop. These tests
// pin the replay: on by default (off with replayReasoningContent false), exact round trip when on, never in extra_content or a tool message, and
// counted by the context estimators.

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "chat-completions", sandbox: { mode: "none" } };
const tools = [{ name: "calc", description: "c", inputSchema: { type: "object", properties: {} } }];
const REASONING = "The user wants 1234*5678. I'll call calc with exactly that expression.\nThen report it.";

function sse(chunks: readonly object[]): string {
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
}

function nonStreamedTurn(): Response {
  return Response.json({
    choices: [{
      index: 0,
      finish_reason: "tool_calls",
      message: { role: "assistant", content: "", reasoning_content: REASONING, tool_calls: [{ id: "c0", type: "function", function: { name: "calc", arguments: "{\"expr\":\"1234*5678\"}" } }] }
    }]
  });
}

/** The reasoning split across two deltas, then the call's arguments split across two more, as GLM-5 streams them. */
function streamedTurn(): Response {
  return new Response(sse([
    { choices: [{ index: 0, delta: { role: "assistant", reasoning_content: REASONING.slice(0, 23) }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { reasoning_content: REASONING.slice(23) }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c0", type: "function", function: { name: "calc", arguments: "{\"expr\":" } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"1234*5678\"}" } }] }, finish_reason: "tool_calls" }] }
  ]), { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** A GLM-shaped provider: the first request is answered by `first`, later ones with a final answer; bodies are kept. */
function recordingProvider(first: () => Response, replay?: boolean): { provider: ChatCompletionsCompatibleProvider; bodies: Record<string, any>[] } {
  const bodies: Record<string, any>[] = [];
  const provider = new ChatCompletionsCompatibleProvider({
    id: "vertex-maas:zai-org/glm-5-maas",
    model: "zai-org/glm-5-maas",
    baseUrl: "https://example.test/v1",
    apiKey: "k",
    ...(replay !== undefined ? { replayReasoningContent: replay } : {}),
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return bodies.length === 1
        ? first()
        : Response.json({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "7006652" } }] });
    }
  });
  return { provider, bodies };
}

async function firstTurnToolCalls(provider: ModelProvider, streamed: boolean): Promise<ToolCall[]> {
  const request = { agent, messages: [{ role: "user", content: "1234*5678?" }], tools, modalities: ["text"] } as never;
  if (!streamed) return (await provider.generate(request)).toolCalls ?? [];
  let calls: ToolCall[] = [];
  for await (const event of provider.stream!(request)) {
    if (event.kind === "model.stream.completed") calls = event.response.toolCalls ?? [];
  }
  return calls;
}

function history(toolCalls: ToolCall[]): Message[] {
  return [
    { role: "user", content: "1234*5678?" },
    { role: "assistant", content: "", toolCalls },
    { role: "tool", name: "calc", toolCallId: toolCalls[0]?.id ?? "c0", content: "7006652" }
  ];
}

async function replay(provider: ModelProvider, toolCalls: ToolCall[]): Promise<void> {
  await provider.generate({ agent, messages: history(toolCalls), tools, modalities: ["text"] } as never);
}

const withCapturedReasoning = (call: ToolCall, text = REASONING): ToolCall => ({ ...call, providerMetadata: { chatCompletions: { reasoningContent: text } } });

describe("Chat Completions reasoning_content replay (interleaved reasoning)", () => {
  for (const streamed of [false, true]) {
    const mode = streamed ? "streamed" : "non-streamed";

    it(`${mode}: captures reasoning_content with the tool call and sends it back unchanged on that assistant message`, async () => {
      const { provider, bodies } = recordingProvider(streamed ? streamedTurn : nonStreamedTurn, true);
      const calls = await firstTurnToolCalls(provider, streamed);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.arguments).toEqual({ expr: "1234*5678" });
      expect(calls[0]!.providerMetadata).toEqual({ chatCompletions: { reasoningContent: REASONING, reasoningOrigin: "https://example.test/v1|zai-org/glm-5-maas" } });

      await replay(provider, calls);
      const messages = bodies[1]!.messages as Array<Record<string, any>>;
      const assistant = messages.find((m) => m.role === "assistant")!;
      expect(assistant.reasoning_content).toBe(REASONING);
      // Never as extra_content, never on the user or tool message.
      expect(assistant.tool_calls[0]).not.toHaveProperty("extra_content");
      const others = messages.filter((m) => m.role !== "assistant");
      expect(others.map((m) => m.role)).toEqual(["user", "tool"]);
      for (const m of others) expect(m).not.toHaveProperty("reasoning_content");
      expect(JSON.stringify(others)).not.toContain("I'll call calc");
    });

    it(`${mode}: with replayReasoningContent false, nothing is captured and nothing is sent`, async () => {
      const { provider, bodies } = recordingProvider(streamed ? streamedTurn : nonStreamedTurn, false);
      const calls = await firstTurnToolCalls(provider, streamed);
      expect(calls[0]!.providerMetadata).toBeUndefined();
      // A history that already carries captured reasoning (say, a session saved on a replaying route) is not sent either.
      await replay(provider, [withCapturedReasoning(calls[0]!)]);
      expect(JSON.stringify(bodies[1])).not.toContain("reasoning_content");
      expect(JSON.stringify(bodies[1])).not.toContain("I'll call calc");
    });
  }

  for (const spec of ["deepseek:deepseek-reasoner"]) {
    it(`the ${spec} route does not send reasoning_content`, async () => {
      let body = "";
      const provider = createProviderFromModel(spec, {
        env: { DEEPSEEK_API_KEY: "k", GROQ_API_KEY: "k" },
        fetch: async (_url, init) => {
          body = String(init?.body);
          return Response.json({ choices: [{ message: { content: "ok" } }] });
        }
      });
      await replay(provider, [withCapturedReasoning({ id: "c0", name: "calc", arguments: { expr: "1" } })]);
      expect(body).toContain("\"tool_calls\"");
      expect(body).not.toContain("reasoning_content");
      expect(body).not.toContain("I'll call calc");
    });
  }

  it("keeps a Gemini thought signature in extra_content and the reasoning out of it", async () => {
    const { provider, bodies } = recordingProvider(nonStreamedTurn, true);
    await firstTurnToolCalls(provider, false);
    const call: ToolCall = { id: "c0", name: "calc", arguments: { expr: "1" }, providerMetadata: { google: { thought_signature: "SIG" }, chatCompletions: { reasoningContent: REASONING } } };
    await replay(provider, [call]);
    const assistant = (bodies[1]!.messages as Array<Record<string, any>>).find((m) => m.role === "assistant")!;
    expect(assistant.tool_calls[0].extra_content).toEqual({ google: { thought_signature: "SIG" } });
    expect(assistant.reasoning_content).toBe(REASONING);
  });

  it("parallel calls: the reasoning rides on the first call and goes out once, on the message", async () => {
    const { provider, bodies } = recordingProvider(() => new Response(sse([
      { choices: [{ index: 0, delta: { reasoning_content: REASONING }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c0", type: "function", function: { name: "calc", arguments: "{}" } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 1, id: "c1", type: "function", function: { name: "calc", arguments: "{}" } }] }, finish_reason: "tool_calls" }] }
    ]), { status: 200, headers: { "content-type": "text/event-stream" } }), true);
    const calls = await firstTurnToolCalls(provider, true);
    expect(calls.map((c) => c.id)).toEqual(["c0", "c1"]);
    expect(calls[0]!.providerMetadata).toEqual({ chatCompletions: { reasoningContent: REASONING, reasoningOrigin: "https://example.test/v1|zai-org/glm-5-maas" } });
    expect(calls[1]!.providerMetadata).toBeUndefined();
    await provider.generate({
      agent,
      messages: [...history(calls), { role: "tool", name: "calc", toolCallId: "c1", content: "1" }],
      tools,
      modalities: ["text"]
    } as never);
    const body = JSON.stringify(bodies[1]);
    expect(body.split("I'll call calc").length - 1).toBe(1);
    const assistant = (bodies[1]!.messages as Array<Record<string, any>>).find((m) => m.role === "assistant")!;
    expect(assistant.reasoning_content).toBe(REASONING);
    for (const call of assistant.tool_calls) expect(call).not.toHaveProperty("extra_content");
  });

  it("a turn with no reasoning sends no reasoning_content field", async () => {
    const { provider, bodies } = recordingProvider(() => Response.json({
      choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: "", tool_calls: [{ id: "c0", type: "function", function: { name: "calc", arguments: "{}" } }] } }]
    }), true);
    const calls = await firstTurnToolCalls(provider, false);
    expect(calls[0]!.providerMetadata).toBeUndefined();
    await replay(provider, calls);
    expect(JSON.stringify(bodies[1])).not.toContain("reasoning_content");
  });

  it("the context estimators count the replayed reasoning", async () => {
    const bare: Message = { role: "assistant", content: "", toolCalls: [{ id: "c0", name: "calc", arguments: { expr: "1234*5678" } }] };
    const withReasoning: Message = { ...bare, toolCalls: [withCapturedReasoning(bare.toolCalls![0]!, "r".repeat(4000))] };
    // context-budget (ContextViewWindow and compaction use it): chars/4.
    expect(estimateMessageTokens(withReasoning) - estimateMessageTokens(bare)).toBe(1000);
    // RuntimeContextManager's transcript estimate, reported as estTokens on the pass-through path.
    const estTokens = async (assistant: Message): Promise<number> => {
      const manager = new RuntimeContextManager({
        thresholds: { compactAtTokenFraction: 0.7, consolidateAtEpisodicPressure: 10, stuckRepeatCount: 3, stallTurns: 5, maxFreshStarts: 3 },
        windowMax: 200_000,
        engageMinTokens: 100_000
      });
      const result = await manager.assemble({
        turn: 1,
        anchor: { systemPrompt: "s", goal: "g", constraints: [] },
        messages: [{ role: "user", content: "go" }, assistant, { role: "tool", name: "calc", toolCallId: "c0", content: "7006652" }]
      });
      expect(result.engaged).toBe(false);
      return result.estTokens;
    };
    expect((await estTokens(withReasoning)) - (await estTokens(bare))).toBe(1000);
  });
});
