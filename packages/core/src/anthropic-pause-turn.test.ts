import { describe, expect, it, vi } from "vitest";
import {
  AnthropicMessagesProvider,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  InMemoryTraceSink,
  isTransientModelError,
  OmegaPauseTurnLimitError,
  OmegaSpendBudgetExceededError,
  type AgentSpec,
  type AnthropicMessagesOptions,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type ModelStreamEvent,
  type ModelToolSchema
} from "./index.js";

// Anthropic "Handling stop reasons" > pause_turn: "Returned when the server-side sampling loop reaches its iteration
// limit while running server tools such as web search. ... To let Claude complete a paused turn, build a new request:
// Keep the earlier messages and add the response's content unchanged as an assistant message, including any
// server_tool_use block that has no result block. Send the request with the same tools as before and no user message
// after the assistant message."

type Block = Record<string, unknown>;
interface Turn {
  readonly content: Block[];
  readonly stopReason: string;
  readonly usage?: Record<string, number>;
}

const tools: ModelToolSchema[] = [
  { name: "records.lookup", description: "Look up a record.", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
  { name: "records.search", description: "Search records.", inputSchema: { type: "object", properties: {} }, deferLoading: true } as ModelToolSchema
];

function request(signal?: AbortSignal): ModelRequest {
  return {
    agent: { id: "pause", name: "Pause", instructions: "Find a records tool.", model: "test" },
    messages: [{ role: "user", content: "Archive record 7." }, { role: "assistant", content: "Looking." }, { role: "user", content: "Go on." }],
    modalities: ["text"],
    tools,
    ...(signal !== undefined ? { signal } : {})
  };
}

const PAUSED_BLOCKS: Block[] = [
  { type: "text", text: "Let me search. " },
  { type: "server_tool_use", id: "srvtoolu_01", name: "tool_search_tool_regex", input: { pattern: "archive" } }
];
const pause = (blocks: Block[] = PAUSED_BLOCKS, usage = { input_tokens: 10, output_tokens: 4 }): Turn => ({ content: blocks, stopReason: "pause_turn", usage });
const finish = (text = "Found it.", usage = { input_tokens: 20, output_tokens: 6 }): Turn => ({ content: [{ type: "text", text }], stopReason: "end_turn", usage });

function sse(events: readonly Record<string, unknown>[]): Response {
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" }
  });
}

function turnEvents(turn: Turn, id: string): Record<string, unknown>[] {
  const events: Record<string, unknown>[] = [
    { type: "message_start", message: { id, model: "test", usage: { input_tokens: turn.usage?.input_tokens ?? 1, output_tokens: 0 } } }
  ];
  turn.content.forEach((block, index) => {
    if (block.type === "text") {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      events.push({ type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
    } else if (block.type === "server_tool_use" || block.type === "tool_use") {
      events.push({ type: "content_block_start", index, content_block: { type: block.type, id: block.id, name: block.name, input: {} } });
      events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
    } else {
      events.push({ type: "content_block_start", index, content_block: block });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: { stop_reason: turn.stopReason }, usage: { output_tokens: turn.usage?.output_tokens ?? 1 } });
  events.push({ type: "message_stop" });
  return events;
}

/** A provider whose endpoint answers each request with the next turn, and records every body. */
function anthropic(turns: Turn[], options: Partial<AnthropicMessagesOptions> = {}) {
  const bodies: Record<string, unknown>[] = [];
  let next = 0;
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    const turn = turns[Math.min(next, turns.length - 1)]!;
    const id = `msg_${next + 1}`;
    next += 1;
    if (body.stream) return sse(turnEvents(turn, id));
    return Response.json({ id, model: "test", role: "assistant", content: turn.content, stop_reason: turn.stopReason, usage: turn.usage ?? { input_tokens: 1, output_tokens: 1 } });
  });
  const provider = new AnthropicMessagesProvider({ id: "test", model: "test", authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {}, token: () => "unused", fetch, toolSearch: "regex", ...options } as AnthropicMessagesOptions);
  return { provider, fetch, bodies };
}

async function invoke(provider: ModelProvider, input: ModelRequest, stream: boolean): Promise<{ response: ModelResponse; events: ModelStreamEvent[] }> {
  if (!stream) return { response: await provider.generate(input), events: [] };
  const events: ModelStreamEvent[] = [];
  let response: ModelResponse | undefined;
  for await (const event of provider.stream!(input)) {
    events.push(event);
    if (event.kind === "model.stream.completed") response = event.response;
  }
  return { response: response!, events };
}

const lastMessage = (body: Record<string, unknown> | undefined) => {
  const messages = body?.messages as Record<string, unknown>[];
  return messages[messages.length - 1]!;
};
const withoutCache = (value: unknown) => JSON.parse(JSON.stringify(value, (key, item) => key === "cache_control" ? undefined : item)) as unknown;
const stripCache = (blocks: unknown) => (blocks as Block[]).map(({ cache_control: _ignored, ...block }) => block);

const agentSpec: AgentSpec = { id: "pause-agent", name: "Pause", instructions: "Find a records tool.", model: "test", tools: ["records.lookup", "records.search"], sandbox: { mode: "none" } };
const recordTool = (name: string, deferLoading = false) => defineTool({
  name, description: `${name}.`, inputSchema: { type: "object", properties: {}, additionalProperties: false }, ...(deferLoading ? { deferLoading: true } : {}),
  async execute() { return { ok: true }; }
});

function runtimeFor(provider: ModelProvider, extra: Partial<ConstructorParameters<typeof OmegaRuntime>[0]> = {}) {
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(recordTool("records.lookup")).register(recordTool("records.search", true)), trace, maxTurns: 12, ...extra });
  return { runtime, trace };
}

for (const stream of [false, true]) {
  const mode = stream ? "stream" : "generate";

  describe(`Anthropic ${mode} pause_turn: the provider returns the paused response as it is`, () => {
    it("makes one request and marks the response as paused, with the kept content", async () => {
      const { provider, bodies } = anthropic([pause(), finish()]);
      const { response } = await invoke(provider, request(), stream);
      expect(bodies).toHaveLength(1);
      expect(response.content).toBe("Let me search. ");
      expect(response.toolCalls ?? []).toEqual([]);
      expect(response.decline).toBeUndefined();
      expect(response.metadata?.omegaPausedTurn).toEqual(PAUSED_BLOCKS);
    });

    it("reports the usage of that one request", async () => {
      const { provider } = anthropic([pause(PAUSED_BLOCKS, { input_tokens: 10, output_tokens: 4 }), finish()]);
      const { response } = await invoke(provider, request(), stream);
      expect(response.usage?.inputTokens).toBe(10);
      expect(response.usage?.outputTokens).toBe(4);
    });

    it("does not mark an end_turn answer (control)", async () => {
      const { provider, bodies } = anthropic([finish("Plain answer.")]);
      const { response } = await invoke(provider, request(), stream);
      expect(bodies).toHaveLength(1);
      expect(response.content).toBe("Plain answer.");
      expect(response.metadata?.omegaPausedTurn).toBeUndefined();
    });

    it("keeps a tool_use turn as one call (control)", async () => {
      const turn: Turn = { content: [{ type: "tool_use", id: "toolu_01", name: "records_lookup", input: { id: "7" } }], stopReason: "tool_use" };
      const { provider, bodies } = anthropic([turn]);
      const { response } = await invoke(provider, request(), stream);
      expect(bodies).toHaveLength(1);
      expect(response.toolCalls?.map((call) => call.name)).toEqual(["records.lookup"]);
      expect(response.metadata?.omegaPausedTurn).toBeUndefined();
    });
  });
}

describe("Anthropic pause_turn replay", () => {
  const pausedMessages = (): ModelRequest["messages"] => [
    { role: "user", content: "Archive record 7." },
    { role: "assistant", content: "Let me search. ", metadata: { omegaPausedTurn: PAUSED_BLOCKS as never } }
  ];
  const withMessages = (messages: ModelRequest["messages"]): ModelRequest => ({ ...request(), messages });

  for (const stream of [false, true]) {
    it(`sends the paused content back unchanged as the last message, with no user message after it (${stream ? "stream" : "generate"})`, async () => {
      const { provider, bodies } = anthropic([finish()]);
      await invoke(provider, withMessages(pausedMessages()), stream);
      const last = lastMessage(bodies[0]);
      expect(last.role).toBe("assistant");
      expect(stripCache(last.content)).toEqual(PAUSED_BLOCKS);
      expect(JSON.stringify(last.content)).not.toContain("cache_control");
      expect((bodies[0]!.messages as unknown[]).length).toBe(2);
    });
  }

  it("puts the cache breakpoint on the message before the paused turn", async () => {
    const { provider, bodies } = anthropic([finish()]);
    await invoke(provider, withMessages(pausedMessages()), false);
    const messages = bodies[0]!.messages as Record<string, unknown>[];
    expect(JSON.stringify(messages[0])).toContain("cache_control");
  });

  it("sends a paused turn as plain text, without its server_tool_use, once the run has gone on (history)", async () => {
    const { provider, bodies } = anthropic([finish()]);
    await invoke(provider, withMessages([...pausedMessages(), { role: "assistant", content: "Found it." }, { role: "user", content: "Thanks, next." }]), false);
    const sent = JSON.stringify(bodies[0]!.messages);
    expect(sent).not.toContain("server_tool_use");
    expect(sent).toContain("Let me search.");
  });

  it("leaves out a paused turn with no text when it cannot be sent unchanged", async () => {
    const { provider, bodies } = anthropic([finish()], { toolSearch: undefined });
    const only: Block[] = [{ type: "server_tool_use", id: "srvtoolu_09", name: "tool_search_tool_regex", input: { pattern: "x" } }];
    await invoke(provider, withMessages([{ role: "user", content: "Go." }, { role: "assistant", content: "", metadata: { omegaPausedTurn: only as never } }]), false);
    expect(JSON.stringify(bodies[0]!.messages)).not.toContain("server_tool_use");
    expect((bodies[0]!.messages as Record<string, unknown>[]).every((m) => m.content !== "" && JSON.stringify(m.content) !== "[]")).toBe(true);
  });

  it("sends only the text when the request no longer carries the server tools of the paused turn (control)", async () => {
    const { provider, bodies } = anthropic([finish()], { toolSearch: undefined });
    await invoke(provider, withMessages(pausedMessages()), false);
    expect(JSON.stringify(lastMessage(bodies[0]))).not.toContain("server_tool_use");
  });
});

describe("Anthropic pause_turn in the runtime", () => {
  for (const stream of [false, true]) {
    const mode = stream ? "stream" : "generate";
    const run = (provider: ModelProvider, extra: Parameters<typeof runtimeFor>[1] = {}, signal?: AbortSignal) => {
      const { runtime } = runtimeFor(provider, extra);
      return runtime.run(agentSpec, { input: "Archive record 7.", ...(stream ? { stream: true } : {}), ...(signal !== undefined ? { signal } : {}) } as never);
    };

    it(`continues a paused turn as a second model call and finishes with the answer (${mode})`, async () => {
      const { provider, bodies } = anthropic([pause(), finish()]);
      const result = await run(provider);
      expect(bodies).toHaveLength(2);
      expect(result.content).toBe("Found it.");
      const last = lastMessage(bodies[1]);
      expect(last.role).toBe("assistant");
      expect(stripCache(last.content)).toEqual(PAUSED_BLOCKS);
      // The same tools and system; only the prompt-cache markers may sit differently on a later request.
      expect(withoutCache(bodies[1]!.tools)).toEqual(withoutCache(bodies[0]!.tools));
      expect(withoutCache(bodies[1]!.system)).toEqual(withoutCache(bodies[0]!.system));
    });

    it(`counts each continuation toward maxModelCalls: a 5-pause chain stops after 2 calls (${mode})`, async () => {
      const { provider, bodies } = anthropic([pause()]);
      await expect(run(provider, { maxModelCalls: 2 })).rejects.toMatchObject({ code: "OMEGA_MODEL_CALL_LIMIT", limit: 2, attempted: 3 });
      expect(bodies).toHaveLength(2);
    });

    it(`lets a run with room for the whole chain finish (${mode})`, async () => {
      const { provider, bodies } = anthropic([pause(), pause([{ type: "text", text: "More. " }]), finish()]);
      const result = await run(provider, { maxModelCalls: 3 });
      expect(bodies).toHaveLength(3);
      expect(result.content).toBe("Found it.");
    });

    it(`ends with a typed error after 5 continuations, and the error is not retried (${mode})`, async () => {
      const { provider, bodies } = anthropic([pause()]);
      const error = await run(provider).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(OmegaPauseTurnLimitError);
      expect(error).toMatchObject({ code: "OMEGA_PAUSE_TURN_LIMIT", limit: 5 });
      expect(isTransientModelError(error)).toBe(false);
      expect(bodies).toHaveLength(6);
    });

    it(`stops between continuations when the run is aborted (${mode})`, async () => {
      const controller = new AbortController();
      const { provider, bodies, fetch } = anthropic([pause(), finish()]);
      const inner = fetch.getMockImplementation()!;
      fetch.mockImplementation(async (...args: Parameters<typeof inner>) => {
        const response = await inner(...args);
        controller.abort();
        return response;
      });
      await expect(run(provider, {}, controller.signal)).rejects.toThrow();
      expect(bodies).toHaveLength(1);
    });

    it(`does not change a run that never pauses (control) (${mode})`, async () => {
      const { provider, bodies } = anthropic([finish("Plain answer.")]);
      const result = await run(provider, { maxModelCalls: 1 });
      expect(bodies).toHaveLength(1);
      expect(result.content).toBe("Plain answer.");
    });
  }

  it("never bills more than the budget allows: a pausing endpoint under maxRunTokens 3000 / reserve 1000 stops before the call that would overshoot", async () => {
    const usage = { input_tokens: 500, output_tokens: 900 };
    const { provider, bodies } = anthropic([pause(PAUSED_BLOCKS, usage)]);
    const { runtime, trace } = runtimeFor(provider, { spendBudget: { maxRunTokens: 3000, reserveOutputTokens: 1000, priceTable: { test: { inputPerMillionUsd: 1, outputPerMillionUsd: 1 } } } });
    const error = await runtime.run(agentSpec, { input: "Archive record 7." }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OmegaSpendBudgetExceededError);
    // Each call settles its real usage (1400 tokens) and the next call needs its 1000-token reserve on top: the third is refused.
    expect((error as OmegaSpendBudgetExceededError).dimension).toBe("tokens");
    expect(bodies.length).toBeGreaterThanOrEqual(1);
    expect(bodies.length).toBeLessThanOrEqual(2);
    expect(bodies.length * 1400).toBeLessThanOrEqual(3000);
    expect((await trace.list()).some((event) => event.kind === "model.spend_budget.blocked")).toBe(true);
  });
});

const rolesOf = (body: Record<string, unknown> | undefined) => (body?.messages as Record<string, unknown>[]).map((m) => String(m.role)).join(">");

describe("Anthropic pause_turn at the turn limit", () => {
  for (const maxTurns of [1, 2, 3]) {
    it(`never sends a user message after a paused turn, and never passes maxTurns ${maxTurns}`, async () => {
      const { provider, bodies } = anthropic([pause()]);
      const { runtime } = runtimeFor(provider, { maxTurns });
      const error = await runtime.run(agentSpec, { input: "Archive record 7." }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(OmegaPauseTurnLimitError);
      expect(bodies.length).toBeLessThanOrEqual(maxTurns);
      for (const body of bodies.slice(1)) expect(lastMessage(body).role).toBe("assistant");
    });
  }

  it("stops with a typed error that names the turn limit when the last turn pauses", async () => {
    const { provider } = anthropic([pause()]);
    const { runtime } = runtimeFor(provider, { maxTurns: 2 });
    const error = await runtime.run(agentSpec, { input: "Archive record 7." }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "OMEGA_PAUSE_TURN_LIMIT", reason: "turn_limit", turn: 1 });
    expect(String((error as Error).message)).toContain("maxTurns");
  });

  it("lets a run finish when the continuation fits inside maxTurns (control)", async () => {
    const { provider, bodies } = anthropic([pause(), finish()]);
    const { runtime } = runtimeFor(provider, { maxTurns: 2 });
    const result = await runtime.run(agentSpec, { input: "Archive record 7." });
    expect(result.content).toBe("Found it.");
    expect(bodies.map(rolesOf)).toEqual(["user", "user>assistant"]);
  });
});

describe("Anthropic pause_turn replay across several pauses", () => {
  const RESULT_BLOCK: Block = {
    type: "tool_search_tool_result", tool_use_id: "srvtoolu_01",
    content: { type: "tool_search_tool_search_result", tool_references: [{ type: "tool_reference", tool_name: "records_search" }] }
  };
  const SECOND: Block[] = [RESULT_BLOCK, { type: "text", text: "Found one. " }];
  const FIRST: Block[] = PAUSED_BLOCKS;
  const chain = (): ModelRequest["messages"] => [
    { role: "user", content: "Archive record 7." },
    { role: "assistant", content: "Let me search. ", metadata: { omegaPausedTurn: FIRST as never } },
    { role: "assistant", content: "Found one. ", metadata: { omegaPausedTurn: SECOND as never } }
  ];

  it("sends every block of a run of paused turns at the end, in order, so a result keeps its tool use", async () => {
    const { provider, bodies } = anthropic([finish()]);
    await invoke(provider, { ...request(), messages: chain() }, false);
    const messages = bodies[0]!.messages as Record<string, unknown>[];
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
    expect(messages.slice(1).flatMap((m) => stripCache(m.content))).toEqual([...FIRST, ...SECOND]);
  });

  it("carries both blocks through a real run whose second pause starts with the result", async () => {
    const { provider, bodies } = anthropic([pause(FIRST), pause(SECOND), finish()]);
    const { runtime } = runtimeFor(provider, { maxTurns: 6 });
    const result = await runtime.run(agentSpec, { input: "Archive record 7." });
    expect(result.content).toBe("Found it.");
    expect(bodies).toHaveLength(3);
    const sent = bodies[2]!.messages as Record<string, unknown>[];
    expect(sent.slice(1).map((m) => m.role)).toEqual(["assistant", "assistant"]);
    expect(sent.slice(1).flatMap((m) => stripCache(m.content))).toEqual([...FIRST, ...SECOND]);
  });

  it("sends only the text of the run when the request no longer carries the server tools (control)", async () => {
    const { provider, bodies } = anthropic([finish()], { toolSearch: undefined });
    await invoke(provider, { ...request(), messages: chain() }, false);
    expect(JSON.stringify(bodies[0]!.messages)).not.toContain("server_tool_use");
    expect(JSON.stringify(bodies[0]!.messages)).not.toContain("tool_search_tool_result");
  });

  it("pins the shape when the tail cannot go back unchanged: the request ends with the plain text of the paused turns, as assistant messages (a prefill)", async () => {
    const { provider, bodies } = anthropic([finish()], { toolSearch: undefined });
    await invoke(provider, { ...request(), messages: chain() }, false);
    const messages = bodies[0]!.messages as Record<string, unknown>[];
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "assistant"]);
    const text = messages.slice(1).map((m) => (typeof m.content === "string" ? m.content : stripCache(m.content).map((b) => String(b.text)).join("")));
    expect(text).toEqual(["Let me search. ", "Found one. "]);
  });

  it("still reduces an earlier paused turn to text when it is not at the end (control)", async () => {
    const { provider, bodies } = anthropic([finish()]);
    await invoke(provider, { ...request(), messages: [...chain(), { role: "assistant", content: "Done." }, { role: "user", content: "Next." }] }, false);
    expect(JSON.stringify(bodies[0]!.messages)).not.toContain("server_tool_use");
  });
});

const lookupTurn: Turn = { content: [{ type: "tool_use", id: "toolu_01", name: "records_lookup", input: {} }], stopReason: "tool_use" };
const HINT = /\[BUDGET\]/;
const systemText = (body: Record<string, unknown> | undefined) => JSON.stringify(withoutCache(body?.system));

describe("Anthropic pause_turn keeps the system prompt stable (r4)", () => {
  for (const maxTurns of [3, 4]) {
    it(`sends the same system prompt on a paused request and every continuation, and no hint after a paused turn (maxTurns ${maxTurns})`, async () => {
      const { provider, bodies } = anthropic([pause(), pause(), finish()]);
      const { runtime } = runtimeFor(provider, { maxTurns });
      const result = await runtime.run(agentSpec, { input: "Archive record 7." });
      expect(result.content).toBe("Found it.");
      expect(bodies).toHaveLength(3);
      expect(systemText(bodies[1])).toBe(systemText(bodies[0]));
      expect(systemText(bodies[2])).toBe(systemText(bodies[0]));
      for (const body of bodies) expect(JSON.stringify(body)).not.toMatch(HINT);
    });
  }

  it("still keeps its turn hints in the messages in a normal tool loop (control)", async () => {
    const { provider, bodies } = anthropic([lookupTurn, lookupTurn, finish()]);
    const { runtime } = runtimeFor(provider, { maxTurns: 3 });
    await runtime.run(agentSpec, { input: "Archive record 7." });
    expect(systemText(bodies[2])).toBe(systemText(bodies[0]));
    expect(JSON.stringify(bodies[2]!.messages)).toMatch(HINT);
  });
});

describe("Anthropic pause_turn on the final-answer turn (r4)", () => {
  it("stops with its own reason and a message that does not call it the last turn maxTurns allows", async () => {
    const { provider, bodies } = anthropic([lookupTurn, lookupTurn, pause(), finish()]);
    const { runtime } = runtimeFor(provider, { maxTurns: 2 });
    const error = await runtime.run(agentSpec, { input: "Archive record 7." }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OmegaPauseTurnLimitError);
    expect(error).toMatchObject({ code: "OMEGA_PAUSE_TURN_LIMIT", reason: "finalization_turn", turn: 2 });
    expect(String((error as Error).message)).toContain("final-answer turn");
    expect(String((error as Error).message)).not.toContain("last turn maxTurns allows");
    expect(isTransientModelError(error)).toBe(false);
    expect(bodies).toHaveLength(3);
  });
});

describe("Anthropic pause_turn with the tool-search text turns and contextManagement", () => {
  const SEARCH_TURN: Block[] = [
    { type: "text", text: "Let me search. " },
    { type: "server_tool_use", id: "srvtoolu_01", name: "tool_search_tool_regex", input: { pattern: "archive" } },
    {
      type: "tool_search_tool_result", tool_use_id: "srvtoolu_01",
      content: { type: "tool_search_tool_search_result", tool_references: [{ type: "tool_reference", tool_name: "records_search" }] }
    }
  ];
  const withMessages = (messages: ModelRequest["messages"]): ModelRequest => ({ ...request(), messages });
  const sentOf = (body: Record<string, unknown> | undefined) => JSON.stringify(withoutCache(body?.messages));

  for (const stream of [false, true]) {
    const mode = stream ? "stream" : "generate";

    it(`a paused turn with a tool-search block carries the paused key and not the provider-turn key (${mode})`, async () => {
      const { provider } = anthropic([pause(SEARCH_TURN)]);
      const { response } = await invoke(provider, request(), stream);
      expect(response.metadata?.omegaPausedTurn).toEqual(SEARCH_TURN);
      expect(response.metadata?.omegaProviderTurn).toBeUndefined();
    });

    it(`a paused turn with a tool-search block at the tail goes back unchanged, once (${mode})`, async () => {
      const { provider, bodies } = anthropic([finish()]);
      await invoke(provider, withMessages([
        { role: "user", content: "Archive record 7." },
        { role: "assistant", content: "Let me search. ", metadata: { omegaPausedTurn: SEARCH_TURN as never } }
      ]), stream);
      const messages = bodies[0]!.messages as Record<string, unknown>[];
      expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
      expect(stripCache(lastMessage(bodies[0]).content)).toEqual(SEARCH_TURN);
      expect(sentOf(bodies[0]).split("srvtoolu_01").length - 1).toBe(2);
    });

    it(`the same paused turn mid-history goes back as text only, not through the provider-turn path (${mode})`, async () => {
      const { provider, bodies } = anthropic([finish()]);
      await invoke(provider, withMessages([
        { role: "user", content: "Archive record 7." },
        { role: "assistant", content: "Let me search. ", metadata: { omegaPausedTurn: SEARCH_TURN as never } },
        { role: "assistant", content: "Found it." },
        { role: "user", content: "Thanks, next." }
      ]), stream);
      const sent = sentOf(bodies[0]);
      expect(sent).not.toContain("server_tool_use");
      expect(sent).not.toContain("tool_search_tool_result");
      expect(sent).toContain("Let me search.");
    });

    it(`a non-paused tool-search text turn keeps the provider-turn key and goes back unchanged (control, ${mode})`, async () => {
      const textTurn: Turn = { content: [...SEARCH_TURN, { type: "text", text: "Found it." }], stopReason: "end_turn" };
      const { provider, bodies } = anthropic([textTurn, finish()]);
      const { response } = await invoke(provider, request(), stream);
      expect(response.metadata?.omegaPausedTurn).toBeUndefined();
      expect(response.metadata?.omegaProviderTurn).toEqual({ anthropic: { content: textTurn.content } });
      await invoke(provider, withMessages([
        { role: "user", content: "Archive record 7." },
        { role: "assistant", content: response.content, ...(response.metadata !== undefined ? { metadata: response.metadata } : {}) },
        { role: "user", content: "Thanks." }
      ]), stream);
      const messages = bodies[1]!.messages as Record<string, unknown>[];
      expect(stripCache(messages[1]!.content)).toEqual(textTurn.content);
    });

    it(`a paused response carries both the paused key and the contextManagement report (${mode})`, async () => {
      const edits = [{ type: "clear_tool_uses_20250919" }];
      const { provider, fetch } = anthropic([pause(SEARCH_TURN)], { contextManagement: { edits } } as Partial<AnthropicMessagesOptions>);
      fetch.mockImplementationOnce(async (_url, init) => {
        const turn = pause(SEARCH_TURN);
        const managed = { applied_edits: [{ type: "clear_tool_uses_20250919", cleared_tool_uses: 1, cleared_input_tokens: 100 }] };
        if (JSON.parse(String(init?.body)).stream) {
          const events = turnEvents(turn, "msg_cm");
          const delta = events.find((event) => event.type === "message_delta")!;
          delta.context_management = managed;
          return sse(events);
        }
        return Response.json({ id: "msg_cm", model: "test", role: "assistant", content: turn.content, stop_reason: "pause_turn", usage: turn.usage, context_management: managed });
      });
      const { response } = await invoke(provider, request(), stream);
      expect(response.metadata?.omegaPausedTurn).toEqual(SEARCH_TURN);
      expect(response.metadata?.omegaProviderTurn).toBeUndefined();
      expect(response.metadata?.contextManagement).toBeDefined();
    });
  }
});

// r2 (lens #6608): a paused turn that is not sent unchanged still marks the tools its search found as loaded, and the
// tool-search server tool is added only when a paused or search turn actually goes back whole.
describe("Anthropic pause_turn: found tools of paused turns that are not kept (r2)", () => {
  const FOUND_TURN: Block[] = [
    { type: "text", text: "Let me search. " },
    { type: "server_tool_use", id: "srvtoolu_01", name: "tool_search_tool_regex", input: { pattern: "archive" } },
    {
      type: "tool_search_tool_result", tool_use_id: "srvtoolu_01",
      content: { type: "tool_search_tool_search_result", tool_references: [{ type: "tool_reference", tool_name: "records_search" }] }
    }
  ];
  const OTHER_SERVER_TURN: Block[] = [
    { type: "text", text: "And the web. " },
    { type: "server_tool_use", id: "srvtoolu_02", name: "web_search", input: { query: "x" } }
  ];
  const withMessages = (messages: ModelRequest["messages"]): ModelRequest => ({ ...request(), messages });
  const toolsOf = (body: Record<string, unknown> | undefined) => (body?.tools ?? []) as Record<string, unknown>[];
  const searchTool = (body: Record<string, unknown> | undefined) => toolsOf(body).find((tool) => tool.name === "records_search");
  const hasToolSearch = (body: Record<string, unknown> | undefined) => toolsOf(body).some((tool) => String(tool.type ?? "").startsWith("tool_search_tool"));

  for (const stream of [false, true]) {
    const mode = stream ? "stream" : "generate";

    it(`a mid-history paused turn marks its found tool loaded, so a later call to it keeps its tool (${mode})`, async () => {
      const { provider, bodies } = anthropic([finish()]);
      await invoke(provider, withMessages([
        { role: "user", content: "Archive record 7." },
        { role: "assistant", content: "Let me search. ", metadata: { omegaPausedTurn: FOUND_TURN as never } },
        { role: "assistant", content: "", toolCalls: [{ id: "toolu_1", name: "records.search", arguments: {} }] },
        { role: "tool", toolCallId: "toolu_1", name: "records.search", content: "{\"ok\":true}" }
      ]), stream);
      expect(searchTool(bodies[0])).toBeDefined();
      expect(searchTool(bodies[0])?.defer_loading).toBeUndefined();
      expect(JSON.stringify(bodies[0]!.messages)).not.toContain("tool_reference");
    });

    it(`a tail chain dropped by the all-or-none rule marks the tools its kept-able turns found (${mode})`, async () => {
      const { provider, bodies } = anthropic([finish()]);
      await invoke(provider, withMessages([
        { role: "user", content: "Archive record 7." },
        { role: "assistant", content: "Let me search. ", metadata: { omegaPausedTurn: FOUND_TURN as never } },
        { role: "assistant", content: "And the web. ", metadata: { omegaPausedTurn: OTHER_SERVER_TURN as never } }
      ]), stream);
      expect(JSON.stringify(bodies[0]!.messages)).not.toContain("server_tool_use");
      expect(searchTool(bodies[0])?.defer_loading).toBeUndefined();
    });

    it(`a dropped tail chain does not add the tool-search tool, as no server block goes out (${mode})`, async () => {
      const { provider, bodies } = anthropic([finish()]);
      await invoke(provider, withMessages([
        { role: "user", content: "Archive record 7." },
        { role: "assistant", content: "Let me search. ", metadata: { omegaPausedTurn: FOUND_TURN as never } },
        { role: "assistant", content: "And the web. ", metadata: { omegaPausedTurn: OTHER_SERVER_TURN as never } }
      ]), stream);
      expect(hasToolSearch(bodies[0])).toBe(false);
    });

    it(`(control) a kept tail chain still goes back whole, with the search tool and the found tool deferred (${mode})`, async () => {
      const { provider, bodies } = anthropic([finish()]);
      await invoke(provider, withMessages([
        { role: "user", content: "Archive record 7." },
        { role: "assistant", content: "Let me search. ", metadata: { omegaPausedTurn: FOUND_TURN as never } }
      ]), stream);
      expect(stripCache(lastMessage(bodies[0]).content)).toEqual(FOUND_TURN);
      expect(hasToolSearch(bodies[0])).toBe(true);
      expect(searchTool(bodies[0])?.defer_loading).toBe(true);
    });
  }
});
