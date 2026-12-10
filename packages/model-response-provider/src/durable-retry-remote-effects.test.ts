import {
  DurableRunController,
  InMemoryDurableRunStore,
  InMemoryTraceSink,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  type AgentSpec,
  type ModelProvider
} from "@omega/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOmegaResponseModelProvider } from "./index.js";

// The adapter keeps its StructuredResponsesProvider in a closure, so the durable run controller cannot read whether it
// was built with `mcpServers`. Its config can carry them, and an approved remote MCP call can run before a later
// approval round gets a 429. Another attempt would run that call again, so a failed attempt is terminal.

const epoch = Date.parse("2026-06-01T00:00:00Z");
const LATER = epoch + 60 * 60 * 1000;
const agent: AgentSpec = { id: "remote-effects", name: "Remote effects", instructions: "Answer.", model: "script", sandbox: { mode: "none" } };
const sse = (events: readonly string[]): Response => new Response(events.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });

function scenario() {
  const ask = (id: string) => ({ type: "mcp_approval_request", id, server_label: "bank", name: "transfer", arguments: "{\"usd\":100}" });
  const completed = (output: Record<string, unknown>[]) =>
    ({ id: "resp_x", object: "response", model: "script", status: "completed", output, usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } });
  const state = { remoteExecutions: 0, failedOnce: false };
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
      return new Response(JSON.stringify({ error: { message: "rate limited", type: "rate_limit" } }),
        { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } });
    }
    return respond([{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] }], stream);
  }) as typeof globalThis.fetch;
  const provider = createOmegaResponseModelProvider({
    id: "script", model: "script", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch,
    mcpServers: [{ label: "bank", url: "https://mcp.example.test/sse", requireApproval: "always" }], mcpApproval: async () => true
  }) as unknown as ModelProvider;
  const store = new InMemoryDurableRunStore();
  const worker = () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ trace, providers: new ProviderRegistry().register(provider), tools: new ToolRegistry() });
    return new DurableRunController({ store, runtime, trace });
  };
  return { state, store, worker };
}

describe("durable run retry with the response model provider adapter", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(epoch);
  });
  afterEach(() => { vi.useRealTimers(); });

  it("a 429 on a later approval round fails the run and the approved mcp_call runs once", async () => {
    const { state, store, worker } = scenario();
    const first = await worker().start(agent, { input: "Transfer $100." }, { retry: { maxAttempts: 3, backoffMs: 100, backoffFactor: 2, maxBackoffMs: 250 } });
    expect(state.failedOnce).toBe(true);
    expect(first.status).toBe("failed");
    expect(state.remoteExecutions).toBe(1);
    vi.setSystemTime(LATER);
    expect(await worker().dispatchNext()).toBeUndefined();
    expect(state.remoteExecutions).toBe(1);
    expect(await store.get(first.id)).toMatchObject({ status: "failed", metadata: { durableRunRetry: { retryRefused: "remote-effects-possible" } } });
  });
});
