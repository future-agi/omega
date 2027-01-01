import { describe, expect, it } from "vitest";
import { createBedrockConverseFake } from "../test/bedrock-converse-fake.js";
import { BedrockConverseAnswer } from "./bedrock-converse-answer.js";
import { bedrockConverseBody, bedrockModelTraits, bedrockPromptCacheSupport } from "./bedrock-converse.js";
import { createBedrockProvider } from "./bedrock-provider.js";
import { createSpendBudgetLedger, type OmegaModelPrice } from "./spend-budget.js";
import type { Message, ModelRequest, ModelToolSchema } from "./types.js";

const CLAUDE_ID = "anthropic.claude-sonnet-4-5-20250929-v1:0";
const CLAUDE = bedrockModelTraits(CLAUDE_ID);
const CREDENTIALS = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const ENV = { AWS_ACCESS_KEY_ID: CREDENTIALS.accessKeyId, AWS_SECRET_ACCESS_KEY: CREDENTIALS.secretAccessKey, AWS_REGION: "us-east-1" };
const tool: ModelToolSchema = { name: "lookup", description: "Looks a thing up.", inputSchema: { type: "object", properties: {} } };
const POINT = { cachePoint: { type: "default" } };
const POINT_1H = { cachePoint: { type: "default", ttl: "1h" } };

const messages: Message[] = [
  { role: "system", content: "Be brief." },
  { role: "user", content: "First question." },
  { role: "assistant", content: "First answer." },
  { role: "user", content: "Second question." }
];

function request(extra: Partial<ModelRequest> = {}): ModelRequest {
  return {
    agent: { id: "a", name: "A", instructions: "", model: "bedrock:x" } as ModelRequest["agent"],
    messages,
    tools: [tool],
    modalities: ["text"],
    ...extra
  };
}

const body = (req: ModelRequest, extra: Record<string, unknown> = {}) =>
  bedrockConverseBody(req, { providerId: "bedrock:x", traits: CLAUDE, promptCacheSupport: bedrockPromptCacheSupport(CLAUDE_ID), ...extra }) as Record<string, any>;

describe("Bedrock prompt caching: cachePoint blocks", () => {
  it("places a cachePoint after the system text, after the tools and at the end of the last message", () => {
    const sent = body(request({ promptCache: { breakpoints: ["system", "tools", "lastMessage"] } }));
    expect(sent.system).toEqual([{ text: "Be brief." }, POINT]);
    expect(sent.toolConfig.tools.at(-1)).toEqual(POINT);
    expect(sent.toolConfig.tools).toHaveLength(2);
    expect(sent.messages.at(-1)).toEqual({ role: "user", content: [{ text: "Second question." }, POINT] });
    expect(sent.messages[0]).toEqual({ role: "user", content: [{ text: "First question." }] });
  });

  it("places only the points the request names", () => {
    const tools = body(request({ promptCache: { breakpoints: ["tools"] } }));
    expect(tools.system).toEqual([{ text: "Be brief." }]);
    expect(tools.toolConfig.tools.at(-1)).toEqual(POINT);
    expect(tools.messages.at(-1).content).toEqual([{ text: "Second question." }]);
    const last = body(request({ promptCache: { breakpoints: ["lastMessage"] } }));
    expect(last.system).toEqual([{ text: "Be brief." }]);
    expect(last.toolConfig.tools).toHaveLength(1);
    expect(last.messages.at(-1).content.at(-1)).toEqual(POINT);
  });

  it("sends the ttl 1h on every point, and no ttl for 5m", () => {
    const all = { promptCache: { breakpoints: ["system", "tools", "lastMessage"] } } as const;
    const hour = body(request(all), { promptCacheTtl: "1h" });
    expect(hour.system.at(-1)).toEqual(POINT_1H);
    expect(hour.toolConfig.tools.at(-1)).toEqual(POINT_1H);
    expect(hour.messages.at(-1).content.at(-1)).toEqual(POINT_1H);
    const five = body(request(all), { promptCacheTtl: "5m" });
    expect(five.system.at(-1)).toEqual(POINT);
    expect(five.toolConfig.tools.at(-1)).toEqual(POINT);
    expect(five.messages.at(-1).content.at(-1)).toEqual(POINT);
  });

  it("marks by default without breakpoints and for a key alone, and sends no point for an empty list", () => {
    const all = JSON.stringify(body(request({ promptCache: { breakpoints: ["system", "tools", "lastMessage"] } })));
    expect(JSON.stringify(body(request()))).toBe(all);
    expect(JSON.stringify(body(request({ promptCache: { key: "k" } })))).toBe(all);
    expect(JSON.stringify(body(request({ promptCache: { breakpoints: [] } }), { promptCacheTtl: "1h" }))).not.toContain("cachePoint");
    expect(all).toContain("cachePoint");
  });

  it("marks a request that declares no tools without a tool point, and refuses an unknown breakpoint", () => {
    const sent = body(request({ tools: [], promptCache: { breakpoints: ["system", "tools", "lastMessage"] } }));
    expect(sent.toolConfig).toBeUndefined();
    expect(sent.system.at(-1)).toEqual(POINT);
    expect(sent.messages.at(-1).content.at(-1)).toEqual(POINT);
    expect(() => body(request({ promptCache: { breakpoints: ["everything"] as never } }))).toThrow(/promptCache\.breakpoints/);
  });

  it("puts no system point on a model that takes no system field", () => {
    const mistral = bedrockModelTraits("mistral.mistral-7b-instruct-v0:2");
    const sent = bodyWith(mistral, request({ promptCache: { breakpoints: ["system"] } }));
    expect(sent.system).toBeUndefined();
    expect(JSON.stringify(sent)).not.toContain("cachePoint");
  });

  it("honours an agent that turns prompt caching off", () => {
    const agent = { id: "a", name: "A", instructions: "", model: "bedrock:x", promptCaching: false } as unknown as ModelRequest["agent"];
    const sent = body(request({ agent, promptCache: { breakpoints: ["system", "tools", "lastMessage"] } }));
    expect(JSON.stringify(sent)).not.toContain("cachePoint");
  });
});

function bodyWith(traits: ReturnType<typeof bedrockModelTraits>, req: ModelRequest) {
  return bedrockConverseBody(req, { providerId: "bedrock:x", traits }) as Record<string, any>;
}

describe("Bedrock prompt caching: provider", () => {
  const reply = { json: { output: { message: { role: "assistant", content: [{ text: "ok" }] } }, stopReason: "end_turn", usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } } };
  const make = (fake: { fetch: typeof fetch }, options: Record<string, unknown> = {}) =>
    createBedrockProvider({ model: CLAUDE_ID, env: ENV, readFile: async () => undefined, fetch: fake.fetch, ...options });

  it("reports the cache write lifetime it was given, and five minutes otherwise on a caching model", () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [] });
    expect(make(fake).cacheWriteTtl).toBe("5m");
    expect(make(fake, { promptCacheTtl: "1h" }).cacheWriteTtl).toBe("1h");
    expect(make(fake, { promptCacheTtl: "5m" }).cacheWriteTtl).toBe("5m");
    expect(() => make(fake, { promptCacheTtl: "2h" })).toThrow(/promptCacheTtl must be "5m" or "1h"/);
  });

  it("sends the named points on the wire, the per-model default without a list, and none for an empty list", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [reply, reply, reply] });
    const provider = make(fake, { promptCacheTtl: "1h" });
    await provider.generate(request({ promptCache: { breakpoints: ["system", "lastMessage"] } }));
    await provider.generate(request({ promptCache: { breakpoints: [] } }));
    await provider.generate(request());
    const [marked, plain, byDefault] = fake.requests;
    expect(marked!.body.system).toEqual([{ text: "Be brief." }, POINT_1H]);
    expect(JSON.stringify(plain!.body)).not.toContain("cachePoint");
    expect(JSON.stringify(byDefault!.body).split("cachePoint").length - 1).toBe(3);
  });

  it("counts a cache point in a hard spend budget estimate", () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [] });
    const provider = make(fake);
    const plain = provider.hardBudget.estimateInputTokens(request({ promptCache: { breakpoints: [] } }));
    const marked = provider.hardBudget.estimateInputTokens(request({ promptCache: { breakpoints: ["system", "tools", "lastMessage"] } }));
    expect(marked).toBeGreaterThan(plain);
  });
});

describe("Bedrock prompt caching: usage", () => {
  const usageOf = (usage: Record<string, unknown>) => {
    const answer = new BedrockConverseAnswer(new Map());
    answer.acceptResponse({ output: { message: { role: "assistant", content: [{ text: "ok" }] } }, stopReason: "end_turn", usage });
    return answer.toResponse().usage;
  };

  it("reads cacheDetails into the cache usage breakdown, with the one-hour part apart", () => {
    expect(usageOf({
      inputTokens: 10, outputTokens: 5, totalTokens: 45, cacheReadInputTokens: 20, cacheWriteInputTokens: 10,
      cacheDetails: [{ ttl: "5m", inputTokens: 4 }, { ttl: "1h", inputTokens: 6 }]
    })).toEqual({
      inputTokens: 40, outputTokens: 5, totalTokens: 45,
      cacheReadInputTokens: 20, cacheWriteInputTokens: 10, cacheWrite1hInputTokens: 6
    });
  });

  it("reports cache reads and writes when no cacheDetails arrive, with no one-hour part", () => {
    expect(usageOf({ inputTokens: 10, outputTokens: 5, totalTokens: 45, cacheReadInputTokens: 20, cacheWriteInputTokens: 10 }))
      .toEqual({ inputTokens: 40, outputTokens: 5, totalTokens: 45, cacheReadInputTokens: 20, cacheWriteInputTokens: 10 });
  });

  it("ignores a malformed cacheDetails entry and never reports more one-hour tokens than were written", () => {
    expect(usageOf({
      inputTokens: 1, outputTokens: 1, totalTokens: 2, cacheWriteInputTokens: 3,
      cacheDetails: [{ ttl: "1h", inputTokens: 9 }, { ttl: "1h", inputTokens: -1 }, { ttl: 5 }, "x"]
    })).toMatchObject({ cacheWriteInputTokens: 3, cacheWrite1hInputTokens: 3 });
  });
});

describe("Bedrock prompt caching: named breakpoints on the merged default", () => {
  const LLAMA_ID = "meta.llama3-2-3b-instruct-v1:0";
  const PRICE: OmegaModelPrice = { inputPerMillionUsd: 3, outputPerMillionUsd: 15, cacheReadPerMillionUsd: 0.3, cacheWritePerMillionUsd: 3.75 };
  const usd = (value: number): number => value / 1_000_000;
  const points = (value: unknown): number => JSON.stringify(value).split("cachePoint").length - 1;
  const reply = (usage: Record<string, unknown> = { inputTokens: 5, outputTokens: 1, totalTokens: 6 }) =>
    ({ json: { output: { message: { role: "assistant", content: [{ text: "ok" }] } }, stopReason: "end_turn", usage } });
  const streamed = [
    { type: "messageStart", event: { role: "assistant" } },
    { type: "contentBlockDelta", event: { contentBlockIndex: 0, delta: { text: "ok" } } },
    { type: "contentBlockStop", event: { contentBlockIndex: 0 } },
    { type: "messageStop", event: { stopReason: "end_turn" } },
    { type: "metadata", event: { usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } } }
  ];
  const make = (fake: { fetch: typeof fetch }, options: Record<string, unknown> = {}) =>
    createBedrockProvider({ model: CLAUDE_ID, env: ENV, readFile: async () => undefined, fetch: fake.fetch, ...options });

  it("honours a named list on a caching model, also over a provider's promptCaching false", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [reply(), reply(), reply()] });
    const tools = await make(fake).generate(request({ promptCache: { breakpoints: ["tools"] } }));
    await make(fake, { promptCaching: false }).generate(request({ promptCache: { breakpoints: ["system"] } }));
    await make(fake, { promptCaching: false }).generate(request());
    const [onlyTools, onlySystem, off] = fake.requests;
    expect(points(onlyTools!.body)).toBe(1);
    expect((onlyTools!.body.toolConfig as { tools: unknown[] }).tools.at(-1)).toEqual(POINT);
    expect(onlySystem!.body.system).toEqual([{ text: "Be brief." }, POINT]);
    expect(points(onlySystem!.body)).toBe(1);
    expect(points(off!.body)).toBe(0);
    expect(tools).not.toHaveProperty("metadata");
  });

  it("notes a named list it cannot send on a model with no Bedrock prompt caching, in Converse and ConverseStream", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [reply(), reply(), { events: streamed }] });
    const llama = make(fake, { model: LLAMA_ID });
    const named = await llama.generate(request({ promptCache: { breakpoints: ["system", "lastMessage"] } }));
    const plain = await llama.generate(request());
    const events: unknown[] = [];
    for await (const event of llama.stream(request({ tools: [], promptCache: { breakpoints: ["lastMessage"] } }))) events.push(event);
    expect(fake.requests.map((sent) => points(sent.body))).toEqual([0, 0, 0]);
    expect(named.metadata).toEqual({ promptCacheSkipped: "model-without-prompt-caching" });
    expect(plain).not.toHaveProperty("metadata");
    const completed = events.at(-1) as { kind: string; response: { metadata?: unknown } };
    expect(completed.kind).toBe("model.stream.completed");
    expect(completed.response.metadata).toEqual({ promptCacheSkipped: "model-without-prompt-caching" });
  });

  it("a hard budget with default caching reserves every input token at the cache-write rate, and at the one-hour rate for 1h", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [] });
    for (const [options, rate] of [[{}, 3.75], [{ promptCacheTtl: "1h" }, 6]] as const) {
      const provider = make(fake, options);
      const ledger = createSpendBudgetLedger({ policy: { maxRunUsd: 1, priceTable: { [provider.id]: PRICE } } });
      const hold = await ledger.reserve(provider, request({ maxOutputTokens: 1 }));
      expect(hold.reservedSpend.usd).toBeCloseTo(usd(hold.estimate.inputTokens * rate + 15), 12);
    }
  });

  it("with promptCacheTtl 1h and no cacheDetails, reports every write as one-hour and a hard budget settles it at that rate", async () => {
    const usage = { inputTokens: 10, outputTokens: 1, totalTokens: 311, cacheWriteInputTokens: 300 };
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [reply(usage), reply(usage)] });
    const hourProvider = make(fake, { promptCacheTtl: "1h" });
    const hour = await hourProvider.generate(request());
    const five = await make(fake).generate(request());
    expect(hour.usage).toEqual({ inputTokens: 310, outputTokens: 1, totalTokens: 311, cacheWriteInputTokens: 300, cacheWrite1hInputTokens: 300 });
    expect(five.usage).toEqual({ inputTokens: 310, outputTokens: 1, totalTokens: 311, cacheWriteInputTokens: 300 });
    const ledger = createSpendBudgetLedger({ policy: { maxRunUsd: 1, priceTable: { [hourProvider.id]: PRICE } } });
    const hold = await ledger.reserve(hourProvider, request({ maxOutputTokens: 1 }));
    const settled = await ledger.settle(hold, "completed", hour.usage);
    expect(settled.chargedSpend.usd).toBeCloseTo(usd(10 * 3 + 300 * 6 + 1 * 15), 12);
  });
  const NOVA_ID = "amazon.nova-lite-v1:0";
  const noted = (points: string[]) => ({ promptCacheSkipped: { points, reason: "unsupported_on_model" } });

  it("notes a named tools point on Nova, in Converse and ConverseStream", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [reply(), { events: streamed }] });
    const nova = make(fake, { model: NOVA_ID });
    const response = await nova.generate(request({ promptCache: { breakpoints: ["system", "tools"] } }));
    const events: unknown[] = [];
    for await (const event of nova.stream(request({ promptCache: { breakpoints: ["system", "tools"] } }))) events.push(event);
    for (const sent of fake.requests) {
      expect((sent.body.system as unknown[]).at(-1)).toEqual(POINT);
      expect(points((sent.body.toolConfig as { tools: unknown[] }).tools)).toBe(0);
    }
    expect(response.metadata).toEqual(noted(["tools"]));
    const completed = events.at(-1) as { kind: string; response: { metadata?: unknown } };
    expect(completed.kind).toBe("model.stream.completed");
    expect(completed.response.metadata).toEqual(noted(["tools"]));
  });

  it("notes a named lastMessage point on Nova when the newest message holds tool results", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [reply()] });
    const response = await make(fake, { model: NOVA_ID }).generate(request({
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "First question." },
        { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "lookup", arguments: {} }] },
        { role: "tool", toolCallId: "t1", name: "lookup", content: "ok" }
      ],
      promptCache: { breakpoints: ["lastMessage"] }
    }));
    const sent = fake.requests[0]!.body.messages as { content: unknown[] }[];
    expect(points(sent.at(-1))).toBe(0);
    expect(response.metadata).toEqual(noted(["lastMessage"]));
  });

  it("adds no note for Nova default points, placed points, an agent opt-out or a Claude model", async () => {
    const fake = createBedrockConverseFake({ credentials: CREDENTIALS, replies: [reply(), reply(), reply(), reply()] });
    const defaults = await make(fake, { model: NOVA_ID, promptCaching: true }).generate(request());
    const placed = await make(fake, { model: NOVA_ID }).generate(request({ promptCache: { breakpoints: ["system", "lastMessage"] } }));
    const optOut = await make(fake, { model: NOVA_ID }).generate(request({
      agent: { id: "a", name: "A", instructions: "", model: "bedrock:x", promptCaching: false } as ModelRequest["agent"],
      promptCache: { breakpoints: ["tools"] }
    }));
    const claude = await make(fake).generate(request({ promptCache: { breakpoints: ["tools"] } }));
    for (const response of [defaults, placed, optOut, claude]) expect(response).not.toHaveProperty("metadata");
  });
});

describe("the pinned files of a chat on Bedrock", () => {
  const pin: Message = { role: "user", content: "Pinned context:\nline 1", metadata: { omegaContextPinned: true, omegaSyntheticTurn: "pinned-context" } };
  const [system, ...turns] = messages;
  const points = (sent: unknown): number => JSON.stringify(sent).split("cachePoint").length - 1;

  it("end with a cachePoint of their own in every turn", () => {
    const first = body(request({ messages: [system!, pin, turns[0]!] }));
    expect(first.messages[0].content).toEqual([{ text: pin.content }, POINT, { text: "First question." }, POINT]);
    const later = body(request({ messages: [system!, pin, ...turns] }), { promptCacheTtl: "1h" });
    expect(later.messages[0].content).toEqual([{ text: pin.content }, POINT_1H, { text: "First question." }]);
    expect([points(first), points(later)]).toEqual([4, 4]);
  });

  it("stand in front of all that changes: what the chat says for one turn goes with the question, not in the system prompt", () => {
    const note: Message = { role: "system", content: "Counters 7", metadata: { omegaTurnHint: true, omegaSyntheticTurn: "turn-context" } };
    const sent = body(request({ messages: [system!, pin, turns[0]!, turns[1]!, note, turns[2]!] }));
    expect(sent.system).toEqual([{ text: "Be brief." }, POINT]);
    expect(sent.messages.map(({ role }: { role: string }) => role)).toEqual(["user", "assistant", "user"]);
    expect(sent.messages[2].content).toEqual([{ text: "<system-reminder>\nCounters 7\n</system-reminder>" }, { text: "Second question." }, POINT]);
    // Without pinned files it stays where it was.
    expect(body(request({ messages: [system!, turns[0]!, turns[1]!, note, turns[2]!] })).system).toEqual([{ text: "Be brief.\n\nCounters 7" }, POINT]);
  });

  it("get one point when nothing follows them, and none when caching is off", () => {
    expect(body(request({ messages: [system!, pin] })).messages[0].content).toEqual([{ text: pin.content }, POINT]);
    expect(points(body(request({ messages: [system!, pin, ...turns], promptCache: { breakpoints: [] } })))).toBe(0);
  });
});

it("limits a one-shot call even when all provider cache points are enabled", () => {
  for (const promptCacheMode of ["system-only", "off"] as const) {
    const sent = body(request({ promptCacheMode }), { promptCaching: true });
    expect(JSON.stringify(sent.messages)).not.toContain("cachePoint");
    expect(JSON.stringify(sent.toolConfig)).not.toContain("cachePoint");
    expect(JSON.stringify(sent.system).includes("cachePoint")).toBe(promptCacheMode === "system-only");
  }
});
