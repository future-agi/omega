import { describe, expect, it } from "vitest";
import { AnthropicMessagesProvider, StructuredResponsesProvider, createAnthropicMessageBatches, type AgentSpec, type ModelRequest } from "./index.js";

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "m", sandbox: { mode: "none" } };
const req = (): ModelRequest => ({ agent, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] } as never);

const completed = {
  id: "resp_1", object: "response", status: "completed", model: "m",
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] }],
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 }
};
const unverified = () => Response.json({ error: {
  message: "Your organization must be verified to generate reasoning summaries. Param: reasoning.summary",
  type: "invalid_request_error", param: "reasoning.summary", code: "unsupported_value" } }, { status: 400 });

function responses(extra: Record<string, unknown>, script: Array<() => Response> = []) {
  const bodies: Record<string, any>[] = [];
  const provider = new StructuredResponsesProvider({
    id: "openai-responses:m", model: "m", baseUrl: "https://api.openai.com/v1", apiKey: "k", reasoningEffort: "low",
    fetch: async (_url: unknown, init: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      const next = script.shift();
      return next !== undefined ? next() : Response.json(completed);
    },
    ...extra
  } as never);
  return { provider, bodies };
}

describe("OpenAI Responses reasoning summary edges", () => {
  it("does not retry the unverified-organization 400 when the caller set reasoningSummary", async () => {
    const { provider, bodies } = responses({ reasoningSummary: "detailed" }, [unverified]);
    await expect(provider.generate(req())).rejects.toThrow(/400/);
    expect(bodies).toHaveLength(1);
    expect(bodies[0]?.reasoning.summary).toBe("detailed");
  });

  it("sends no default summary to a plain http api.openai.com base", async () => {
    const { provider, bodies } = responses({ baseUrl: "http://api.openai.com/v1" });
    await provider.generate(req());
    expect(bodies[0]?.reasoning?.summary).toBeUndefined();
  });
});

const MSG = { id: "msg", type: "message", role: "assistant", model: "claude-test", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };
const BATCH = () => Response.json({ id: "msgbatch_1", type: "message_batch", processing_status: "in_progress", request_counts: {}, created_at: "t", expires_at: "t" });

function anthropic(script: Array<() => Response>, extra: Record<string, unknown> = {}) {
  const sent: { url: string; body: any }[] = [];
  const provider = new AnthropicMessagesProvider({
    id: "anthropic-edges", model: "claude-test", authMode: "apiKey", token: () => "sk-ant-api03-x", ...extra,
    fetch: (async (url: string, init: RequestInit) => {
      sent.push({ url: String(url), body: JSON.parse(String(init.body)) });
      const next = script.shift();
      return next !== undefined ? next() : Response.json(MSG);
    }) as unknown as typeof fetch
  } as never);
  return { provider, sent };
}
const refuse = () => Response.json({ type: "error", error: { type: "invalid_request_error", message: "web_search refused" } }, { status: 400 });
const unauthorized = () => Response.json({ type: "error", error: { type: "authentication_error", message: "bad key" } }, { status: 401 });
const names = (body: any): string[] => (body.tools ?? []).map((tool: any) => tool.name);

describe("Anthropic provider defaults edges", () => {
  it("keeps the refused default dropped when the retry fails with a non-400", async () => {
    const { provider, sent } = anthropic([refuse, unauthorized]);
    await expect(provider.generate(req())).rejects.toThrow();
    expect(names(sent[0]!.body)).toContain("web_search");
    expect(names(sent[1]!.body)).not.toContain("web_search");
    await provider.generate(req());
    expect(names(sent[2]!.body)).not.toContain("web_search");
  });

  it("leaves the default server tools out of batch params and sends explicit ones", async () => {
    const plain = anthropic([BATCH]);
    await createAnthropicMessageBatches(plain.provider).create([{ customId: "a", request: req() }]);
    const sentPlain = plain.sent[0]!.body.requests[0].params;
    expect(names(sentPlain)).not.toContain("web_search");
    expect(names(sentPlain)).not.toContain("web_fetch");

    const explicit = anthropic([BATCH], { serverTools: { webSearch: {} } });
    await createAnthropicMessageBatches(explicit.provider).create([{ customId: "a", request: req() }]);
    expect(names(explicit.sent[0]!.body.requests[0].params)).toContain("web_search");
  });
});
