import { describe, expect, it, vi } from "vitest";
import {
  AnthropicMessagesProvider, createSpendBudgetLedger, createSpendBudgetedModelProvider,
  type AnthropicMessagesOptions, type Message, type ModelRequest, type ModelResponse, type ModelStreamEvent
} from "./index.js";

// r2 of the compaction slice: Anthropic bills compaction passes but leaves them out of top-level `usage` ("sum across all
// entries in the usage.iterations array"), and the `compaction` block must go back even when its turn is rebuilt.

const MODEL = "claude-sonnet-4-5";
const SUMMARY = "Summary of the conversation: the user is building a website.";
const ITERATIONS = [
  { type: "compaction", input_tokens: 180000, output_tokens: 3500 },
  { type: "message", input_tokens: 23000, output_tokens: 1000 }
];
const PRICE = { [MODEL]: { inputPerMillionUsd: 3, outputPerMillionUsd: 15 } };
const request: ModelRequest = {
  agent: { id: "cb", name: "Billing", instructions: "Answer.", model: MODEL },
  messages: [{ role: "user", content: "Hello." }],
  modalities: ["text"]
};
const tool = { name: "f", description: "d", parameters: { type: "object", properties: {} } };

function sse(content: Record<string, unknown>[], usage: Record<string, unknown>): Response {
  const events: Record<string, unknown>[] = [{ type: "message_start", message: { id: "m", model: MODEL, usage: { input_tokens: 1, output_tokens: 0 } } }];
  content.forEach((block, index) => {
    if (block.type === "compaction") {
      events.push({ type: "content_block_start", index, content_block: { type: "compaction", content: null } },
        { type: "content_block_delta", index, delta: { type: "compaction_delta", content: block.content } });
    } else {
      events.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index, delta: { type: "text_delta", text: String(block.text) } });
    }
    events.push({ type: "content_block_stop", index });
  });
  events.push({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage }, { type: "message_stop" });
  return new Response(events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

function anthropic(options: Record<string, unknown> = {}, usage: Record<string, unknown> = { input_tokens: 23000, output_tokens: 1000, iterations: ITERATIONS }) {
  const bodies: Record<string, unknown>[] = [];
  const content = [{ type: "compaction", content: SUMMARY }, { type: "text", text: "done" }];
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    return body.stream
      ? sse(content, usage)
      : Response.json({ id: "m", model: MODEL, role: "assistant", content, stop_reason: "end_turn", usage });
  });
  const build = () => new AnthropicMessagesProvider({
    id: MODEL, model: MODEL, authMode: "apiKey", token: () => "unused", fetch, promptCacheTtl: false, serverTools: {},
    contextManagement: { edits: [{ type: "compact_20260112" }] }, ...options
  } as AnthropicMessagesOptions);
  return { build, bodies };
}

async function completed(events: AsyncIterable<ModelStreamEvent>): Promise<ModelResponse> {
  let last: ModelResponse | undefined;
  for await (const event of events) if (event.kind === "model.stream.completed") last = event.response;
  if (last === undefined) throw new Error("no completed event");
  return last;
}

describe("compaction passes are billed", () => {
  it("adds the compaction iteration to the usage of generate and stream", async () => {
    const t = anthropic();
    const generated = await t.build().generate(request);
    const streamed = await completed(t.build().stream!(request));
    for (const response of [generated, streamed]) {
      expect(response.usage).toMatchObject({ inputTokens: 203000, outputTokens: 4500 });
    }
  });

  it("counts the cache fields of a compaction pass like those of a message", async () => {
    const t = anthropic({}, {
      input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100,
      iterations: [{ type: "compaction", input_tokens: 1000, output_tokens: 50, cache_read_input_tokens: 400 }, { type: "message", input_tokens: 10, output_tokens: 5 }]
    });
    const usage = (await t.build().generate(request)).usage;
    expect(usage).toMatchObject({ inputTokens: 1510, outputTokens: 55, cacheReadInputTokens: 500 });
  });

  it("ignores malformed iterations", async () => {
    const t = anthropic({}, {
      input_tokens: 10, output_tokens: 5,
      iterations: [null, "x", { type: "compaction", input_tokens: -4, output_tokens: "many" }, { type: "compaction", input_tokens: 7, output_tokens: 3 }, { type: "message", input_tokens: 10, output_tokens: 5 }]
    });
    expect((await t.build().generate(request)).usage).toMatchObject({ inputTokens: 17, outputTokens: 8 });
  });

  it("(control) without iterations the usage is the top-level usage", async () => {
    const t = anthropic({}, { input_tokens: 23000, output_tokens: 1000 });
    expect((await t.build().generate(request)).usage).toEqual({ inputTokens: 23000, outputTokens: 1000 });
  });

  it("(control) a message-only iterations list adds nothing", async () => {
    const t = anthropic({}, { input_tokens: 23000, output_tokens: 1000, iterations: [{ type: "message", input_tokens: 23000, output_tokens: 1000 }] });
    expect((await t.build().generate(request)).usage).toEqual({ inputTokens: 23000, outputTokens: 1000 });
  });

  it("charges the whole 207,500 tokens to a spend ledger", async () => {
    for (const mode of ["generate", "stream"] as const) {
      const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 1_000_000, priceTable: PRICE } });
      const provider = createSpendBudgetedModelProvider(anthropic().build(), ledger);
      // The ledger compares the billed output (answer plus summary) with the output cap it reserved, so the cap must cover both.
      const capped = { ...request, maxOutputTokens: 8192 };
      if (mode === "generate") await provider.generate(capped); else await completed(provider.stream!(capped));
      const spent = ledger.snapshot();
      expect(spent.inputTokens).toBe(203000);
      expect(spent.outputTokens).toBe(4500);
      expect(spent.totalTokens).toBe(207500);
      expect(spent.usd).toBeCloseTo(203000 * 3 / 1e6 + 4500 * 15 / 1e6);
    }
  });

  it("a hard token budget below the billed total is exceeded", async () => {
    const ledger = createSpendBudgetLedger({ policy: { maxRunTokens: 100_000, priceTable: PRICE } });
    const provider = createSpendBudgetedModelProvider(anthropic().build(), ledger);
    const capped = { ...request, maxOutputTokens: 8192 };
    await provider.generate(capped).catch(() => undefined);
    expect(ledger.snapshot().totalTokens).toBe(207_500);
    await expect(provider.generate(capped)).rejects.toThrow(/budget/i);
  });

  it("reserves a second read of the prompt and the output cap once the prompt can reach the trigger", () => {
    const big: ModelRequest = { ...request, messages: [{ role: "user", content: "x".repeat(70_000) }] };
    const plain = anthropic({ contextManagement: undefined }).build().hardBudget.estimateInputTokens(big);
    const trigger = { contextManagement: { edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: 50000 } }] } };
    const compacting = anthropic(trigger).build().hardBudget.estimateInputTokens(big);
    expect(plain).toBeGreaterThan(50000);
    expect(compacting).toBeGreaterThanOrEqual(plain * 2 + 1);
  });

  it("(control) reserves nothing extra below the trigger", () => {
    // The edit itself adds a few bytes to the body; below the trigger that is all it adds.
    const big: ModelRequest = { ...request, messages: [{ role: "user", content: "x".repeat(70_000) }] };
    const plain = anthropic({ contextManagement: undefined }).build().hardBudget.estimateInputTokens(big);
    const below = anthropic().build().hardBudget.estimateInputTokens(big);
    expect(plain).toBeLessThan(150_000);
    expect(below - plain).toBeLessThan(200);
  });
});

describe("a rebuilt turn still carries its compaction block", () => {
  const compaction = { type: "compaction", content: SUMMARY };
  const turn = (extra: Partial<Message> = {}): Message => ({
    role: "assistant", content: "done", metadata: { omegaProviderTurn: { anthropic: { content: [compaction, { type: "text", text: "done" }] } } }, ...extra
  });
  async function nextBody(messages: Message[], extra: Partial<ModelRequest> = {}): Promise<{ role: string; content: unknown }[]> {
    const t = anthropic();
    await t.build().generate({ ...request, ...extra, messages });
    return t.bodies[0]!.messages as { role: string; content: unknown }[];
  }

  it("(control) an unchanged turn goes back whole", async () => {
    const sent = await nextBody([request.messages[0]!, turn(), { role: "user", content: "go" }]);
    expect(sent[1]!.content).toEqual([compaction, { type: "text", text: "done" }]);
  });

  it("prefixes the block when the text was edited", async () => {
    const sent = await nextBody([request.messages[0]!, turn({ content: "done (redacted)" }), { role: "user", content: "go" }]);
    expect(sent[1]!.content).toEqual([compaction, { type: "text", text: "done (redacted)" }]);
  });

  it("prefixes the block when a tool call's arguments changed", async () => {
    const call = (args: Record<string, unknown>) => [{
      id: "t1", name: "f", arguments: args,
      providerMetadata: { anthropic: { content: [compaction, { type: "text", text: "" }, { type: "tool_use", id: "t1", name: "f", input: { a: 1 } }] } }
    }];
    const sent = await nextBody(
      [request.messages[0]!, { role: "assistant", content: "", toolCalls: call({ a: 2 }) }, { role: "tool", toolCallId: "t1", name: "f", content: "r" }],
      { tools: [tool] }
    );
    expect(sent[1]!.content).toEqual([compaction, { type: "tool_use", id: "t1", name: "f", input: { a: 2 } }]);
  });

  it("prefixes the block when the turn's tool search is gone from the request", async () => {
    const searched = turn({
      metadata: { omegaProviderTurn: { anthropic: { content: [
        compaction,
        { type: "server_tool_use", id: "srv1", name: "tool_search_tool_regex", input: { pattern: "x" } },
        { type: "tool_search_tool_result", tool_use_id: "srv1", content: { type: "tool_search_tool_search_result", tool_references: [] } },
        { type: "text", text: "done" }
      ] } } }
    });
    const sent = await nextBody([request.messages[0]!, searched, { role: "user", content: "go" }]);
    expect(sent[1]!.content).toEqual([compaction, { type: "text", text: "done" }]);
  });

  it("(control) a turn with no compaction block is rebuilt as before", async () => {
    const sent = await nextBody([request.messages[0]!, { role: "assistant", content: "plain" }, { role: "user", content: "go" }]);
    // While caching, a plain-text message goes as one text block, so its shape never changes across turns.
    expect(sent[1]!.content).toEqual([{ type: "text", text: "plain" }]);
  });
});

describe("the output cap bounds the answer, not the compaction summary", () => {
  const PROBE = { input_tokens: 1000, output_tokens: 1000, iterations: [
    { type: "compaction", input_tokens: 160000, output_tokens: 6000 },
    { type: "message", input_tokens: 1000, output_tokens: 1000 }
  ] };
  const policy = (extra: Record<string, unknown> = {}) => ({ maxRunUsd: 1.5, priceTable: PRICE, ...extra });

  it("settles a compaction pass under a small output cap and charges all 168,000 tokens", async () => {
    for (const cap of [1024, 4000]) {
      for (const mode of ["generate", "stream"] as const) {
        const ledger = createSpendBudgetLedger({ policy: policy() });
        const provider = createSpendBudgetedModelProvider(anthropic({}, PROBE).build(), ledger);
        const capped = { ...request, maxOutputTokens: cap };
        const response = mode === "generate" ? await provider.generate(capped) : await completed(provider.stream!(capped));
        expect(response.content).toBe("done");
        expect(ledger.snapshot()).toMatchObject({ inputTokens: 161000, outputTokens: 7000, totalTokens: 168000 });
        expect(ledger.snapshot().usd).toBeCloseTo(161000 * 3 / 1e6 + 7000 * 15 / 1e6);
      }
    }
  });

  it("carries the summary output on the usage, inside outputTokens", async () => {
    const usage = (await anthropic({}, PROBE).build().generate(request)).usage;
    expect(usage).toMatchObject({ outputTokens: 7000, compactionOutputTokens: 6000 });
  });

  it("a real overrun of maxRunTokens or maxRunUsd still throws", async () => {
    for (const limit of [{ maxRunTokens: 100_000 }, { maxRunUsd: 0.1 }]) {
      const ledger = createSpendBudgetLedger({ policy: policy({ maxRunUsd: undefined, ...limit }) });
      const provider = createSpendBudgetedModelProvider(anthropic({}, PROBE).build(), ledger);
      await expect(provider.generate({ ...request, maxOutputTokens: 4000 })).rejects.toThrow(/budget|limit|exceed/i);
    }
  });

  it("(control) answer output above the cap still throws", async () => {
    const ledger = createSpendBudgetLedger({ policy: policy() });
    const provider = createSpendBudgetedModelProvider(anthropic({}, PROBE).build(), ledger);
    await expect(provider.generate({ ...request, maxOutputTokens: 500 })).rejects.toThrow(/1000 output tokens/);
  });

  it("(control) no compaction: usage carries no compaction field", async () => {
    const usage = (await anthropic({}, { input_tokens: 5, output_tokens: 5 }).build().generate(request)).usage;
    expect(usage).toEqual({ inputTokens: 5, outputTokens: 5 });
  });
});

describe("compaction report and usage edge cases", () => {
  it("counts only the compaction entries that carry usage", async () => {
    const t = anthropic({}, { input_tokens: 10, output_tokens: 5, iterations: [
      { type: "compaction", input_tokens: "many" }, { type: "compaction", input_tokens: 7, output_tokens: 3 }, { type: "message", input_tokens: 10, output_tokens: 5 }
    ] });
    const response = await t.build().generate(request);
    expect(response.metadata?.contextManagement).toMatchObject({ compaction: { passes: 1, inputTokens: 7, outputTokens: 3 } });
  });

  it("bills compaction iterations when the compaction beta comes through betas alone", async () => {
    const t = anthropic({ contextManagement: undefined, betas: ["compact-2026-01-12"] });
    const response = await t.build().generate(request);
    expect(response.usage).toMatchObject({ inputTokens: 203000, outputTokens: 4500 });
  });

  it("(control) without the beta or contextManagement the iterations are ignored", async () => {
    const t = anthropic({ contextManagement: false });
    expect((await t.build().generate(request)).usage).toEqual({ inputTokens: 23000, outputTokens: 1000 });
  });

  it("sends a compaction block whose delta carried no content back as null", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const events = [
        { type: "message_start", message: { id: "m", model: MODEL, usage: { input_tokens: 1, output_tokens: 0 } } },
        { type: "content_block_start", index: 0, content_block: { type: "compaction", content: null } },
        { type: "content_block_delta", index: 0, delta: { type: "compaction_delta" } },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "done" } },
        { type: "content_block_stop", index: 1 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
        { type: "message_stop" }
      ];
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    });
    const provider = new AnthropicMessagesProvider({ id: MODEL, model: MODEL, authMode: "apiKey", token: () => "u", fetch, contextManagement: { edits: [{ type: "compact_20260112" }] } } as AnthropicMessagesOptions);
    const first = await completed(provider.stream!(request));
    await completed(provider.stream!({ ...request, messages: [...request.messages, { role: "assistant", content: first.content, ...(first.metadata ? { metadata: first.metadata } : {}) }, { role: "user", content: "go" }] }));
    const sent = bodies[1]!.messages as { content: unknown }[];
    expect(sent[1]!.content).toEqual([{ type: "compaction", content: null }, { type: "text", text: "done" }]);
  });
});
