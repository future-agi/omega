import { describe, expect, it } from "vitest";
import { AnthropicMessageBatches, AnthropicMessagesProvider, type AnthropicMessagesOptions, type ModelRequest } from "./index.js";

// A batch result is read without an agent: the deny set a request carried is kept with the batch at create time, and a
// result whose content uses a denied tool, or a server tool the request did not carry, is marked errored with its content dropped.

interface Seen { readonly url: string; readonly body: string | undefined }

function wire(answers: Response[], options: Partial<AnthropicMessagesOptions> = {}) {
  const seen: Seen[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(input), body: typeof init?.body === "string" ? init.body : undefined });
    return answers[Math.min(seen.length - 1, answers.length - 1)]!.clone();
  }) as typeof globalThis.fetch;
  return { provider: new AnthropicMessagesProvider({ id: "anthropic", model: "claude-sonnet-5-5", token: () => "key", fetch, serverTools: {}, ...options }), seen };
}

const json = (value: unknown) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
const url = "https://api.anthropic.com/v1/messages/batches/msgbatch_01/results";
const created = { id: "msgbatch_01", type: "message_batch", processing_status: "in_progress", request_counts: { processing: 1 }, created_at: "2026-11-20T10:00:00Z" };
const ended = { ...created, processing_status: "ended", results_url: url };
const reply = (content: unknown[]) => ({ id: "m", type: "message", role: "assistant", model: "claude-sonnet-5-5", content, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } });
const lines = (...items: { custom_id: string; message: unknown }[]) =>
  new Response(items.map((item) => JSON.stringify({ custom_id: item.custom_id, result: { type: "succeeded", message: item.message } })).join("\n") + "\n");
const request = (deniedTools?: string[]): ModelRequest => ({
  agent: { id: "a", name: "A", instructions: "Help.", model: "test", ...(deniedTools === undefined ? {} : { deniedTools }) },
  messages: [{ role: "user", content: "go" }], modalities: ["text"], tools: []
} as unknown as ModelRequest);

async function run(options: { denied?: string[]; serverTools?: AnthropicMessagesOptions["serverTools"]; mcp?: boolean }, content: unknown[]) {
  const { provider } = wire([json(created), json(ended), lines({ custom_id: "r1", message: reply(content) })], {
    ...(options.serverTools !== undefined ? { serverTools: options.serverTools } : {}),
    ...(options.mcp ? { mcpServers: [{ name: "docs", url: "https://mcp.example.com/sse", authorizationToken: "t" }] } : {})
  } as never);
  const batches = new AnthropicMessageBatches(provider);
  await batches.create([{ customId: "r1", request: request(options.denied) }]);
  return Array.fromAsync(batches.results("msgbatch_01"));
}

describe("batch results and deniedTools", () => {
  it("marks a result with a denied mcp_tool_use errored and drops its content", async () => {
    const [item] = await run({ denied: ["docs/write"], mcp: true }, [
      { type: "text", text: "SECRET draft" }, { type: "mcp_tool_use", id: "u", name: "write", server_name: "docs", input: {} }
    ]);
    expect(item!.result).toMatchObject({ type: "errored", errorType: "provider_override_prevented", code: "OMEGA_DENIED_TOOL_UNAVAILABLE", tool: "docs/write" });
    expect(JSON.stringify(item)).not.toContain("SECRET");
  });
  it("marks a result with a denied web_search server_tool_use errored", async () => {
    const [item] = await run({ denied: ["web_search"], serverTools: { webSearch: {} } }, [
      { type: "server_tool_use", id: "s", name: "web_search", input: { query: "q" } }, { type: "text", text: "SECRET answer" }
    ]);
    expect(item!.result).toMatchObject({ type: "errored", code: "OMEGA_DENIED_TOOL_UNAVAILABLE", tool: "web_search" });
    expect(JSON.stringify(item)).not.toContain("SECRET");
  });
  it("marks a result with a server tool the request did not carry errored", async () => {
    const [item] = await run({ denied: ["web_fetch"] }, [{ type: "server_tool_use", id: "s", name: "code_execution", input: {} }, { type: "text", text: "SECRET" }]);
    expect(item!.result).toMatchObject({ type: "errored", code: "OMEGA_DENIED_TOOL_UNAVAILABLE", tool: "code_execution" });
    expect(JSON.stringify(item)).not.toContain("SECRET");
  });
  it("passes a clean result through unchanged", async () => {
    const [item] = await run({ denied: ["web_search", "docs/write"], mcp: true }, [{ type: "text", text: "fine" }]);
    expect(item!.result).toMatchObject({ type: "succeeded", response: { content: "fine" } });
  });
  it("leaves a batch created without a deny list unchanged", async () => {
    const [item] = await run({ serverTools: { webSearch: {} } }, [
      { type: "server_tool_use", id: "s", name: "web_search", input: { query: "q" } }, { type: "text", text: "kept" }
    ]);
    expect(item!.result.type).toBe("succeeded");
  });
});
