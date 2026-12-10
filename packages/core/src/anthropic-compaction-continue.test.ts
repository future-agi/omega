import { describe, expect, it, vi } from "vitest";
import {
  AnthropicMessagesProvider,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type AnthropicMessagesOptions,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent
} from "./index.js";
import { captureOneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";

// Anthropic "Compaction at a token threshold" > "Pausing after compaction": with `pause_after_compaction: true` the API
// returns a message with the `compaction` stop reason right after the compaction block; to continue, the client sends
// that content back unchanged as an assistant message and calls the API again. The runtime does that once per pause,
// as a counted model call, unless `compactionContinue` is false or the gateway evidence forbids sending a request again.

type Block = Record<string, unknown>;
interface Turn {
  readonly content: Block[];
  readonly stopReason: string;
  readonly usage?: Record<string, number>;
}

const COMPACTION: Block = { type: "compaction", content: "Summary of the earlier work." };
const pause = (usage = { input_tokens: 100, output_tokens: 10 }): Turn => ({ content: [COMPACTION], stopReason: "compaction", usage });
const finish = (text = "Done.", usage = { input_tokens: 20, output_tokens: 6 }): Turn => ({ content: [{ type: "text", text }], stopReason: "end_turn", usage });

function sse(events: readonly Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

function turnEvents(turn: Turn, id: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [
    { type: "message_start", message: { id, model: "test", usage: { input_tokens: turn.usage?.input_tokens ?? 1, output_tokens: 0 } } }
  ];
  turn.content.forEach((block, index) => {
    if (block.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
    } else {
      events.push({ type: "content_block_start", index, content_block: block });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: { stop_reason: turn.stopReason }, usage: { output_tokens: turn.usage?.output_tokens ?? 1 } });
  events.push({ type: "message_stop" });
  return events;
}

/** A provider whose endpoint answers each request with the next turn (the last one repeats), and records every body. */
function anthropic(turns: Turn[], options: Partial<AnthropicMessagesOptions> = {}, headers: Record<string, string> = {}) {
  const bodies: Record<string, unknown>[] = [];
  let next = 0;
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    const turn = turns[Math.min(next, turns.length - 1)]!;
    const id = `msg_${next + 1}`;
    next += 1;
    const response = body.stream
      ? sse(turnEvents(turn, id))
      : Response.json({ id, model: "test", role: "assistant", content: turn.content, stop_reason: turn.stopReason, usage: turn.usage ?? { input_tokens: 1, output_tokens: 1 } });
    for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
    if (Object.keys(headers).length > 0) captureOneKeyGatewayEvidence(response);
    return response;
  });
  const provider = new AnthropicMessagesProvider({
    id: "test", model: "test", authMode: "apiKey", token: () => "unused", fetch,
    contextManagement: { edits: [{ type: "compact_20260112", pause_after_compaction: true }] },
    ...options
  } as AnthropicMessagesOptions);
  return { provider, bodies };
}

async function invoke(provider: ModelProvider, input: ModelRequest, stream: boolean): Promise<ModelResponse> {
  if (!stream) return provider.generate(input);
  let response: ModelResponse | undefined;
  for await (const event of provider.stream!(input) as AsyncIterable<ModelStreamEvent>) {
    if (event.kind === "model.stream.completed") response = event.response;
  }
  return response!;
}

/** Compaction without the pause, so a control runs at BASE too. */
const PLAIN: Partial<AnthropicMessagesOptions> = { contextManagement: { edits: [{ type: "compact_20260112" }] } };
const request = (): ModelRequest => ({
  agent: { id: "c", name: "C", instructions: "Work.", model: "test" },
  messages: [{ role: "user", content: "Keep going." }],
  modalities: ["text"]
});
const lastMessage = (body: Record<string, unknown> | undefined) => (body?.messages as Record<string, unknown>[]).at(-1)!;
const stripCache = (blocks: unknown) => (blocks as Block[]).map(({ cache_control: _ignored, ...block }) => block);

const agentSpec: AgentSpec = { id: "c-agent", name: "C", instructions: "Work.", model: "test", sandbox: { mode: "none" } };
function runtimeFor(provider: ModelProvider, extra: Partial<ConstructorParameters<typeof OmegaRuntime>[0]> = {}) {
  const trace = new InMemoryTraceSink();
  return { runtime: new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), trace, maxTurns: 12, ...extra }), trace };
}

for (const stream of [false, true]) {
  const mode = stream ? "stream" : "generate";
  describe(`Anthropic compaction pause (${mode})`, () => {
    it("sends pause_after_compaction: true on the wire", async () => {
      const { provider, bodies } = anthropic([finish()]);
      await invoke(provider, request(), stream);
      expect((bodies[0]!.context_management as { edits: Block[] }).edits).toEqual([{ type: "compact_20260112", pause_after_compaction: true }]);
    });

    it("returns the paused response with the compaction block kept for the continuation", async () => {
      const { provider, bodies } = anthropic([pause(), finish()]);
      const response = await invoke(provider, request(), stream);
      expect(bodies).toHaveLength(1);
      expect(response.toolCalls ?? []).toEqual([]);
      expect(response.metadata?.omegaPausedTurn).toEqual([COMPACTION]);
    });

    it("leaves the response unpaused when compactionContinue is false", async () => {
      const { provider, bodies } = anthropic([pause(), finish()], { compactionContinue: false });
      const response = await invoke(provider, request(), stream);
      expect(bodies).toHaveLength(1);
      expect(response.metadata?.omegaPausedTurn).toBeUndefined();
      expect(response.metadata?.stopReason).toBe("compaction");
    });

    it("leaves the response unpaused when the gateway evidence forbids sending a request again", async () => {
      const { provider } = anthropic([pause(), finish()], {}, { "x-agentcc-dispatched": "true" });
      const response = await invoke(provider, request(), stream);
      expect(response.metadata?.omegaPausedTurn).toBeUndefined();
    });

    it("does not mark a max_tokens or end_turn stop (control)", async () => {
      for (const stopReason of ["end_turn", "max_tokens"]) {
        const { provider } = anthropic([{ content: [{ type: "text", text: "Hi." }], stopReason }], PLAIN);
        const response = await invoke(provider, request(), stream);
        expect(response.metadata?.omegaPausedTurn).toBeUndefined();
      }
    });
  });
}

describe("Anthropic compaction pause in the runtime", () => {
  for (const stream of [false, true]) {
    const mode = stream ? "stream" : "generate";
    const run = (provider: ModelProvider, extra: Parameters<typeof runtimeFor>[1] = {}) =>
      runtimeFor(provider, extra).runtime.run(agentSpec, { input: "Keep going.", ...(stream ? { stream: true } : {}) } as never);

    it(`sends the compacted conversation once more and finishes with the answer (${mode})`, async () => {
      const { provider, bodies } = anthropic([pause(), finish()]);
      const result = await run(provider);
      expect(bodies).toHaveLength(2);
      expect(result.content).toBe("Done.");
      const last = lastMessage(bodies[1]);
      expect(last.role).toBe("assistant");
      expect(stripCache(last.content)).toEqual([COMPACTION]);
    });

    it(`adds the usage of the paused request to the answer's (${mode})`, async () => {
      const { provider } = anthropic([pause({ input_tokens: 100, output_tokens: 10 }), finish("Done.", { input_tokens: 20, output_tokens: 6 })]);
      const result = await run(provider);
      expect(result.usage?.inputTokens).toBe(120);
      expect(result.usage?.outputTokens).toBe(16);
    });

    it(`counts the continuation toward maxModelCalls (${mode})`, async () => {
      const { provider, bodies } = anthropic([pause()]);
      await expect(run(provider, { maxModelCalls: 1 })).rejects.toMatchObject({ code: "OMEGA_MODEL_CALL_LIMIT", limit: 1, attempted: 2 });
      expect(bodies).toHaveLength(1);
    });

    it(`does not send the compaction block back when compactionContinue is false (${mode})`, async () => {
      const { provider, bodies } = anthropic([pause(), finish()], { compactionContinue: false });
      const result = await run(provider);
      // The empty reply is repaired by the runtime's own empty-answer request, which does not carry the compaction block back.
      expect(bodies.slice(1).every((body) => lastMessage(body).role === "user")).toBe(true);
      expect(JSON.stringify(bodies.slice(1).map((body) => body.messages))).not.toContain("compaction");
      expect(result.content).toBe("Done.");
    });

    it(`does not send the compaction block back when the pause response carries evidence that forbids a resend (${mode})`, async () => {
      const { provider, bodies } = anthropic([pause(), finish()], {}, { "x-agentcc-dispatched": "true" });
      const result = await run(provider);
      // The empty reply is repaired by the runtime's own empty-answer request, which does not carry the compaction block back.
      expect(bodies.slice(1).every((body) => lastMessage(body).role === "user")).toBe(true);
      expect(JSON.stringify(bodies.slice(1).map((body) => body.messages))).not.toContain("compaction");
      expect(result.content).toBe("Done.");
    });

    it(`does not change a run that does not pause (control) (${mode})`, async () => {
      const { provider, bodies } = anthropic([finish("Plain answer.")], PLAIN);
      const result = await run(provider, { maxModelCalls: 1 });
      expect(bodies).toHaveLength(1);
      expect(result.content).toBe("Plain answer.");
    });
  }
});

describe("Anthropic compactionContinue option", () => {
  it.each([["a string", "no"], ["a number", 1]])("rejects %s when the provider is built", (_name, value) => {
    const build = () => anthropic([finish()], { compactionContinue: value as never }).provider;
    expect(build).toThrow(TypeError);
    expect(build).toThrow("compactionContinue must be a boolean");
  });

  it("rejects a pause_after_compaction that is not a boolean", () => {
    const build = () => anthropic([finish()], { contextManagement: { edits: [{ type: "compact_20260112", pause_after_compaction: "no" as never }] } }).provider;
    expect(build).toThrow("pause_after_compaction must be a boolean");
  });
});
