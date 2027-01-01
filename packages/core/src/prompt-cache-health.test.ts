import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicMessagesProvider, normalizeModelUsage, ProviderRegistry } from "./models.js";
import { promptCacheHealth, sessionCacheTtl } from "./prompt-cache.js";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ModelRequest } from "./types.js";

const agent: AgentSpec = { id: "a", name: "A", instructions: "Answer.", model: "test" };
const request: ModelRequest = {
  agent,
  messages: [{ role: "user", content: "private" }],
  tools: [],
  modalities: ["text"],
};
const provider: ModelProvider = {
  id: "test",
  generate: async () => ({ content: "" }),
  cacheWriteTtl: "5m",
};
afterEach(() => vi.restoreAllMocks());

describe("cache health", () => {
  it.each(["expiry", "compaction", "media_eviction", "prompt_mutation", "unknown"] as const)(
    "attributes a drop to %s",
    (reason) => {
      const now = vi.spyOn(performance, "now").mockReturnValue(0);
      const observer = promptCacheHealth({}, undefined, {});
      observer.request(request);
      observer.response(
        {},
        { content: "", usage: { cacheReadInputTokens: 1200, cacheWriteInputTokens: 300 } },
        undefined,
        "5m",
      );
      if (reason === "expiry") now.mockReturnValue(300_000);
      if (reason === "compaction" || reason === "media_eviction") observer.changed(reason);
      observer.request(
        reason === "prompt_mutation"
          ? { ...request, messages: [{ role: "user", content: "changed" }] }
          : request,
      );
      const usage = normalizeModelUsage({ input_tokens: 1500, cache_read_input_tokens: 0 })!;
      expect(observer.response({}, { content: "", usage })).toEqual({
        cacheHealth: { expectedPrefixTokens: 1500, cacheReadInputTokens: 0, dropReason: reason },
      });
    },
  );

  it("does not report missing counts as misses, or compare across routes", () => {
    const observer = promptCacheHealth({}, undefined, {});
    const hit = { content: "", usage: { cacheReadInputTokens: 1000 } };
    observer.request(request);
    observer.response({}, hit);
    observer.request(request);
    expect(observer.response({}, { content: "", usage: { inputTokens: 1000 } })).toEqual({});
    observer.request(request);
    expect(observer.response({}, hit)).toEqual({ cacheHealth: { cacheReadInputTokens: 1000 } });
    observer.request(request);
    expect(
      observer.response(
        { selectedProviderId: "other" },
        { content: "", usage: { cacheReadInputTokens: 0 } },
      ),
    ).toEqual({ selectedProviderId: "other", cacheHealth: { cacheReadInputTokens: 0 } });
  });

  it("reports the prior read plus write on the existing response trace and safely delegates scheduling", async () => {
    const trace = new InMemoryTraceSink();
    const hints = vi.fn(() => {
      throw new Error("scheduler unavailable");
    });
    let calls = 0;
    const runtime = new OmegaRuntime({
      trace,
      maxTurns: 4,
      providers: new ProviderRegistry().register({
        ...provider,
        supports: ["text"],
        async generate() {
          if (++calls === 1)
            return {
              content: "partial",
              raw: { finish_reason: "length" },
              usage: { cacheReadInputTokens: 900, cacheWriteInputTokens: 300 },
            };
          return { content: "done", usage: { cacheReadInputTokens: 1000 } };
        },
      }),
    });
    await runtime.run(
      agent,
      { input: "private" },
      { continueOnOutputTruncation: true, modelSettings: { onPromptCacheKeepAlive: hints } },
    );
    const turns = trace.events.filter((e) => e.kind === "model.responded");
    expect(turns[0]?.data.outputTruncation).toEqual({
      reason: "output_limit",
      providerStopReason: "length",
    });
    expect(turns[1]?.data.cacheHealth).toEqual({
      expectedPrefixTokens: 1200,
      cacheReadInputTokens: 1000,
      dropReason: "unknown",
    });
    expect(hints).toHaveBeenCalledWith({
      ttl: "5m",
      prefixTokens: 1200,
      refreshAfterMs: expect.any(Number),
    });
    expect(calls).toBe(2);
  });

  it("pins by tenant and route IDs without reading extra configuration", () => {
    const runtime = {};
    const tenant = {
      orgId: "org",
      workspaceId: "workspace",
      userId: "user",
      get oauth(): never {
        throw new Error("unexpected config access");
      },
    };
    const first = promptCacheHealth(runtime, [tenant, "a", "m", "s"], { promptCacheTtl: "1h" });
    first.request({ ...request, ...first.hints(undefined, true) });
    first.response({}, { content: "", usage: { cacheWriteInputTokens: 100 } });

    function ttl(scope: typeof ids, model = "m") {
      const observer = promptCacheHealth(runtime, [scope, "a", model, "s"], {});
      return sessionCacheTtl({ ...request, ...observer.hints(undefined, true) });
    }
    const ids = { userId: "user", workspaceId: "workspace", orgId: "org" };
    expect(ttl(ids)).toBe("1h");
    expect(ttl({ ...ids, workspaceId: "other" })).toBe("5m");
    expect(ttl(ids, "other")).toBe("5m");
  });

  it("pins the first lifetime on actual session requests and keeps one-shots separate", async () => {
    const markers: (string | undefined)[] = [];
    const anthropic = new AnthropicMessagesProvider({
      id: "test",
      model: "claude-test",
      token: () => "fixture",
      authMode: "apiKey",
      serverTools: {},
      promptCaching: true,
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        markers.push(body.system?.[0]?.cache_control?.ttl);
        return Response.json({
          id: "msg",
          content: [{ type: "text", text: "ok" }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, cache_creation_input_tokens: 1200, output_tokens: 1 },
        });
      },
    });
    const runtime = new OmegaRuntime({
      streaming: "off",
      providers: new ProviderRegistry().register(anthropic),
    });
    const first = { sessionId: "first", input: "hi" };
    await runtime.run(agent, first);
    await runtime.run(agent, first, { modelSettings: { promptCacheTtl: "1h" } });
    await runtime.run(
      agent,
      { ...first, sessionId: "second" },
      { modelSettings: { promptCacheTtl: "1h" } },
    );
    await runtime.run(agent, first, { modelSettings: { promptCacheMode: "off" } });
    expect(markers).toEqual(["5m", "5m", "1h", undefined]);
  });
});
