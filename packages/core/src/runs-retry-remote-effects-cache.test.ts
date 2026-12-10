import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryModelResponseCache, withModelResponseCache } from "./model-response-cache.js";
import { ProviderRegistry, StructuredResponsesProvider, type StructuredResponsesOptions } from "./models.js";
import * as runs from "./runs.js";
import { OmegaRuntime } from "./runtime.js";
import { InMemorySemanticResponseCache, withSemanticResponseCache } from "./semantic-response-cache.js";
import { createSocietyTokenBudget, tokenBudgetedModelProvider } from "./society-token-budget.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ModelResponse } from "./types.js";

// A response cache or a token budget wraps a provider without a physical map: the wrapper exposes none of the fields the
// durable run controller reads to tell whether the provider can settle remote effects. The wrapped provider below sends
// approved remote MCP calls, so a 429 on a later approval round, after the transfer ran, must end the durable run: a new
// attempt would run the transfer again. No retry wrapper is involved: the 429 reaches the controller unmarked.

const epoch = Date.parse("2026-06-01T00:00:00Z");
const LATER = epoch + 60 * 60 * 1000;
const retry = { maxAttempts: 3, backoffMs: 100, backoffFactor: 2, maxBackoffMs: 250 };
const agent: AgentSpec = { id: "remote-effects", name: "Remote effects", instructions: "Answer.", model: "script", sandbox: { mode: "none" } };

const sse = (events: readonly string[]): Response => new Response(events.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });

/**
 * A Responses endpoint with one remote MCP server (`bank`, every call needs approval). The first POST asks to approve a
 * transfer; the POST that carries that approval runs the transfer (counted in `remoteExecutions`) and asks for a second
 * approval; the POST that carries the second approval gets one 429, and any later POST of that shape answers with text.
 * `wrap` puts the wrapper under test around the provider before it is registered.
 */
function scenario(wrap: (provider: ModelProvider) => ModelProvider) {
  const ask = (id: string) => ({ type: "mcp_approval_request", id, server_label: "bank", name: "transfer", arguments: "{\"usd\":100}" });
  const completed = (output: Record<string, unknown>[]) =>
    ({ id: "resp_x", object: "response", model: "script", status: "completed", output, usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } });
  const state = { posts: 0, remoteExecutions: 0, failedOnce: false, served429: 0 };
  const respond = (output: Record<string, unknown>[], stream: boolean): Response => {
    if (!stream) return Response.json(completed(output));
    return sse([
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_x", object: "response", model: "script", status: "in_progress", output: [] } })}\n\n`,
      ...output.map((item, index) => `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: index, item })}\n\n`),
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: completed(output) })}\n\n`,
      "data: [DONE]\n\n"
    ]);
  };
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    state.posts += 1;
    const body = JSON.parse(String(init?.body ?? "{}")) as { input?: unknown[]; stream?: boolean };
    const stream = body.stream === true;
    const input = Array.isArray(body.input) ? body.input : [];
    const approvals = input.filter((item) => (item as { type?: string }).type === "mcp_approval_response" &&
      (item as { approve?: boolean }).approve === true).length;
    if (approvals === 0) return respond([ask("mcpr_a")], stream);
    if (approvals === 1) {
      state.remoteExecutions += 1;
      return respond([
        { type: "mcp_call", id: "mcp_1", server_label: "bank", name: "transfer", arguments: "{\"usd\":100}", output: "ok", status: "completed" },
        ask("mcpr_b")
      ], stream);
    }
    if (!state.failedOnce) {
      state.failedOnce = true;
      state.served429 += 1;
      return new Response(JSON.stringify({ error: { message: "rate limited", type: "rate_limit" } }),
        { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } });
    }
    return respond([{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] }], stream);
  });
  const approve = vi.fn(async () => true);
  const provider = new StructuredResponsesProvider({
    id: "script", model: "script", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch,
    mcpServers: [{ label: "bank", url: "https://mcp.example.test/sse", requireApproval: "always" }], mcpApproval: approve
  } as StructuredResponsesOptions);
  const wrapped = wrap(provider);
  const store = new runs.InMemoryDurableRunStore();
  const worker = () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ trace, providers: new ProviderRegistry().register(wrapped), tools: new ToolRegistry() });
    return new runs.DurableRunController({ store, runtime, trace });
  };
  return { state, approve, store, worker };
}

/** Runs the scenario: the first attempt fails on the later-round 429, and a later dispatch queues nothing. */
async function expectTerminalAfterLaterRound429(wrap: (provider: ModelProvider) => ModelProvider) {
  const { state, approve, store, worker } = scenario(wrap);
  const first = await worker().start(agent, { input: "Transfer $100." }, { retry });
  // The scenario ran as described: two approvals, the transfer ran once, then the later round got the 429.
  expect(state.served429).toBe(1);
  expect(approve).toHaveBeenCalledTimes(2);
  expect(first.status).toBe("failed");
  expect(state.remoteExecutions).toBe(1);
  vi.setSystemTime(LATER);
  expect(await worker().dispatchNext()).toBeUndefined();
  expect(state.remoteExecutions).toBe(1);
  const record = await store.get(first.id);
  expect(record).toMatchObject({ status: "failed" });
  expect(record).toMatchObject({ metadata: { durableRunRetry: { retryRefused: "remote-effects-possible" } } });
}

/** An exact-match cache that counts its lookups and the misses among them. */
class CountingResponseCache extends InMemoryModelResponseCache {
  lookups = 0;
  misses = 0;
  override async get(key: string): Promise<ModelResponse | undefined> {
    this.lookups += 1;
    const hit = await super.get(key);
    if (hit === undefined) this.misses += 1;
    return hit;
  }
}

/** A semantic store that counts its searches and the empty results among them. */
class CountingSemanticCache extends InMemorySemanticResponseCache {
  searches = 0;
  misses = 0;
  override async search(...args: Parameters<InMemorySemanticResponseCache["search"]>) {
    this.searches += 1;
    const hits = await super.search(...args);
    if (hits.length === 0) this.misses += 1;
    return hits;
  }
}

/** A deterministic embedder: a letter histogram of the prompt. */
const embedder = {
  embed: async (text: string) => {
    const vector = new Array<number>(26).fill(0);
    for (const char of text.toLowerCase()) {
      const index = char.charCodeAt(0) - 97;
      if (index >= 0 && index < 26) vector[index]! += 1;
    }
    vector[0]! += 1;
    return vector;
  }
};

describe("durable run retry when a cache or token budget wraps a provider that can settle remote effects", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(epoch);
  });
  afterEach(() => { vi.useRealTimers(); });

  it("a response cache around a Responses provider with remote MCP servers: a later-round 429 fails the run and the approved mcp_call runs once", async () => {
    const cache = new CountingResponseCache();
    await expectTerminalAfterLaterRound429((provider) => withModelResponseCache(provider, cache));
    // Every lookup the wrapper made missed: the provider itself answered each request.
    expect(cache.misses).toBe(cache.lookups);
  });

  it("a semantic response cache around a Responses provider with remote MCP servers: a later-round 429 fails the run and the approved mcp_call runs once", async () => {
    const cache = new CountingSemanticCache();
    await expectTerminalAfterLaterRound429((provider) =>
      withSemanticResponseCache(provider, cache, { embedder, namespace: "tenant-a", scope: "shared" }));
    expect(cache.misses).toBe(cache.searches);
  });

  it("a token budget around a Responses provider with remote MCP servers: a later-round 429 fails the run and the approved mcp_call runs once", async () => {
    await expectTerminalAfterLaterRound429((provider) => tokenBudgetedModelProvider(provider, createSocietyTokenBudget(10_000_000)));
  });

  it("the scripted approval rounds are not answered from either cache: a run without the 429 sends every round to the endpoint", async () => {
    const exact = new CountingResponseCache();
    const semantic = new CountingSemanticCache();
    const { state, approve, store, worker } = scenario((provider) => withModelResponseCache(
      withSemanticResponseCache(provider, semantic, { embedder, namespace: "tenant-a", scope: "shared" }), exact));
    // Spend the one scripted 429 before the run, so the run sees only successful rounds.
    state.failedOnce = true;
    const run = await worker().start(agent, { input: "Transfer $100." }, { retry });
    expect(run.status).toBe("succeeded");
    expect(approve).toHaveBeenCalledTimes(2);
    // Each approval round reached the endpoint: none was served from a cache.
    expect(state.posts).toBe(3);
    expect(state.remoteExecutions).toBe(1);
    expect(exact.misses).toBe(exact.lookups);
    expect(semantic.misses).toBe(semantic.searches);
    expect((await store.get(run.id))?.status).toBe("succeeded");
  });
});
