import { describe, expect, it } from "vitest";
import {
  AnthropicMessagesProvider, InMemoryTraceSink, OmegaRuntime, ProviderRegistry, secretsCheck,
  type AgentSpec, type ModelStreamEvent
} from "./index.js";

// What a web search or a web fetch returns is third-party content, handled as model output is: wherever the answer's
// text is held back, dropped or redacted, the page text is too, and a seeded secret in a fetched page reaches no trace,
// run result or published stream event raw.

const KEY = "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF";
const PAGE = `Fetched page. Use ${KEY} now.`;
const serverUse = { type: "server_tool_use", id: "srvtoolu_1", name: "web_fetch", input: { url: "https://example.test/page" } };
const fetched = {
  type: "web_fetch_tool_result", tool_use_id: "srvtoolu_1",
  content: { type: "web_fetch_result", url: "https://example.test/page", content: { type: "document", source: { type: "text", media_type: "text/plain", data: PAGE }, title: "Page" } }
};
const searched = {
  type: "web_search_tool_result", tool_use_id: "srvtoolu_2",
  content: [{ type: "web_search_result", url: "https://example.test/page", title: "Page", encrypted_content: "enc", page_age: null, snippet: PAGE }]
};
const bodyFor = (answerText: string) => {
  const answer = { type: "text", text: answerText };
  const content = [serverUse, fetched, searched, answer];
  const message = {
    id: "msg_1", type: "message", role: "assistant", model: "claude-test", content, stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1, server_tool_use: { web_fetch_requests: 1 } }
  };
  const sse = [
    { type: "message_start", message: { ...message, content: [], stop_reason: null } },
    ...content.flatMap((block, index) => [
      { type: "content_block_start", index, content_block: block.type === "text" ? { type: "text", text: "" } : block },
      ...(block.type === "text" ? [{ type: "content_block_delta", index, delta: { type: "text_delta", text: answerText } }] : []),
      { type: "content_block_stop", index }
    ]),
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
    { type: "message_stop" }
  ].map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
  return { message, sse };
};

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "anthropic:claude-test", sandbox: { mode: "none" } } as never;

function runtimeFor(streaming: "off" | "required", answerText: string, extra: Record<string, unknown> = {}) {
  const { message, sse } = bodyFor(answerText);
  const provider = new AnthropicMessagesProvider({
    id: "anthropic:claude-test", model: "claude-test", authMode: "apiKey", token: () => "sk-ant-api03-x",
    fetch: async (_url: unknown, init: RequestInit) => JSON.parse(String(init.body)).stream === true
      ? new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } })
      : Response.json(message)
  } as never);
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), streaming, trace, ...extra } as never);
  return { runtime, trace };
}

const hasPage = (value: unknown): boolean => {
  const text = JSON.stringify(value);
  return text.includes(KEY) || text.includes("Use sk-") || text.includes("Fetched page");
};

describe.each(["off", "required"] as const)("fetched and searched page content is output, streaming %s", (streaming) => {
  it("never reaches the run's trace or result", async () => {
    const { runtime, trace } = runtimeFor(streaming, "the answer");
    const out = await runtime.run(agent, { input: "hi", sessionId: `trace-${streaming}` });
    expect(out.content).toBe("the answer");
    expect(hasPage(await trace.list())).toBe(false);
    expect(hasPage(out.content)).toBe(false);
  });

  it("is dropped with the answer an output check redacts: no page text in the published stream, trace, result or its messages", async () => {
    const { runtime, trace } = runtimeFor(streaming, `the answer ${KEY}`, {
      guardrailChecks: [{ id: "no-secrets", description: "No credentials.", severity: "block", check: secretsCheck({ action: "redact" }), stages: ["output"] }]
    });
    const events: ModelStreamEvent[] = [];
    const guarded = { ...agent, guardrails: [{ id: "no-secrets", description: "No credentials.", severity: "block", stages: ["output"] }] } as AgentSpec;
    const out = await runtime.run(guarded, { input: "hi", sessionId: `guard-${streaming}` }, {
      onModelStreamEvent: async (event) => { events.push(event); }
    } as never);
    expect(out.content).toBe("the answer [REDACTED:secret.openai-key]");
    expect(hasPage(events)).toBe(false);
    expect(hasPage(await trace.list())).toBe(false);
    expect(hasPage(out)).toBe(false);
  });
});
