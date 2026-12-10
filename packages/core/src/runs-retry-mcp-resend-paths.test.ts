import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFullAccessAgentToolkit, defineTool, LocalSandbox, type RuntimeMiddleware } from "./index.js";
import { ProviderRegistry, StructuredResponsesProvider, type StructuredResponsesOptions } from "./models.js";
import * as runs from "./runs.js";
import { OmegaRuntime } from "./runtime.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider } from "./types.js";

// Paths that send a turn again after the provider failed: the context refit after a context-overflow refusal, the
// tool-result media degrade after a 4xx, and a wrapModelCall repeat. Each sends the turn from its first POST, so an
// OpenAI Responses turn whose approval round failed after an approved remote MCP call ran would ask for, and run, the
// same call again. The provider marks that failure (`replaySafe: false`, `mcpCallsRan`); each path leaves it as it is,
// and the durable run fails with `retryRefused: "remote-effects-possible"`.

const epoch = Date.parse("2026-06-01T00:00:00Z");
const LATER = epoch + 60 * 60 * 1000;
const retry = { maxAttempts: 3, backoffMs: 100, backoffFactor: 2, maxBackoffMs: 250 };
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const DOC_CHARS = 12_000;
const READS = 3;

type Path = "refit" | "media" | "wrap";

/** The refusal the server sends for the POST that carries the second approval, after the transfer ran. */
function refusal(kind: Path, inputChars: number): Response {
  if (kind === "wrap") {
    return new Response(JSON.stringify({ error: { message: "bad gateway", type: "server_error" } }), { status: 502, headers: { "content-type": "application/json" } });
  }
  const message = kind === "refit"
    ? `The input (${Math.ceil(inputChars / 3)} tokens) is longer than the model's context length (${Math.ceil(inputChars / 6)} tokens).`
    : "request refused";
  return new Response(JSON.stringify({ error: { message, type: "invalid_request_error", ...(kind === "refit" ? { code: "context_length_exceeded" } : {}) } }),
    { status: 400, headers: { "content-type": "application/json" } });
}

/**
 * A Responses endpoint. Before the MCP turn it asks for local tool calls (three `read_doc` calls for the refit, one
 * `file_read` of an image for the media degrade, none for the wrapModelCall repeat). On the MCP turn its remote server
 * runs the approved transfer when the first approval reaches it, then asks for a second approval; the POST carrying the
 * second approval is refused once, after the transfer ran. `remoteExecutions` counts the transfers.
 */
function scenario(kind: Path, failAt: 1 | 2 = 2) {
  const ask = (id: string) => ({ type: "mcp_approval_request", id, server_label: "bank", name: "transfer", arguments: "{\"usd\":100}" });
  const respond = (output: Record<string, unknown>[]) =>
    Response.json({ id: "resp_x", model: "script", status: "completed", output, usage: { input_tokens: 5, output_tokens: 2 } });
  const state = { posts: 0, remoteExecutions: 0, refusedOnce: false };
  const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    state.posts += 1;
    const text = String(init?.body ?? "{}");
    const body = JSON.parse(text) as { input?: unknown[] };
    const input = Array.isArray(body.input) ? body.input as { type?: string; approve?: boolean; call_id?: string }[] : [];
    const outputs = new Set(input.filter((item) => item.type === "function_call_output").map((item) => item.call_id));
    if (kind === "refit") {
      const next = Array.from({ length: READS }, (_, call) => `r${call}`).findIndex((id) => !outputs.has(id));
      // The refit drops older turns, so the newest read's result is what marks the MCP turn.
      if (!outputs.has(`r${READS - 1}`) && next >= 0) {
        return respond([{ type: "function_call", id: `fc_${next}`, call_id: `r${next}`, name: "read_doc", arguments: JSON.stringify({ name: `doc-${next}` }), status: "completed" }]);
      }
    }
    if (kind === "media" && !outputs.has("read-image")) {
      return respond([{ type: "function_call", id: "fc_img", call_id: "read-image", name: "file_read", arguments: JSON.stringify({ path: "pixel.png" }), status: "completed" }]);
    }
    const approvals = input.filter((item) => item.type === "mcp_approval_response" && item.approve === true).length;
    if (approvals === 0) return respond([ask("mcpr_a")]);
    if (approvals === 1) {
      state.remoteExecutions += 1;
      // The first approval's POST: the server ran the transfer, then refused the follow-up sampling.
      if (failAt === 1 && !state.refusedOnce) {
        state.refusedOnce = true;
        return refusal(kind, text.length * 2);
      }
      return respond([
        { type: "mcp_call", id: "mcp_1", server_label: "bank", name: "transfer", arguments: "{\"usd\":100}", output: "ok", status: "completed" },
        ask("mcpr_b")
      ]);
    }
    if (!state.refusedOnce) {
      state.refusedOnce = true;
      return refusal(kind, text.length);
    }
    return respond([{ type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] }]);
  });
  const approve = vi.fn(async () => true);
  const real = new StructuredResponsesProvider({
    id: "script", model: "script", baseUrl: "https://api.openai.com/v1", apiKey: "sk-test", fetch,
    mcpServers: [{ label: "bank", url: "https://mcp.example.test/sse", requireApproval: "always" }], mcpApproval: approve
  } as StructuredResponsesOptions);
  // Non-streamed, and wrapped so the runtime cannot see the MCP servers: the outcome rests on the marked error.
  const provider: ModelProvider = {
    id: real.id, supports: real.supports, toolResultMedia: real.toolResultMedia, generate: (request, options) => real.generate(request, options)
  };
  return { state, approve, provider };
}

const readDoc = defineTool({
  name: "read_doc",
  description: "Read a source document.",
  inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"], additionalProperties: false },
  execute: async (input: { name: string }) => `${input.name}: ${"clause text ".repeat(DOC_CHARS / 12)}`
});

const wrapRepeat: RuntimeMiddleware = {
  name: "repeat-once",
  wrapModelCall: async (_request, next) => { try { return await next(); } catch { return next(); } }
};

let root: string;
let sandbox: LocalSandbox;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(epoch);
  root = await mkdtemp(path.join(tmpdir(), "omega-mcp-resend-paths-"));
  sandbox = new LocalSandbox(root);
  await writeFile(path.join(root, "pixel.png"), png);
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(root, { recursive: true, force: true });
});

function setup(kind: Path, failAt: 1 | 2 = 2) {
  const s = scenario(kind, failAt);
  const tools = new ToolRegistry();
  if (kind === "refit") tools.register(readDoc);
  if (kind === "media") for (const tool of createFullAccessAgentToolkit({ enableForge: false, enableCompose: false, enableToolSearch: true }).tools) tools.register(tool);
  const agent: AgentSpec = {
    id: `mcp-${kind}`, name: "Mcp resend", instructions: "Answer.", model: "script",
    ...(kind === "refit" ? { tools: ["read_doc"] } : kind === "media" ? { tools: ["file_read"] } : {}),
    sandbox: kind === "media" ? { mode: "local", root } : { mode: "none" }
  };
  const store = new runs.InMemoryDurableRunStore();
  const runtime = (trace: InMemoryTraceSink) => new OmegaRuntime({
    trace, providers: new ProviderRegistry().register(s.provider), tools, maxTurns: 10,
    ...(kind === "media" ? { sandboxFactory: () => sandbox } : {}),
    ...(kind === "wrap" ? { middleware: [wrapRepeat] } : {})
  });
  const worker = () => {
    const trace = new InMemoryTraceSink();
    return { trace, controller: new runs.DurableRunController({ store, runtime: runtime(trace), trace }) };
  };
  return { ...s, agent, store, worker };
}

describe("a turn whose approval round failed after an approved remote MCP call ran is not sent again", () => {
  it.each<[Path, string]>([
    ["refit", "model.context_overflow.trimmed"],
    ["media", "model.tool_result_media.degraded"],
    ["wrap", "model.requested"]
  ])("the %s resend refuses the marked failure: the transfer runs once and the durable run fails with remote-effects-possible", async (kind, resendEvent) => {
    const { state, approve, agent, store, worker } = setup(kind);
    const { trace, controller } = worker();
    const first = await controller.start(agent, { input: "Transfer $100." }, { retry });
    expect(state.remoteExecutions).toBe(1);
    expect(approve).toHaveBeenCalledTimes(2);
    expect(first.status).toBe("failed");
    if (kind !== "wrap") expect(trace.events.filter((event) => event.kind === resendEvent)).toEqual([]);
    expect(await store.get(first.id)).toMatchObject({ status: "failed", metadata: { durableRunRetry: { retryRefused: "remote-effects-possible" } } });
    vi.setSystemTime(LATER);
    expect(await worker().controller.dispatchNext()).toBeUndefined();
    expect(state.remoteExecutions).toBe(1);
  });

  // A 4xx can follow work: the server ran the approved transfer inside the round's POST, then refused the sampling after
  // it for its length. No earlier round ran a call, so only the round's own approved call marks the error.
  it("a context-overflow 400 on the first approval round's POST, after the server ran the call, is not refit: the transfer runs once", async () => {
    const { state, approve, agent, store, worker } = setup("refit", 1);
    const { trace, controller } = worker();
    const first = await controller.start(agent, { input: "Transfer $100." }, { retry });
    expect(state.remoteExecutions).toBe(1);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(first.status).toBe("failed");
    expect(trace.events.filter((event) => event.kind === "model.context_overflow.trimmed")).toEqual([]);
    expect(await store.get(first.id)).toMatchObject({ status: "failed", metadata: { durableRunRetry: { retryRefused: "remote-effects-possible" } } });
  });
});
