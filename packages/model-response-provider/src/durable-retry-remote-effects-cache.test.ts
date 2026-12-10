import {
  DurableRunController,
  InMemoryDurableRunStore,
  InMemoryModelResponseCache,
  InMemorySemanticResponseCache,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  withModelResponseCache,
  withSemanticResponseCache,
  type AgentSpec,
  type ModelProvider
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOmegaResponseModelProvider } from "./index.js";

// A response cache keeps only the declarations it carries over, so a cached adapter shows neither its descriptor nor the
// Responses provider in its closure. That provider can send approved remote MCP calls: a 429 on a later approval round,
// after the transfer ran, must end the durable run, because another attempt would run the transfer again.

const epoch = Date.parse("2026-06-01T00:00:00Z");
const LATER = epoch + 60 * 60 * 1000;
const agent: AgentSpec = { id: "remote-effects", name: "Remote effects", instructions: "Answer.", model: "script", sandbox: { mode: "none" } };
const sse = (events: readonly string[]): Response => new Response(events.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });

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
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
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
  }) as typeof globalThis.fetch;
  const adapter = createOmegaResponseModelProvider({
    id: "script", model: "script", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch,
    mcpServers: [{ label: "bank", url: "https://mcp.example.test/sse", requireApproval: "always" }], mcpApproval: async () => true
  }) as unknown as ModelProvider;
  const provider = wrap(adapter);
  const store = new InMemoryDurableRunStore();
  const worker = () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ trace, providers: new ProviderRegistry().register(provider), tools: new ToolRegistry() });
    return new DurableRunController({ store, runtime, trace });
  };
  return { state, store, worker };
}

async function expectTerminalAfterLaterRound429(wrap: (provider: ModelProvider) => ModelProvider) {
  const { state, store, worker } = scenario(wrap);
  const first = await worker().start(agent, { input: "Transfer $100." }, { retry: { maxAttempts: 3, backoffMs: 100, backoffFactor: 2, maxBackoffMs: 250 } });
  expect(state.served429).toBe(1);
  expect(first.status).toBe("failed");
  expect(state.remoteExecutions).toBe(1);
  vi.setSystemTime(LATER);
  expect(await worker().dispatchNext()).toBeUndefined();
  expect(state.remoteExecutions).toBe(1);
  expect(await store.get(first.id)).toMatchObject({ status: "failed", metadata: { durableRunRetry: { retryRefused: "remote-effects-possible" } } });
}

describe("durable run retry with a cached response model provider adapter", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(epoch);
  });
  afterEach(() => { vi.useRealTimers(); });

  it("a response cache around the adapter: a later-round 429 fails the run and the approved mcp_call runs once", async () => {
    await expectTerminalAfterLaterRound429((adapter) => withModelResponseCache(adapter, new InMemoryModelResponseCache()));
  });

  it("a semantic response cache around the adapter: a later-round 429 fails the run and the approved mcp_call runs once", async () => {
    await expectTerminalAfterLaterRound429((adapter) =>
      withSemanticResponseCache(adapter, new InMemorySemanticResponseCache(), { embedder, namespace: "tenant-a", scope: "shared" }));
  });

  it("the scripted approval rounds are not answered from the cache: a run without the 429 sends every round to the endpoint", async () => {
    const { state, store, worker } = scenario((adapter) => withModelResponseCache(adapter, new InMemoryModelResponseCache()));
    // Spend the one scripted 429 before the run, so the run sees only successful rounds.
    state.failedOnce = true;
    const run = await worker().start(agent, { input: "Transfer $100." }, { retry: { maxAttempts: 3, backoffMs: 100, backoffFactor: 2, maxBackoffMs: 250 } });
    expect(run.status).toBe("succeeded");
    expect(state.posts).toBe(3);
    expect(state.remoteExecutions).toBe(1);
    expect((await store.get(run.id))?.status).toBe("succeeded");
  });
});
