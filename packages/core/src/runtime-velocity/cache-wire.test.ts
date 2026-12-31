import { describe, expect, it, vi } from "vitest";
import { AnthropicMessagesProvider, ProviderRegistry } from "../models.js";
import { ModelProviderHttpError } from "../model-provider-http-error.js";
import { OmegaRuntime } from "../runtime.js";
import { ToolRegistry } from "../tools.js";
import type {
  JsonObject,
  ModelProvider,
  ModelRequest,
  ModelUsage,
  ToolDefinition,
} from "../types.js";
import { cacheWriteTiers, withRequestedCacheTier } from "./cache-ttl-policy.js";

type Options = Partial<ConstructorParameters<typeof AnthropicMessagesProvider>[0]>;

function provider(usage: JsonObject, options: Options = {}, status = 200) {
  const sent: JsonObject[] = [];
  const instance = new AnthropicMessagesProvider({
    id: "anthropic",
    model: "claude-test",
    authMode: "apiKey",
    token: () => "test-key",
    contextManagement: false,
    serverTools: {},
    ...options,
    fetch: (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)) as JsonObject);
      const body = { id: "m", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn" };
      return new Response(JSON.stringify({ ...body, usage }), {
        status,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch,
  });
  return { instance, sent };
}

const tool = { name: "wait", description: "Wait.", inputSchema: { type: "object" } };
const request = {
  agent: { id: "a", name: "A", instructions: "Work.", model: "anthropic" },
  messages: [
    { role: "system", content: "Work." },
    { role: "user", content: "Go." },
  ],
  tools: [tool],
  modalities: ["text"],
} as unknown as ModelRequest;
const markers = (body: JsonObject | undefined): string[] =>
  [
    ...JSON.stringify(body).matchAll(/"cache_control":\{"type":"ephemeral"(?:,"ttl":"(\w+)")?\}/gu),
  ].map((match) => match[1] ?? "none");

describe("the lifetime of a cache write", () => {
  it.each([
    ["nothing said", {}, "5m"],
    ["a chat with a person", { expectedIdleMs: 900_000 }, "1h"],
    ["the caller's own choice", { promptCacheTtl: "1h" }, "1h"],
    [
      "the caller's choice over the expected gap",
      { promptCacheTtl: "5m", expectedIdleMs: 900_000 },
      "5m",
    ],
    ["another server", { baseUrl: "http://127.0.0.1:9", expectedIdleMs: 900_000 }, "none"],
  ] as const)("%s", async (_name, options, ttl) => {
    const { instance, sent } = provider({ input_tokens: 1 }, options);
    await instance.generate(request);
    expect(new Set(markers(sent[0]))).toEqual(new Set([ttl]));
  });
});

describe("the split of cache writes", () => {
  const written = { input_tokens: 5, cache_creation_input_tokens: 100 };
  const split = (fiveMinute: number, oneHour: number) => ({
    ...written,
    cache_creation: { ephemeral_5m_input_tokens: fiveMinute, ephemeral_1h_input_tokens: oneHour },
  });

  it.each([
    ["reported as one hour, although five minutes were asked for", "5m", split(0, 100), 100],
    ["reported as five minutes, although one hour was asked for", "1h", split(100, 0), 0],
    ["reported as both", "1h", split(40, 60), 60],
    ["not reported, one hour asked for", "1h", written, 100],
    ["not reported, five minutes asked for", "5m", written, undefined],
  ] as const)("%s", async (_name, promptCacheTtl, usage, oneHour) => {
    const { instance } = provider(usage, { promptCacheTtl });
    const reply = await instance.generate(request);
    expect(reply.usage?.cacheWriteInputTokens).toBe(100);
    expect(reply.usage?.cacheWrite1hInputTokens).toBe(oneHour);
  });

  it("stays unknown, never zero, when nothing says it", () => {
    expect(cacheWriteTiers({ cacheWriteInputTokens: 9 })).toEqual({});
    expect(cacheWriteTiers(undefined)).toEqual({});
    expect(cacheWriteTiers({ cacheWriteInputTokens: 9, cacheWrite1hInputTokens: 0 })).toEqual({
      fiveMinute: 9,
      oneHour: 0,
    });
    const usage: ModelUsage = { inputTokens: 3 };
    expect(withRequestedCacheTier(usage, "1h")).toBe(usage);
  });
});

describe("refreshPromptCache", () => {
  const read = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 900 };

  it("sends the same prefix and asks for no answer", async () => {
    const { instance, sent } = provider(read);
    await instance.generate(request);
    expect(await instance.refreshPromptCache(request)).toMatchObject({ cacheReadInputTokens: 900 });
    const [first, refresh] = sent as [JsonObject, JsonObject];
    expect(refresh).toMatchObject({ max_tokens: 0 });
    expect(refresh).not.toHaveProperty("stream");
    for (const key of ["system", "messages", "model", "thinking", "output_config"])
      expect(JSON.stringify(refresh[key]), key).toBe(JSON.stringify(first[key]));
  });

  it("does not try where the API or the server would refuse it", async () => {
    for (const options of [{ baseUrl: "http://127.0.0.1:9" }, { promptCacheTtl: false }] as const) {
      const { instance, sent } = provider(read, options);
      expect(await instance.refreshPromptCache(request)).toBeUndefined();
      expect(sent).toHaveLength(0);
    }
    const { instance } = provider(read, {}, 400);
    expect(await instance.refreshPromptCache(request)).toBeUndefined();
  });
});

describe("a run keeps its cache alive while a tool runs", () => {
  const run = async (promptCacheKeepAlive: boolean | undefined, toolMs: number, metadata = {}) => {
    const refresh = vi.fn(
      async (): Promise<ModelUsage> => ({
        inputTokens: 900,
        outputTokens: 0,
        cacheReadInputTokens: 900,
      }),
    );
    const calls = [{ id: "1", name: "wait", arguments: {} }];
    const replies = [{ content: "", toolCalls: calls }, { content: "Done." }];
    const model: ModelProvider = {
      id: "m",
      supports: ["text"],
      cacheWriteTtl: "5m",
      refreshPromptCache: refresh,
      generate: async () => ({
        ...replies.shift()!,
        metadata,
        usage: { inputTokens: 10, outputTokens: 1 },
      }),
    };
    const tools = new ToolRegistry().register({
      ...tool,
      execute: async () => {
        await new Promise((resolve) => setTimeout(resolve, toolMs));
        return { ok: true };
      },
    } as unknown as ToolDefinition);
    const runtime = new OmegaRuntime({ tools, providers: new ProviderRegistry().register(model) });
    const agent = { id: "a", name: "A", instructions: "Work.", model: "m", tools: ["wait"] };
    const keepAlive = promptCacheKeepAlive === true ? { intervalMs: 40, maxBeats: 2 } : undefined;
    const output = await runtime.run(
      agent,
      { input: "Go." },
      keepAlive === undefined ? {} : { promptCacheKeepAlive: keepAlive },
    );
    return { output, refresh };
  };

  it("counts every read in the usage of the run", async () => {
    const { output, refresh } = await run(true, 400);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(output.usage).toMatchObject({ inputTokens: 20 + 1_800, cacheReadInputTokens: 1_800 });
    expect(output.metadata?.promptCacheKeepAlive).toMatchObject({ reads: 2 });
  });

  it("reads nothing for a short tool, when another provider answered, or when the run did not ask", async () => {
    expect((await run(true, 0)).refresh).not.toHaveBeenCalled();
    expect((await run(true, 200, { fallbackTo: "n" })).refresh).not.toHaveBeenCalled();
    const { output, refresh } = await run(undefined, 200);
    expect(refresh).not.toHaveBeenCalled();
    expect(output.metadata).not.toHaveProperty("promptCacheKeepAlive");
  });
});

describe("a request that a 262,144-token window refuses", () => {
  const refusal = () =>
    new ModelProviderHttpError(
      "This model's maximum context length is 262144 tokens. However, you requested 270000 tokens.",
      400,
    );
  const run = async (refusals: number) => {
    const sizes: number[] = [];
    let turn = 0;
    const model: ModelProvider = {
      id: "m",
      supports: ["text"],
      generate: async ({ messages }) => {
        sizes.push(JSON.stringify(messages).length);
        if (turn === 6 && sizes.length <= 7 - 1 + refusals) throw refusal();
        turn += 1;
        return turn > 6
          ? { content: "Done." }
          : { content: "", toolCalls: [{ id: `c${turn}`, name: "dump", arguments: { turn } }] };
      },
    };
    const tools = new ToolRegistry().register({
      name: "dump",
      description: "Print a lot.",
      inputSchema: { type: "object" },
      execute: async () => "x".repeat(190_000),
    } as unknown as ToolDefinition);
    const providers = new ProviderRegistry().register(model);
    const runtime = new OmegaRuntime({ maxTurns: 40, modelRetry: false, tools, providers });
    const agent = { id: "a", name: "A", instructions: "Work.", model: "m", tools: ["dump"] };
    const output = await runtime.run(agent, { input: "Go." }).catch((error: unknown) => error);
    return { output, sizes };
  };

  it("is cut and sent once more", async () => {
    const { output, sizes } = await run(1);
    expect(output).toMatchObject({ content: "Done." });
    expect(sizes).toHaveLength(8);
    expect(sizes.at(-1)).toBeLessThan(sizes.at(-2)!);
  });

  it("does not go on for ever when the provider keeps refusing", async () => {
    const { output, sizes } = await run(Number.POSITIVE_INFINITY);
    expect(output).toBeInstanceOf(Error);
    expect(sizes.length).toBeLessThan(12);
  });
});
