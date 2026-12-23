/**
 * The cached part of a prompt in the managed records: what a provider reports as read from or written to its
 * prompt cache reaches the usage record (no hard budget) and the settlement (hard budget) beside the input
 * count it is part of. The providers are the real ones over a scripted `fetch`; the runs are the real executor.
 */
import { describe, expect, it } from "vitest";

import {
  createBedrockConverseFake,
  type FakeReply,
} from "../../../../test/bedrock-converse-fake.js";
import { createBedrockProvider } from "../../../bedrock-provider.js";
import {
  AnthropicMessagesProvider,
  ChatCompletionsCompatibleProvider,
  StructuredResponsesProvider,
} from "../../../models.js";
import {
  createRunCappedModelProvider,
  createSpendBudgetedModelProvider,
  createSpendBudgetLedger,
  type OmegaSpendAttemptSettlement,
} from "../../../spend-budget.js";
import {
  InMemoryModelResponseCache,
  withModelResponseCache,
} from "../../../model-response-cache.js";
import { withTextToolCalling } from "../../../react-text-tools.js";
import { cachedInputUsage } from "../../../spend-usage.js";
import { context } from "../../../subagent-model-round5.fixture.js";
import type {
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelUsage,
  ToolDefinition,
} from "../../../types.js";
import { createVertexGeminiStreamingProvider } from "../../../vertex-gemini-stream.js";
import {
  managedModelUsageComponentTotal,
  type ManagedModelSpendReservation,
  type ManagedModelSpendSettlement,
  type ManagedModelUsageRecord,
  type ManagedTaskExecutionContext,
} from "../types.js";
import { createAgentLoopExecutor, type AgentLoopExecutorOptions } from "./executor.js";

const PRICE = {
  inputPerMillionUsd: 4,
  outputPerMillionUsd: 8,
  cacheReadPerMillionUsd: 1,
  cacheWritePerMillionUsd: 5,
  cacheWrite1hPerMillionUsd: 6,
};
const CACHE_FIELDS = [
  "cacheReadInputTokens",
  "cacheWriteInputTokens",
  "cacheWrite1hInputTokens",
] as const;
const tokens = { inputTokens: 100, outputTokens: 5, totalTokens: 105 };

/** Run one task and keep every record the host is asked to store. */
async function drive(
  provider: ModelProvider,
  reserved: boolean,
  options: Partial<AgentLoopExecutorOptions> = {},
) {
  const base = await context();
  const usages: ManagedModelUsageRecord[] = [];
  const reservations: ManagedModelSpendReservation[] = [];
  const settlements: ManagedModelSpendSettlement[] = [];
  const ctx: ManagedTaskExecutionContext = {
    ...base,
    ...(reserved
      ? {
          spec: {
            ...base.spec,
            budget: { perTask: { maxTokens: 1_000_000, maxCostUsd: 100, maxWallMs: 60_000 } },
          },
        }
      : {}),
    recordModelUsage: async (usage) => {
      usages.push(usage);
      return "created";
    },
    reserveModelSpend: async (reservation) => {
      reservations.push(reservation);
      return "created";
    },
    settleModelSpend: async (settlement) => {
      settlements.push(settlement);
      return "created";
    },
  };
  const priced = [provider, ...(options.fallbackProviders ?? [])].map(
    ({ id }) => [id, PRICE] as const,
  );
  const outcome = await createAgentLoopExecutor({
    provider,
    buildTools: () => [],
    modelPriceTable: Object.fromEntries(priced),
    ...options,
  }).executeTask(ctx);
  return {
    failure: outcome.kind === "failed" ? outcome.result.failureReason : undefined,
    usages,
    reservations,
    settlements,
  };
}

/** Only `generate`, so the run takes the route that is not streamed. */
function withoutStream(provider: ModelProvider): ModelProvider {
  return Object.defineProperty(provider, "stream", { value: undefined });
}

const sse = (events: readonly object[], done = true): Response =>
  new Response(
    `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")}${done ? "data: [DONE]\n\n" : ""}`,
    { headers: { "content-type": "text/event-stream" } },
  );
const isStreamed = (init: RequestInit | undefined): boolean =>
  (JSON.parse(String(init?.body)) as { stream?: boolean }).stream === true;

const BEDROCK_KEYS = {
  accessKeyId: "AKIDEXAMPLE",
  secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY",
};

/** Each family with the usage its own wire carries: once with cached tokens, once without. */
const FAMILIES: Record<
  string,
  {
    make: (usage: object, streamed: boolean, options?: object) => ModelProvider;
    cached: object;
    plain: object;
    expected: object;
  }
> = {
  "chat completions": {
    make: (usage, _streamed, options) =>
      new ChatCompletionsCompatibleProvider({
        id: "chat",
        model: "m",
        baseUrl: "https://example.test/v1",
        apiKey: "k",
        fetch: async (_url, init) =>
          isStreamed(init)
            ? sse([
                {
                  id: "c",
                  choices: [
                    {
                      index: 0,
                      delta: { role: "assistant", content: "Done." },
                      finish_reason: "stop",
                    },
                  ],
                },
                { id: "c", choices: [], usage },
              ])
            : Response.json({
                id: "c",
                choices: [
                  {
                    index: 0,
                    finish_reason: "stop",
                    message: { role: "assistant", content: "Done." },
                  },
                ],
                usage,
              }),
        ...options,
      }),
    cached: {
      prompt_tokens: 100,
      completion_tokens: 5,
      total_tokens: 105,
      prompt_tokens_details: { cached_tokens: 60, cache_write_tokens: 30 },
    },
    plain: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
    expected: { cacheReadInputTokens: 60, cacheWriteInputTokens: 30 },
  },
  responses: {
    make: (usage, _streamed, options) =>
      new StructuredResponsesProvider({
        id: "responses",
        model: "m",
        baseUrl: "https://example.test/v1",
        apiKey: "k",
        fetch: async (_url, init) =>
          isStreamed(init)
            ? sse([
                {
                  type: "response.output_text.delta",
                  output_index: 0,
                  content_index: 0,
                  delta: "Done.",
                },
                { type: "response.completed", response: { id: "r", status: "completed", usage } },
              ])
            : Response.json({ id: "r", output_text: "Done.", output: [], usage }),
        ...options,
      }),
    cached: {
      input_tokens: 100,
      output_tokens: 5,
      total_tokens: 105,
      input_tokens_details: { cached_tokens: 60 },
    },
    plain: { input_tokens: 100, output_tokens: 5, total_tokens: 105 },
    expected: { cacheReadInputTokens: 60 },
  },
  // Anthropic and Bedrock count their cached tokens beside the input: 10 + 60 + 30 is the input of 100.
  "anthropic messages": {
    make: (usage, _streamed, options) =>
      new AnthropicMessagesProvider({
        id: "anthropic",
        model: "claude-test",
        authMode: "apiKey",
        token: () => "k",
        contextManagement: false,
        serverTools: {},
        fetch: (async (_url: string, init: RequestInit) =>
          isStreamed(init)
            ? sse(
                [
                  {
                    type: "message_start",
                    message: {
                      id: "m",
                      model: "claude-test",
                      usage: { ...usage, output_tokens: 0 },
                    },
                  },
                  {
                    type: "content_block_start",
                    index: 0,
                    content_block: { type: "text", text: "" },
                  },
                  {
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: "Done." },
                  },
                  { type: "content_block_stop", index: 0 },
                  {
                    type: "message_delta",
                    delta: { stop_reason: "end_turn" },
                    usage: { output_tokens: 5 },
                  },
                  { type: "message_stop" },
                ],
                false,
              )
            : Response.json({
                id: "m",
                model: "claude-test",
                stop_reason: "end_turn",
                content: [{ type: "text", text: "Done." }],
                usage,
              })) as unknown as typeof fetch,
        ...options,
      }),
    cached: {
      input_tokens: 10,
      output_tokens: 5,
      cache_read_input_tokens: 60,
      cache_creation_input_tokens: 30,
      cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 },
    },
    plain: { input_tokens: 100, output_tokens: 5 },
    expected: { cacheReadInputTokens: 60, cacheWriteInputTokens: 30, cacheWrite1hInputTokens: 20 },
  },
  "vertex gemini": {
    make: (usageMetadata) =>
      createVertexGeminiStreamingProvider({
        serviceAccount: {
          client_email: "svc@example.test",
          private_key: "unused",
          token_uri: "https://oauth2.test/token",
        },
        project: "p",
        location: "global",
        model: "gemini-test",
        tokenSource: async () => "token",
        fetch: (async (url: string | URL | Request) => {
          const answer = {
            candidates: [
              { content: { role: "model", parts: [{ text: "Done." }] }, finishReason: "STOP" },
            ],
            usageMetadata,
          };
          return String(url).includes("streamGenerateContent")
            ? sse([answer], false)
            : Response.json(answer);
        }) as typeof fetch,
      }),
    cached: {
      promptTokenCount: 100,
      cachedContentTokenCount: 60,
      candidatesTokenCount: 5,
      totalTokenCount: 105,
    },
    plain: { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105 },
    expected: { cacheReadInputTokens: 60 },
  },
  bedrock: {
    make: (usage, streamed) => {
      const reply: FakeReply = streamed
        ? {
            events: [
              { type: "messageStart", event: { role: "assistant" } },
              {
                type: "contentBlockDelta",
                event: { contentBlockIndex: 0, delta: { text: "Done." } },
              },
              { type: "contentBlockStop", event: { contentBlockIndex: 0 } },
              { type: "messageStop", event: { stopReason: "end_turn" } },
              { type: "metadata", event: { usage: usage as Record<string, unknown> } },
            ],
          }
        : {
            json: {
              output: { message: { role: "assistant", content: [{ text: "Done." }] } },
              stopReason: "end_turn",
              usage,
            },
          };
      return createBedrockProvider({
        model: "anthropic.claude-sonnet-4-5-20250929-v1:0",
        readFile: async () => undefined,
        env: {
          AWS_ACCESS_KEY_ID: BEDROCK_KEYS.accessKeyId,
          AWS_SECRET_ACCESS_KEY: BEDROCK_KEYS.secretAccessKey,
          AWS_REGION: "us-east-1",
        },
        fetch: createBedrockConverseFake({ credentials: BEDROCK_KEYS, replies: [reply] }).fetch,
      });
    },
    cached: {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 105,
      cacheReadInputTokens: 60,
      cacheWriteInputTokens: 30,
      cacheDetails: [
        { ttl: "5m", inputTokens: 10 },
        { ttl: "1h", inputTokens: 20 },
      ],
    },
    plain: { inputTokens: 100, outputTokens: 5, totalTokens: 105 },
    expected: { cacheReadInputTokens: 60, cacheWriteInputTokens: 30, cacheWrite1hInputTokens: 20 },
  },
};

describe("managed records carry the cached input tokens each provider family reports", () => {
  for (const [family, { make, cached, plain, expected }] of Object.entries(FAMILIES)) {
    it.each([
      ["streamed", true],
      ["not streamed", false],
    ] as const)(
      `${family}, %s: in the usage record and in the settlement, and absent when not reported`,
      async (_label, streamed) => {
        const provider = (usage: object): ModelProvider =>
          streamed ? make(usage, true) : withoutStream(make(usage, false));
        expect(typeof provider(plain).stream).toBe(streamed ? "function" : "undefined");

        const unreserved = await drive(provider(cached), false);
        expect(unreserved.failure).toBeUndefined();
        expect(unreserved.usages).toEqual([
          expect.objectContaining({
            accountingStatus: "reported",
            inputTokens: 100,
            totalTokens: 105,
            ...expected,
          }),
        ]);
        expect(managedModelUsageComponentTotal(unreserved.usages[0]!)).toBe(105);

        const reserved = await drive(provider(cached), true);
        expect(reserved.failure).toBeUndefined();
        expect(reserved.usages).toEqual([]);
        expect(reserved.settlements).toEqual([
          expect.objectContaining({
            outcome: "completed",
            inputTokens: 100,
            outputTokens: 5,
            totalTokens: 105,
            conservative: false,
            ...expected,
          }),
        ]);

        for (const record of [
          (await drive(provider(plain), false)).usages[0]!,
          (await drive(provider(plain), true)).settlements[0]!,
        ]) {
          expect(record).toMatchObject({ inputTokens: 100, totalTokens: 105 });
          for (const field of CACHE_FIELDS) expect(record).not.toHaveProperty(field);
        }
        for (const field of CACHE_FIELDS.filter((name) => !(name in expected))) {
          expect(unreserved.usages[0]).not.toHaveProperty(field);
          expect(reserved.settlements[0]).not.toHaveProperty(field);
        }
      },
    );
  }
});

describe("a built-in provider whose answer reports more cached tokens than input", () => {
  const chat = (details: object, extra: object = {}): object => ({
    prompt_tokens: 100,
    completion_tokens: 5,
    total_tokens: 105,
    prompt_tokens_details: details,
    ...extra,
  });
  const responses = { input_tokens: 100, output_tokens: 5, total_tokens: 105 };
  const vertex = { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105 };
  const openRouter = { baseUrl: "https://openrouter.ai/api/v1" };
  // The settled cost caps the counts at the input, dearest first: 100 read at 1, or 30 read at 1 and 70 written at 5.
  const allRead = (100 + 40) / 1_000_000;
  const readAndWritten = (30 + 350 + 40) / 1_000_000;

  it.each([
    ["chat completions", "read", chat({ cached_tokens: 140 }), allRead, {}],
    [
      "chat completions",
      "read and written",
      chat({ cached_tokens: 30, cache_write_tokens: 80 }),
      readAndWritten,
      {},
    ],
    [
      "chat completions",
      "read, with a reported cost",
      chat({ cached_tokens: 140 }, { cost: 0.000001 }),
      allRead,
      openRouter,
    ],
    [
      "responses",
      "read",
      { ...responses, input_tokens_details: { cached_tokens: 140 } },
      allRead,
      {},
    ],
    ["vertex gemini", "read", { ...vertex, cachedContentTokenCount: 140 }, allRead, {}],
  ] as const)(
    "%s, %s: the records leave the fields out, and the settled cost stays",
    async (family, _label, usage, costUsd, options) => {
      const { make } = FAMILIES[family]!;
      for (const provider of [
        () => make(usage, true, options),
        () => withoutStream(make(usage, false, options)),
      ]) {
        const unreserved = await drive(provider(), false);
        const reserved = await drive(provider(), true);
        expect([unreserved.failure, reserved.failure]).toEqual([undefined, undefined]);
        expect(unreserved.usages).toEqual([expect.objectContaining(tokens)]);
        expect(reserved.settlements).toEqual([
          expect.objectContaining({ outcome: "completed", conservative: false, ...tokens }),
        ]);
        expect(reserved.settlements[0]!.costUsd).toBeCloseTo(costUsd, 12);
        for (const field of CACHE_FIELDS) {
          expect(unreserved.usages[0]).not.toHaveProperty(field);
          expect(reserved.settlements[0]).not.toHaveProperty(field);
        }
      }
    },
  );

  it.each([
    ["chat completions", chat({ cached_tokens: 100 })],
    ["responses", { ...responses, input_tokens_details: { cached_tokens: 100 } }],
    ["vertex gemini", { ...vertex, cachedContentTokenCount: 100 }],
  ] as const)("%s: a prompt that is cached as a whole keeps its count", async (family, usage) => {
    const provider = (): ModelProvider => FAMILIES[family]!.make(usage, true);
    const all = { inputTokens: 100, cacheReadInputTokens: 100 };
    expect((await drive(provider(), false)).usages[0]).toMatchObject(all);
    expect((await drive(provider(), true)).settlements[0]).toMatchObject(all);
  });

  it("holds for a Responses answer whose rounds are added up", async () => {
    // The API calls remote MCP servers on its own, so such a provider has no hard budget to settle.
    const make = (cached_tokens: number): ModelProvider =>
      withoutStream(
        FAMILIES.responses!.make({ ...responses, input_tokens_details: { cached_tokens } }, false, {
          mcpServers: [{ label: "docs", url: "https://mcp.example.test" }],
        }),
      );
    expect((await drive(make(60), false)).usages[0]).toMatchObject({ cacheReadInputTokens: 60 });
    const over = await drive(make(140), false);
    expect(over.failure).toBeUndefined();
    expect(over.usages).toEqual([expect.objectContaining(tokens)]);
    expect(over.usages[0]).not.toHaveProperty("cacheReadInputTokens");
  });

  it("holds for an Anthropic answer whose compaction passes are added up", async () => {
    const make = (cached_tokens: number): ModelProvider =>
      withoutStream(
        FAMILIES["anthropic messages"]!.make(
          {
            input_tokens: 100,
            output_tokens: 5,
            input_tokens_details: { cached_tokens },
            iterations: [{ type: "compaction", input_tokens: 40, output_tokens: 1 }],
          },
          false,
          { betas: ["compact-2026-01-12"] },
        ),
      );
    const fitting = await drive(make(60), false);
    expect(fitting.usages[0]).toMatchObject({ inputTokens: 140, cacheReadInputTokens: 60 });
    const over = await drive(make(130), false);
    expect(over.failure).toBeUndefined();
    expect(over.usages[0]).toMatchObject({ inputTokens: 140 });
    expect(over.usages[0]).not.toHaveProperty("cacheReadInputTokens");
  });

  describe("behind a wrapper that builds the usage again", () => {
    const ledger = () =>
      createSpendBudgetLedger({ policy: { maxRunUsd: 1, priceTable: { chat: PRICE } } });

    it.each([
      [
        "createSpendBudgetedModelProvider",
        (provider: ModelProvider) => createSpendBudgetedModelProvider(provider, ledger()),
      ],
      [
        "createRunCappedModelProvider",
        (provider: ModelProvider) => createRunCappedModelProvider(provider, ledger()),
      ],
    ] as const)("%s, streamed and not", async (_name, wrap) => {
      for (const streamed of [true, false]) {
        const record = async (cached_tokens: number) => {
          const provider = FAMILIES["chat completions"]!.make(chat({ cached_tokens }), streamed);
          const run = await drive(wrap(streamed ? provider : withoutStream(provider)), false);
          expect(run.failure).toBeUndefined();
          return run.usages[0]!;
        };
        expect(await record(60)).toMatchObject({ ...tokens, cacheReadInputTokens: 60 });
        const over = await record(140);
        expect(over).toMatchObject(tokens);
        expect(over.costUsd).toBeCloseTo(allRead, 12);
        expect(over).not.toHaveProperty("cacheReadInputTokens");
      }
    });

    it("withModelResponseCache, on the first answer and on a hit", async () => {
      const records = async (cached_tokens: number) => {
        let calls = 0;
        const inner = FAMILIES["chat completions"]!.make(chat({ cached_tokens }), false);
        const cached = withModelResponseCache(
          {
            id: inner.id,
            supports: inner.supports,
            generate: (request) => {
              calls++;
              return inner.generate(request);
            },
          },
          new InMemoryModelResponseCache(),
        );
        // Two runs differ in their ids, so the second request is answered from the first one's entry by hand.
        let first: ModelRequest | undefined;
        const provider: ModelProvider = {
          id: cached.id,
          supports: cached.supports,
          generate: (request) => cached.generate((first ??= request)),
        };
        const usages = [
          ...(await drive(provider, false)).usages,
          ...(await drive(provider, false)).usages,
        ];
        expect([calls, usages.length]).toEqual([1, 2]);
        return usages;
      };
      for (const record of await records(60))
        expect(record).toMatchObject({ cacheReadInputTokens: 60 });
      for (const record of await records(140)) {
        expect(record).toMatchObject(tokens);
        expect(record).not.toHaveProperty("cacheReadInputTokens");
      }
    });

    it("withTextToolCalling, when a reply is asked for again", async () => {
      const tool: ToolDefinition = {
        name: "look",
        description: "Look.",
        inputSchema: { type: "object", properties: {} },
        execute: async () => ({}),
      };
      const twice = (...reads: readonly [number, number]): ModelProvider => {
        let call = 0;
        return withTextToolCalling(
          FAMILIES["chat completions"]!.make({}, false, {
            fetch: async () => {
              const content = call === 0 ? "Not in the format." : "Final Answer: Done.";
              const usage = chat({ cached_tokens: reads[call++]! });
              const message = { role: "assistant", content };
              return Response.json({
                id: "c",
                choices: [{ index: 0, finish_reason: "stop", message }],
                usage,
              });
            },
          }),
          { onlyWhenNoNativeTools: false },
        );
      };
      // The managed records have one entry for each request the wrapper sent.
      const { failure, usages } = await drive(twice(140, 60), false, { buildTools: () => [tool] });
      expect(failure).toBeUndefined();
      expect(usages.map(({ cacheReadInputTokens }) => cacheReadInputTokens)).toEqual([
        undefined,
        60,
      ]);
      // The answer's own usage is the sum of both.
      const summed = async (...reads: readonly [number, number]) => {
        const { usage } = await twice(...reads).generate({
          agent: { id: "a", name: "a", instructions: "", model: "chat" },
          messages: [{ role: "user", content: "Look." }],
          tools: [tool],
          modalities: ["text"],
        });
        expect(usage).toMatchObject({ inputTokens: 200, outputTokens: 10 });
        return cachedInputUsage(usage, 200);
      };
      expect(await summed(60, 60)).toEqual({ cacheReadInputTokens: 120 });
      expect(await summed(140, 60)).toBeUndefined();
      expect(await summed(60, 140)).toBeUndefined();
    });
  });
});

/** A provider the caller wrote: its usage reaches the executor as it is. */
function scripted(id: string, ...steps: Array<ModelUsage | Error>): ModelProvider {
  let call = 0;
  return {
    id,
    supports: ["text"],
    honorsMaxOutputTokens: true,
    billing: "paid",
    hardBudget: { estimateInputTokens: () => 200 },
    async generate(): Promise<ModelResponse> {
      const step = steps[Math.min(call++, steps.length - 1)]!;
      if (step instanceof Error) throw step;
      return { content: "Done.", usage: step };
    },
  };
}
const unavailable = (): Error =>
  Object.assign(new Error("upstream 503"), { status: 503, replaySafe: true });

describe("a cache report that does not fit the input", () => {
  it.each([
    ["more read than input", { cacheReadInputTokens: 101 }],
    ["more read and written than input", { cacheReadInputTokens: 60, cacheWriteInputTokens: 41 }],
    ["a negative count", { cacheReadInputTokens: -1, cacheWriteInputTokens: 10 }],
    ["a count that is not whole", { cacheReadInputTokens: 0.5 }],
    ["a count that is not safe", { cacheReadInputTokens: 2 ** 60 }],
    [
      "a count that is not a number",
      {
        cacheReadInputTokens: null as unknown as number,
        cacheWriteInputTokens: "9" as unknown as number,
      },
    ],
    [
      "more one-hour writes than writes",
      { cacheWriteInputTokens: 10, cacheWrite1hInputTokens: 11 },
    ],
    ["one-hour writes without writes", { cacheWrite1hInputTokens: 11 }],
  ] satisfies Array<[string, ModelUsage]>)(
    "%s: the fields are left out and the call completes",
    async (_label, cache) => {
      const unreserved = await drive(scripted("custom", { ...tokens, ...cache }), false);
      const reserved = await drive(scripted("custom", { ...tokens, ...cache }), true);
      expect([unreserved.failure, reserved.failure]).toEqual([undefined, undefined]);
      expect(unreserved.usages[0]).toMatchObject({ accountingStatus: "reported", ...tokens });
      expect(reserved.settlements[0]).toMatchObject({ outcome: "completed", ...tokens });
      for (const field of CACHE_FIELDS) {
        expect(unreserved.usages[0]).not.toHaveProperty(field);
        expect(reserved.settlements[0]).not.toHaveProperty(field);
      }
    },
  );

  it("a count equal to the input is kept, and a reported zero is left out", async () => {
    const all = { ...tokens, cacheReadInputTokens: 100 };
    const usage = { ...all, cacheWriteInputTokens: 0, cacheWrite1hInputTokens: 0 };
    for (const record of [
      (await drive(scripted("custom", usage), false)).usages[0]!,
      (await drive(scripted("custom", usage), true)).settlements[0]!,
    ]) {
      expect(record).toMatchObject(all);
      expect(record).not.toHaveProperty("cacheWriteInputTokens");
      expect(record).not.toHaveProperty("cacheWrite1hInputTokens");
    }
  });

  it("a cache count beside no input count is left out", async () => {
    const partial = { totalTokens: 105, cacheReadInputTokens: 60 };
    const { usages } = await drive(scripted("custom", partial), false);
    expect(usages[0]).toMatchObject({ totalTokens: 105 });
    expect(usages[0]).not.toHaveProperty("inputTokens");
    expect(usages[0]).not.toHaveProperty("cacheReadInputTokens");
  });
});

describe("retries and a fallback keep each attempt's own cache counts", () => {
  const cached = { ...tokens, cacheReadInputTokens: 60 };

  it("the settlement of a failed attempt has none; the attempt that answered has its own", async () => {
    const retried = await drive(scripted("custom", unavailable(), cached), true);
    expect(retried.failure).toBeUndefined();
    expect(retried.settlements).toHaveLength(2);
    expect(retried.settlements[0]!.outcome).not.toBe("completed");
    expect(retried.settlements[0]).not.toHaveProperty("cacheReadInputTokens");
    expect(retried.settlements[1]).toMatchObject({
      outcome: "completed",
      cacheReadInputTokens: 60,
    });
  }, 30_000);

  it("the fallback that served the call is recorded with its counts, with and without a budget", async () => {
    const options = { fallbackProviders: [scripted("second", cached)] };
    const unreserved = await drive(scripted("first", unavailable()), false, options);
    expect(unreserved.usages).toEqual([
      expect.objectContaining({ providerId: "second", cacheReadInputTokens: 60 }),
    ]);
    const reserved = await drive(scripted("first", unavailable()), true, options);
    expect(reserved.settlements.at(-1)).toMatchObject({
      providerId: "second",
      outcome: "completed",
      cacheReadInputTokens: 60,
    });
    expect(
      reserved.settlements
        .slice(0, -1)
        .every((settlement) => !("cacheReadInputTokens" in settlement)),
    ).toBe(true);
  }, 60_000);
});

describe("records without cached tokens", () => {
  it.each([
    ["streamed", true],
    ["not streamed", false],
  ] as const)(
    "Bedrock, %s: reported zeros give the same record as no cache report",
    async (_label, streamed) => {
      const { make, plain } = FAMILIES.bedrock!;
      const zeros = { ...plain, cacheReadInputTokens: 0, cacheWriteInputTokens: 0 };
      const provider = (usage: object): ModelProvider =>
        streamed ? make(usage, true) : withoutStream(make(usage, false));
      for (const reserved of [false, true]) {
        const [without, withZeros] = [
          await drive(provider(plain), reserved),
          await drive(provider(zeros), reserved),
        ].map(({ usages, settlements }) => {
          const [record] = [...usages, ...settlements];
          return JSON.stringify({ ...record, usageId: "id", reservationId: "id" });
        });
        expect(withZeros).toBe(without);
      }
    },
  );

  it("serialize to the bytes they had before the fields existed", async () => {
    const usage = (await drive(scripted("custom", tokens), false)).usages[0]!;
    expect(JSON.stringify(usage)).toBe(
      `{"usageId":"${usage.usageId}","providerId":"custom","accountingStatus":"reported","inputTokens":100,"outputTokens":5,"totalTokens":105}`,
    );
    const settlement = (await drive(scripted("custom", tokens), true)).settlements[0]!;
    expect(JSON.stringify(settlement)).toBe(
      `{"reservationId":"${settlement.reservationId}","providerId":"custom","outcome":"completed","inputTokens":100,"outputTokens":5,"totalTokens":105,"costUsd":${settlement.costUsd},"conservative":false}`,
    );
  });

  it("a journal line written before the fields existed reads back unchanged and still adds up", () => {
    const line =
      '{"usageId":"model-attempt_1","providerId":"custom","accountingStatus":"reported","inputTokens":100,"outputTokens":5,"totalTokens":105}';
    const old = JSON.parse(line) as ManagedModelUsageRecord;
    expect(managedModelUsageComponentTotal(old)).toBe(old.totalTokens);
    expect(JSON.stringify(old)).toBe(line);
  });
});

describe("the settled charge", () => {
  it("is the ledger's own price of the same counts: every cached token at its own rate, once", async () => {
    const settlement = (
      await drive(
        scripted("custom", {
          ...tokens,
          cacheReadInputTokens: 60,
          cacheWriteInputTokens: 30,
          cacheWrite1hInputTokens: 20,
        }),
        true,
      )
    ).settlements[0]!;
    // 10 plain at 4, 60 read at 1, 10 written at 5, 20 written for an hour at 6 and 5 out at 8.
    expect(settlement.costUsd).toBeCloseTo((40 + 60 + 50 + 120 + 40) / 1_000_000, 12);
  });

  it("the ledger hands the counts to onSettle beside the charged usage, which keeps its shape", async () => {
    const settled: OmegaSpendAttemptSettlement[] = [];
    const ledger = createSpendBudgetLedger({
      policy: { maxRunUsd: 1, priceTable: { custom: PRICE } },
      onSettle: (settlement) => {
        settled.push(settlement);
      },
    });
    const provider = scripted("custom", tokens);
    const request = {
      agent: { id: "a", name: "a", instructions: "", model: "custom" },
      messages: [],
      tools: [],
      modalities: ["text" as const],
      maxOutputTokens: 5,
    };
    await ledger.settle(await ledger.reserve(provider, request), "completed", {
      ...tokens,
      cacheReadInputTokens: 60,
    });
    await ledger.settle(await ledger.reserve(provider, request), "completed", tokens);
    expect(settled.map(({ chargedUsage }) => chargedUsage)).toEqual([tokens, tokens]);
    expect(settled[0]!.cachedInput).toEqual({ cacheReadInputTokens: 60 });
    expect(settled[1]).not.toHaveProperty("cachedInput");

    // An attempt that did not complete is charged its reservation, so the counts are no part of that.
    await ledger.settle(await ledger.reserve(provider, request), "failed", {
      ...tokens,
      cacheReadInputTokens: 60,
    });
    expect(settled[2]).toMatchObject({ outcome: "failed", conservative: true });
    expect(settled[2]).not.toHaveProperty("cachedInput");
  });
});
