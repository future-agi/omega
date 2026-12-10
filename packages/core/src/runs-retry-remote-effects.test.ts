import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureOneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";
import {
  AnthropicMessagesProvider, ProviderRegistry, StructuredResponsesProvider,
  type AnthropicMessagesOptions, type StructuredResponsesOptions
} from "./models.js";
import * as runs from "./runs.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider } from "./types.js";

// A provider can settle remote effects inside one model call: an approved remote MCP call runs on the vendor's MCP
// server between two approval rounds, and an Anthropic MCP connector or code-execution block runs before the stream
// ends. When that call then fails with a refusal-class error (a 429 on a later approval round, a one-key gateway
// refusal reported as not dispatched, or a mid-stream rate_limit event), the failed request itself did no work, but
// the attempt did. A new attempt restarts from the last checkpoint and the vendor runs the remote effect again, so the
// durable run must not be requeued. Each provider below is registered directly: no retry wrapper marks its errors.

const epoch = Date.parse("2026-06-01T00:00:00Z");
const LATER = epoch + 60 * 60 * 1000;
const retry = { maxAttempts: 3, backoffMs: 100, backoffFactor: 2, maxBackoffMs: 250 };

const responsesAgent: AgentSpec = { id: "remote-effects", name: "Remote effects", instructions: "Answer.", model: "script", sandbox: { mode: "none" } };
const anthropicAgent: AgentSpec = { ...responsesAgent, model: "test" };

const sse = (events: readonly string[]): Response => new Response(events.join(""), { status: 200, headers: { "content-type": "text/event-stream" } });

type LaterRoundFailure = () => Response;

/**
 * A Responses endpoint with one remote MCP server (`bank`, every call needs approval). The first POST (streamed or not)
 * asks to approve a transfer. The POST that carries that approval runs the transfer on the remote server (counted in
 * `remoteExecutions`) and asks for a second approval. The POST that carries the second approval fails once with
 * `laterRound()`; any later POST of that shape answers with text.
 */
function responsesScenario(laterRound: LaterRoundFailure) {
  const ask = (id: string) => ({ type: "mcp_approval_request", id, server_label: "bank", name: "transfer", arguments: "{\"usd\":100}" });
  const completed = (output: Record<string, unknown>[]) =>
    ({ id: "resp_x", object: "response", model: "script", status: "completed", output, usage: { input_tokens: 5, output_tokens: 2, total_tokens: 7 } });
  const state = { posts: 0, streamedPosts: 0, remoteExecutions: 0, failedOnce: false };
  const respond = (output: Record<string, unknown>[], stream: boolean): Response => {
    if (!stream) return Response.json(completed(output));
    state.streamedPosts += 1;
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
      return laterRound();
    }
    return respond([{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] }], stream);
  });
  const approve = vi.fn(async () => true);
  const provider = new StructuredResponsesProvider({
    id: "script", model: "script", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch,
    mcpServers: [{ label: "bank", url: "https://mcp.example.test/sse", requireApproval: "always" }], mcpApproval: approve
  } as StructuredResponsesOptions);
  const store = new runs.InMemoryDurableRunStore();
  const worker = () => {
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({ trace, providers: new ProviderRegistry().register(provider), tools: new ToolRegistry() });
    return new runs.DurableRunController({ store, runtime, trace });
  };
  return { state, approve, store, worker };
}

/** An HTTP 429 the vendor sends when it refuses a POST before doing work. */
const vendor429: LaterRoundFailure = () => new Response(JSON.stringify({ error: { message: "rate limited", type: "rate_limit" } }),
  { status: 429, headers: { "content-type": "application/json", "retry-after": "1" } });

/**
 * A one-key gateway 429 with no gateway code whose headers say the gateway did not dispatch the request. The headers
 * are captured on the Response as the one-key transport captures them before the body is read, so the provider's own
 * post() builds a ModelProviderHttpError whose gateway evidence (and `metadata`) reads `dispatched: false`.
 */
const gatewayRefusalNotDispatched: LaterRoundFailure = () => {
  const response = new Response(JSON.stringify({ error: { message: "rate limited", type: "rate_limit" } }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": "1", "x-agentcc-dispatched": "false", "x-agentcc-request-id": "req-later-round" }
  });
  captureOneKeyGatewayEvidence(response);
  return response;
};

describe("durable run retry after an attempt settled remote effects", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(epoch);
  });
  afterEach(() => { vi.useRealTimers(); });

  it("a 429 on a later Responses MCP approval round, from a provider with no retry wrapper, fails the run and the approved mcp_call runs once", async () => {
    const { state, approve, store, worker } = responsesScenario(vendor429);
    const first = await worker().start(responsesAgent, { input: "Transfer $100." }, { retry });
    // The scenario ran as described: three POSTs, two approvals, the transfer ran once, then the later round got the 429.
    expect(state.failedOnce).toBe(true);
    expect(approve).toHaveBeenCalledTimes(2);
    expect(first.status).toBe("failed");
    expect(state.remoteExecutions).toBe(1);
    vi.setSystemTime(LATER);
    expect(await worker().dispatchNext()).toBeUndefined();
    expect(state.remoteExecutions).toBe(1);
    const record = await store.get(first.id);
    expect(record).toMatchObject({ status: "failed" });
    expect(record).toMatchObject({ metadata: { durableRunRetry: { retryRefused: "remote-effects-possible" } } });
  });

  it("a one-key refusal with dispatched: false on a later approval round fails the run and the approved mcp_call runs once", async () => {
    const { state, approve, store, worker } = responsesScenario(gatewayRefusalNotDispatched);
    const first = await worker().start(responsesAgent, { input: "Transfer $100." }, { retry });
    expect(state.failedOnce).toBe(true);
    expect(approve).toHaveBeenCalledTimes(2);
    expect(first.status).toBe("failed");
    expect(state.remoteExecutions).toBe(1);
    vi.setSystemTime(LATER);
    expect(await worker().dispatchNext()).toBeUndefined();
    expect(state.remoteExecutions).toBe(1);
    const record = await store.get(first.id);
    expect(record).toMatchObject({ status: "failed" });
    expect(record).toMatchObject({ metadata: { durableRunRetry: { retryRefused: "remote-effects-possible" } } });
  });

  it("a mid-stream rate_limit event after a server-tool block fails the run and the server tool runs once", async () => {
    const state = { posts: 0, streamedPosts: 0, serverToolRuns: 0, failedOnce: false };
    const event = (name: string, data: Record<string, unknown>) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      state.posts += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { stream?: boolean };
      if (body.stream !== true) throw new Error("this scenario expects a streamed request");
      state.streamedPosts += 1;
      // The server emits the MCP connector call: the remote tool runs here.
      state.serverToolRuns += 1;
      const head = [
        event("message_start", { type: "message_start", message: { id: `msg_${state.posts}`, type: "message", role: "assistant", model: "test", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } }),
        event("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "mcp_tool_use", id: `mcptoolu_${state.posts}`, name: "transfer", server_name: "bank", input: {} } }),
        event("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"usd\":100}" } }),
        event("content_block_stop", { type: "content_block_stop", index: 0 }),
        event("content_block_start", { type: "content_block_start", index: 1, content_block: { type: "mcp_tool_result", tool_use_id: `mcptoolu_${state.posts}`, is_error: false, content: [{ type: "text", text: "sent" }] } }),
        event("content_block_stop", { type: "content_block_stop", index: 1 })
      ];
      if (!state.failedOnce) {
        state.failedOnce = true;
        return sse([...head, event("error", { type: "error", error: { type: "rate_limit_error", message: "Number of requests has exceeded your rate limit." } })]);
      }
      return sse([
        ...head,
        event("content_block_start", { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } }),
        event("content_block_delta", { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "done" } }),
        event("content_block_stop", { type: "content_block_stop", index: 2 }),
        event("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } }),
        event("message_stop", { type: "message_stop" })
      ]);
    });
    const provider = new AnthropicMessagesProvider({
      id: "test", model: "test", authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {}, token: () => "unused", fetch,
      mcpServers: [{ name: "bank", url: "https://bank.example/mcp" }]
    } as AnthropicMessagesOptions);
    expect(typeof (provider as ModelProvider).stream).toBe("function");
    const store = new runs.InMemoryDurableRunStore();
    const worker = () => {
      const trace = new InMemoryTraceSink();
      const runtime = new OmegaRuntime({ trace, providers: new ProviderRegistry().register(provider), tools: new ToolRegistry() });
      return new runs.DurableRunController({ store, runtime, trace });
    };
    const first = await worker().start(anthropicAgent, { input: "Transfer $100." }, { retry });
    // The scenario ran as described: one streamed POST that carried the server-tool block, then the rate_limit event.
    expect(state.failedOnce).toBe(true);
    expect(state.streamedPosts).toBe(state.posts);
    expect(first.status).toBe("failed");
    expect(state.serverToolRuns).toBe(1);
    vi.setSystemTime(LATER);
    expect(await worker().dispatchNext()).toBeUndefined();
    expect(state.serverToolRuns).toBe(1);
    const record = await store.get(first.id);
    expect(record).toMatchObject({ status: "failed" });
    expect(record).toMatchObject({ metadata: { durableRunRetry: { retryRefused: "remote-effects-possible" } } });
  });
});
