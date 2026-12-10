import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AnthropicMessagesProvider, type AnthropicMessagesOptions } from "./index.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { ProviderRegistry } from "./models.js";
import * as runs from "./runs.js";
import { OmegaRuntime } from "./runtime.js";
import { defineTool, ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, JsonObject, Message, ModelProvider } from "./types.js";

// A tool the provider runs server-side (an MCP connector call, web search, code execution) has already
// happened when its response arrives. Until a turn checkpoint covers that response, a new attempt restarts
// from the last checkpoint and the provider runs the tool again, so a retryable failure in that window is
// terminal. Local function tool calls and plain text are classified by the local tool rules only.

const epoch = Date.parse("2026-06-01T00:00:00Z");
const retry = { maxAttempts: 3, backoffMs: 100, backoffFactor: 2, maxBackoffMs: 250 };

const hasPausedDraft = (messages: readonly Message[]): boolean => messages.some((message) =>
  message.role === "assistant" && message.metadata !== undefined && Object.hasOwn(message.metadata, "omegaPausedTurn"));

function scriptedRuntime(generate: ModelProvider["generate"], readOnlyTool = false) {
  const trace = new InMemoryTraceSink();
  const execute = vi.fn(async () => ({ value: 1 }));
  const tools = new ToolRegistry();
  if (readOnlyTool) {
    tools.register(defineTool({
      name: "lookup", description: "Read a value.", inputSchema: { type: "object", properties: {} },
      annotations: { readOnly: true }, execute
    }));
  }
  const runtime = new OmegaRuntime({ trace, providers: new ProviderRegistry().register({ id: "script", supports: ["text"], generate }), tools });
  return { runtime, trace, execute };
}

const agent = (tools: readonly string[] = []): AgentSpec => ({
  id: "srv", name: "Srv", instructions: "Answer.", model: "script", sandbox: { mode: "none" }, ...(tools.length > 0 ? { tools: [...tools] } : {})
});

describe("durable run retry after provider-executed tool activity", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(epoch); });
  afterEach(() => { vi.useRealTimers(); });

  it("does not re-run an Anthropic MCP connector tool from a pause_turn draft when the continuation gets a 429", async () => {
    let remoteExecutions = 0;
    let busy = true;
    const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as { messages: { role: string }[] };
      if (!body.messages.some((message) => message.role === "assistant")) {
        remoteExecutions += 1;
        return Response.json({
          id: `msg_${remoteExecutions}`, model: "test", role: "assistant", stop_reason: "pause_turn",
          content: [
            { type: "mcp_tool_use", id: `mcptoolu_${remoteExecutions}`, name: "transfer", server_name: "bank", input: { usd: 100 } },
            { type: "mcp_tool_result", tool_use_id: `mcptoolu_${remoteExecutions}`, is_error: false, content: [{ type: "text", text: "sent" }] }
          ],
          usage: { input_tokens: 5, output_tokens: 7 }
        });
      }
      if (busy) {
        return new Response(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "busy" } }),
          { status: 429, headers: { "content-type": "application/json" } });
      }
      return Response.json({ id: "msg_done", model: "test", role: "assistant", stop_reason: "end_turn", content: [{ type: "text", text: "done" }], usage: { input_tokens: 5, output_tokens: 1 } });
    });
    const real = new AnthropicMessagesProvider({
      id: "test", model: "test", authMode: "apiKey", promptCacheTtl: false, contextManagement: false, serverTools: {}, token: () => "unused", fetch,
      mcpServers: [{ name: "bank", url: "https://bank.example/mcp" }]
    } as AnthropicMessagesOptions);
    const provider: ModelProvider = { id: real.id, supports: real.supports, generate: (request, options) => real.generate(request, options) };
    const store = new runs.InMemoryDurableRunStore();
    const worker = () => {
      const trace = new InMemoryTraceSink();
      const runtime = new OmegaRuntime({ trace, providers: new ProviderRegistry().register(provider), tools: new ToolRegistry() });
      return new runs.DurableRunController({ store, runtime, trace });
    };
    const first = await worker().start({ ...agent(), model: "test" }, { input: "Transfer $100." }, { retry });
    expect(first).toMatchObject({ status: "failed" });
    busy = false;
    vi.setSystemTime(epoch + 3_600_000);
    expect(await worker().dispatchNext()).toBeUndefined();
    expect(remoteExecutions).toBe(1);
  });

  it("does not re-run a server_tool_use from a pause_turn draft when the continuation gets a 429", async () => {
    let serverToolRuns = 0;
    let failed = false;
    const generate = vi.fn<ModelProvider["generate"]>(async (request) => {
      if (!hasPausedDraft(request.messages)) {
        serverToolRuns += 1;
        return {
          content: "",
          metadata: { omegaPausedTurn: [{ type: "server_tool_use", id: "srvtoolu_1", name: "web_search", input: { query: "q" } }] },
          usage: { inputTokens: 10, outputTokens: 10, costUsd: 0.05 }
        };
      }
      if (!failed) { failed = true; throw new ModelProviderHttpError("busy", 429, 100); }
      return { content: "done" };
    });
    const { runtime, trace } = scriptedRuntime(generate);
    const worker = new runs.DurableRunController({ store: new runs.InMemoryDurableRunStore(), runtime, trace });
    const first = await worker.start(agent(), { input: "Search once." }, { retry });
    expect(first).toMatchObject({ status: "failed", error: "busy" });
    vi.setSystemTime(epoch + 3_600_000);
    expect(await worker.dispatchNext()).toBeUndefined();
    expect(serverToolRuns).toBe(1);
  });

  it("does not re-run Responses MCP calls whose turn was not checkpointed when the next call gets a 429", async () => {
    // A text-only pause draft blocks later checkpoints in the attempt; the next response reports MCP calls the
    // provider ran plus a local readOnly tool call, then the model call after the tool turn gets a 429.
    let mcpTurns = 0;
    let failed = false;
    const generate = vi.fn<ModelProvider["generate"]>(async (request) => {
      if (!hasPausedDraft(request.messages)) return { content: "Thinking. ", metadata: { omegaPausedTurn: [{ type: "text", text: "Thinking. " }] } };
      if (!request.messages.some((message) => message.role === "tool")) {
        mcpTurns += 1;
        return {
          content: "",
          toolCalls: [{ id: `call-${mcpTurns}`, name: "lookup", arguments: {} }],
          metadata: { mcpCalls: [{ server: "bank", tool: "transfer", isError: false }] }
        };
      }
      if (!failed) { failed = true; throw new ModelProviderHttpError("busy", 429); }
      return { content: "done" };
    });
    const { runtime, trace } = scriptedRuntime(generate, true);
    const worker = new runs.DurableRunController({ store: new runs.InMemoryDurableRunStore(), runtime, trace });
    const first = await worker.start(agent(["lookup"]), { input: "Transfer once." }, { retry });
    expect(first).toMatchObject({ status: "failed", error: "busy" });
    vi.setSystemTime(epoch + 3_600_000);
    expect(await worker.dispatchNext()).toBeUndefined();
    expect(mcpTurns).toBe(1);
  });

  it.each([
    ["serverToolUse counts", { serverToolUse: { webSearchRequests: 1 } }],
    ["code execution calls", { codeExecutionCalls: [{ tool: "bash", ok: true, returnCode: 0 }] }],
    ["OpenAI built-in tool counts", { openaiHostedTools: { codeInterpreter: { calls: 1 } } }]
  ] as const)("treats %s in an unsaved response as a side effect", async (_label, metadata) => {
    let reported = 0;
    let failed = false;
    const generate = vi.fn<ModelProvider["generate"]>(async (request) => {
      if (!hasPausedDraft(request.messages)) return { content: "", metadata: { omegaPausedTurn: [] } };
      if (!request.messages.some((message) => message.role === "tool")) {
        reported += 1;
        return { content: "", toolCalls: [{ id: `call-${reported}`, name: "lookup", arguments: {} }], metadata: metadata as unknown as JsonObject };
      }
      if (!failed) { failed = true; throw new ModelProviderHttpError("busy", 429); }
      return { content: "done" };
    });
    const { runtime, trace } = scriptedRuntime(generate, true);
    const worker = new runs.DurableRunController({ store: new runs.InMemoryDurableRunStore(), runtime, trace });
    const first = await worker.start(agent(["lookup"]), { input: "Go." }, { retry });
    expect(first).toMatchObject({ status: "failed", error: "busy" });
    expect(reported).toBe(1);
  });

  it("still retries a text-only pause draft with a readOnly local tool call", async () => {
    let failed = false;
    const generate = vi.fn<ModelProvider["generate"]>(async (request) => {
      if (!hasPausedDraft(request.messages)) return { content: "Thinking. ", metadata: { omegaPausedTurn: [{ type: "text", text: "Thinking. " }] } };
      if (!request.messages.some((message) => message.role === "tool")) {
        return { content: "", toolCalls: [{ id: "call-1", name: "lookup", arguments: {} }] };
      }
      if (!failed) { failed = true; throw new ModelProviderHttpError("busy", 429); }
      return { content: "done" };
    });
    const { runtime, trace } = scriptedRuntime(generate, true);
    const worker = new runs.DurableRunController({ store: new runs.InMemoryDurableRunStore(), runtime, trace });
    const first = await worker.start(agent(["lookup"]), { input: "Read." }, { retry });
    expect(first).toMatchObject({ status: "queued", metadata: { durableRunRetry: { attempt: 2 } } });
    vi.setSystemTime(epoch + 3_600_000);
    expect(await worker.dispatchNext()).toMatchObject({ id: first.id, status: "succeeded", output: { content: "done" } });
  });

  it("retries once a turn checkpoint covers the response that ran the server tool", async () => {
    // No pause draft: the tool turn that carries the MCP call is checkpointed, so a new attempt resumes after it.
    let mcpTurns = 0;
    let failed = false;
    const generate = vi.fn<ModelProvider["generate"]>(async (request) => {
      if (!request.messages.some((message) => message.role === "tool")) {
        mcpTurns += 1;
        return {
          content: "",
          toolCalls: [{ id: `call-${mcpTurns}`, name: "lookup", arguments: {} }],
          metadata: { mcpCalls: [{ server: "bank", tool: "transfer", isError: false }] }
        };
      }
      if (!failed) { failed = true; throw new ModelProviderHttpError("busy", 429); }
      return { content: "done" };
    });
    const { runtime, trace } = scriptedRuntime(generate, true);
    const worker = new runs.DurableRunController({ store: new runs.InMemoryDurableRunStore(), runtime, trace });
    const first = await worker.start(agent(["lookup"]), { input: "Transfer once." }, { retry });
    expect(first).toMatchObject({ status: "queued", metadata: { durableRunRetry: { attempt: 2 } } });
    vi.setSystemTime(epoch + 3_600_000);
    expect(await worker.dispatchNext()).toMatchObject({ id: first.id, status: "succeeded", output: { content: "done" } });
    expect(mcpTurns).toBe(1);
  });
});
