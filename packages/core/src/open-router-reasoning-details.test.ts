import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider, type AgentSpec, type Message, type ModelProvider, type ToolCall } from "./index.js";

// OpenRouter returns `reasoning_details` (typed reasoning blocks with signatures) next to tool calls and wants the whole
// sequence back unmodified on that assistant message. Streams carry it in `choices[].delta.reasoning_details`.

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "chat-completions", sandbox: { mode: "none" } };
const tools = [{ name: "calc", description: "c", inputSchema: { type: "object", properties: {} } }];
const OPENROUTER = "https://openrouter.ai/api/v1";

const DETAILS = [
  { type: "reasoning.text", text: "Think about 1234*5678.", signature: "sig-a", id: "r-1", format: "anthropic-claude-v1", index: 0 },
  { type: "reasoning.summary", summary: "Will call calc.", id: "r-2", format: "anthropic-claude-v1", index: 1 },
  { type: "reasoning.encrypted", data: "ENCRYPTED-BLOB", id: "r-3", format: "openai-responses-v1", index: 2 }
];

const toolCall = { id: "c0", type: "function", function: { name: "calc", arguments: "{\"expr\":\"1234*5678\"}" } };

function sse(chunks: readonly object[]): string {
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
}

function nonStreamedTurn(withDetails: boolean): () => Response {
  return () => Response.json({
    choices: [{
      index: 0,
      finish_reason: "tool_calls",
      message: { role: "assistant", content: "", ...(withDetails ? { reasoning_details: DETAILS } : {}), tool_calls: [toolCall] }
    }]
  });
}

function streamedTurn(withDetails: boolean): () => Response {
  return () => new Response(sse([
    { choices: [{ index: 0, delta: { role: "assistant", ...(withDetails ? { reasoning_details: [DETAILS[0]] } : {}) }, finish_reason: null }] },
    { choices: [{ index: 0, delta: withDetails ? { reasoning_details: [DETAILS[1], DETAILS[2]] } : {}, finish_reason: null }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c0", type: "function", function: { name: "calc", arguments: "{\"expr\":" } }] }, finish_reason: null }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"1234*5678\"}" } }] }, finish_reason: "tool_calls" }] }
  ]), { status: 200, headers: { "content-type": "text/event-stream" } });
}

function recordingProvider(first: () => Response, baseUrl = OPENROUTER, replayReasoningContent?: boolean): { provider: ChatCompletionsCompatibleProvider; bodies: Record<string, any>[] } {
  const bodies: Record<string, any>[] = [];
  const provider = new ChatCompletionsCompatibleProvider({
    id: "openrouter:anthropic/claude-sonnet",
    model: "anthropic/claude-sonnet",
    baseUrl,
    apiKey: "k",
    ...(replayReasoningContent !== undefined ? { replayReasoningContent } : {}),
    fetch: async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      return bodies.length === 1 ? first() : Response.json({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "7006652" } }] });
    }
  });
  return { provider, bodies };
}

async function firstTurn(provider: ModelProvider, streamed: boolean): Promise<ToolCall[]> {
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

const replay = (provider: ModelProvider, calls: ToolCall[]) => provider.generate({ agent, messages: history(calls), tools, modalities: ["text"] } as never);

describe("OpenRouter reasoning_details replay", () => {
  for (const streamed of [false, true]) {
    const mode = streamed ? "streamed" : "non-streamed";
    const turn = streamed ? streamedTurn : nonStreamedTurn;

    it(`${mode}: captures reasoning_details and sends it back unchanged and in order`, async () => {
      const { provider, bodies } = recordingProvider(turn(true));
      const calls = await firstTurn(provider, streamed);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.arguments).toEqual({ expr: "1234*5678" });
      expect(calls[0]!.providerMetadata).toEqual({ chatCompletions: { reasoningDetails: DETAILS, reasoningOrigin: expect.any(String) } });

      await replay(provider, calls);
      const messages = bodies[1]!.messages as Array<Record<string, any>>;
      const assistant = messages.find((m) => m.role === "assistant")!;
      expect(assistant.reasoning_details).toEqual(DETAILS);
      expect(assistant.tool_calls[0]).not.toHaveProperty("extra_content");
      for (const m of messages.filter((m) => m.role !== "assistant")) expect(m).not.toHaveProperty("reasoning_details");
    });

    it(`${mode}: a response without the field captures nothing and sends nothing (control)`, async () => {
      const { provider, bodies } = recordingProvider(turn(false));
      const calls = await firstTurn(provider, streamed);
      expect(calls[0]!.providerMetadata).toBeUndefined();
      await replay(provider, calls);
      expect(JSON.stringify(bodies[1])).not.toContain("reasoning_details");
    });

    it(`${mode}: a non-OpenRouter route with replayReasoningContent false neither captures nor sends it (control)`, async () => {
      const { provider, bodies } = recordingProvider(turn(true), "https://example.test/v1", false);
      const calls = await firstTurn(provider, streamed);
      expect(calls[0]!.providerMetadata).toBeUndefined();
      // A history captured on an OpenRouter route is not sent to another endpoint either.
      await replay(provider, [{ ...calls[0]!, providerMetadata: { chatCompletions: { reasoningDetails: DETAILS } } }]);
      expect(JSON.stringify(bodies[1])).not.toContain("reasoning_details");
      expect(JSON.stringify(bodies[1])).not.toContain("ENCRYPTED-BLOB");
    });
  }

  it("a 2-turn tool loop resends the first turn's details and the second turn's own", async () => {
    const bodies: Record<string, any>[] = [];
    const second = [{ type: "reasoning.text", text: "Now answer.", signature: "sig-b", id: "r-9", format: "anthropic-claude-v1", index: 0 }];
    const provider = new ChatCompletionsCompatibleProvider({
      id: "openrouter:anthropic/claude-sonnet", model: "anthropic/claude-sonnet", baseUrl: OPENROUTER, apiKey: "k",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        if (bodies.length === 1) return nonStreamedTurn(true)();
        if (bodies.length === 2) {
          return Response.json({ choices: [{ index: 0, finish_reason: "tool_calls", message: { role: "assistant", content: "", reasoning_details: second, tool_calls: [{ ...toolCall, id: "c1" }] } }] });
        }
        return Response.json({ choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "done" } }] });
      }
    });
    const first = await firstTurn(provider, false);
    const turn2 = await provider.generate({ agent, messages: history(first), tools, modalities: ["text"] } as never);
    expect(turn2.toolCalls![0]!.providerMetadata).toEqual({ chatCompletions: { reasoningDetails: second, reasoningOrigin: expect.any(String) } });
    const messages: Message[] = [
      ...history(first),
      { role: "assistant", content: "", toolCalls: turn2.toolCalls! },
      { role: "tool", name: "calc", toolCallId: "c1", content: "7006652" }
    ];
    await provider.generate({ agent, messages, tools, modalities: ["text"] } as never);
    const sent = (bodies[2]!.messages as Array<Record<string, any>>).filter((m) => m.role === "assistant");
    expect(sent.map((m) => m.reasoning_details)).toEqual([DETAILS, second]);
  });

  it("keeps the encrypted data out of the response metadata, yet replays it", async () => {
    const { provider, bodies } = recordingProvider(streamedTurn(true));
    let completed: { metadata?: unknown; toolCalls?: ToolCall[] } | undefined;
    for await (const event of provider.stream!({ agent, messages: [{ role: "user", content: "x" }], tools, modalities: ["text"] } as never)) {
      if (event.kind === "model.stream.tool_call") expect(JSON.stringify(event.metadata)).not.toContain("ENCRYPTED-BLOB");
      if (event.kind === "model.stream.completed") completed = event.response;
    }
    expect(JSON.stringify(completed?.metadata ?? null)).not.toContain("ENCRYPTED-BLOB");
    await replay(provider, completed!.toolCalls!);
    expect(JSON.stringify(bodies[1]!.messages)).toContain("ENCRYPTED-BLOB");
  });
});
