import { describe, expect, it, vi } from "vitest";
import { createProviderFromModel, type CreateProviderFromModelOptions, type ModelRequest } from "./index.js";

// createProviderFromModel passes the Responses-only options (mcpServers, mcpApproval, background, backgroundPoll)
// to the OpenAI Responses route and refuses them on every other route. Deterministic wire fixtures: a stub fetch.

const TOKEN = "mcp-token-not-real";
const request: ModelRequest = {
  agent: { id: "a", name: "A", instructions: "Answer.", model: "openai:gpt-5-mini" },
  messages: [{ role: "user", content: "Roll a die." }],
  modalities: ["text"]
};
const MESSAGE = { type: "message", id: "msg_1", role: "assistant", status: "completed", content: [{ type: "output_text", text: "done", annotations: [] }] };
const ASK = { type: "mcp_approval_request", id: "mcpr_1", server_label: "dice", name: "roll", arguments: "{\"sides\":6}" };
const SERVER = { label: "dice", url: "https://mcp.example.test/sse", authorization: TOKEN, requireApproval: "always" as const };
const usage = { input_tokens: 3, output_tokens: 2, total_tokens: 5 };

type Call = { method: string; url: string; body?: Record<string, any> };

function stub(respond: (call: Call, n: number) => Response) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const call: Call = { method: init?.method ?? "GET", url: String(url), ...(init?.body !== undefined ? { body: JSON.parse(String(init.body)) } : {}) };
    calls.push(call);
    return respond(call, calls.length);
  }) as unknown as typeof fetch;
  return { calls, fetch };
}

const complete = (output: unknown[]) => Response.json({ id: "resp_1", model: "m", status: "completed", output, usage });

describe("createProviderFromModel Responses options", () => {
  it("sends mcpServers as the mcp tool, with the authorization only in the body", async () => {
    const t = stub(() => complete([MESSAGE]));
    await createProviderFromModel("openai:gpt-5-mini", { apiKey: "sk-test", fetch: t.fetch, mcpServers: [SERVER] }).generate(request);
    expect(t.calls[0]!.body!.tools).toEqual([
      { type: "mcp", server_label: "dice", server_url: SERVER.url, require_approval: "always", authorization: TOKEN }
    ]);
  });

  it("keeps the authorization out of a thrown provider error", async () => {
    const t = stub(() => Response.json({ error: { message: "bad" } }, { status: 400 }));
    const error = await createProviderFromModel("openai:gpt-5-mini", { apiKey: "sk-test", fetch: t.fetch, retry: false, mcpServers: [SERVER] }).generate(request).then(() => undefined, (e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message) + String((error as Error).stack)).not.toContain(TOKEN);
  });

  it("sends background and store and polls GET /responses/{id} until completed", async () => {
    const t = stub((call, n) => call.method === "POST"
      ? Response.json({ id: "resp_1", status: "queued", output: [] })
      : n < 3 ? Response.json({ id: "resp_1", status: "in_progress", output: [] }) : complete([MESSAGE]));
    const response = await createProviderFromModel("openai:gpt-5-mini", {
      apiKey: "sk-test", fetch: t.fetch, retry: false, background: true, backgroundPoll: { intervalMs: 1 }
    }).generate(request);
    expect(response.content).toBe("done");
    expect(t.calls[0]!.body).toMatchObject({ background: true, store: true });
    expect(t.calls.filter((call) => call.method === "GET").map((call) => call.url)).toEqual(Array(2).fill("https://api.openai.com/v1/responses/resp_1"));
  });

  it("calls the mcpApproval handler once for one approval request", async () => {
    const t = stub((_call, n) => complete(n === 1 ? [ASK] : [MESSAGE]));
    const mcpApproval = vi.fn(async () => true);
    await createProviderFromModel("openai:gpt-5-mini", { apiKey: "sk-test", fetch: t.fetch, mcpServers: [SERVER], mcpApproval }).generate(request);
    expect(mcpApproval).toHaveBeenCalledTimes(1);
    expect(t.calls).toHaveLength(2);
    expect(t.calls[1]!.body!.input.at(-1)).toEqual({ type: "mcp_approval_response", approval_request_id: "mcpr_1", approve: true });
  });

  it("builds the same provider and first request body when none of the options is set", async () => {
    const t = stub(() => complete([MESSAGE]));
    await createProviderFromModel("openai:gpt-5-mini", { apiKey: "sk-test", fetch: t.fetch }).generate(request);
    const body = t.calls[0]!.body!;
    expect(Object.keys(body).filter((key) => ["tools", "background", "store"].includes(key))).toEqual([]);
    expect(body.model).toBe("gpt-5-mini");
  });

  const options: readonly [string, CreateProviderFromModelOptions][] = [
    ["mcpServers", { mcpServers: [SERVER] }],
    ["mcpApproval", { mcpApproval: async () => true }],
    ["background", { background: true }],
    ["backgroundPoll", { backgroundPoll: { intervalMs: 1 } }]
  ];
  const routes: readonly [string, string, CreateProviderFromModelOptions][] = [
    ["a Chat Completions vendor", "groq:openai/gpt-oss-120b", {}],
    ["openrouter", "openrouter:openai/gpt-5-mini", {}],
    ["anthropic", "anthropic:claude-sonnet-4-6", {}],
    ["the one-key gateway route", "openai:gpt-5-mini", { oneKey: true, env: { AGENTCC_API_KEY: "sk-agentcc-not-a-real-key-0001" } }]
  ];
  for (const [routeName, spec, extra] of routes) {
    for (const [name, option] of options) {
      it(`refuses ${name} on ${routeName} at build time with no request`, () => {
        const t = stub(() => complete([MESSAGE]));
        const build = () => createProviderFromModel(spec, { fetch: t.fetch, ...(extra.oneKey === true ? {} : { apiKey: "sk-test" }), ...extra, ...option });
        expect(build).toThrow(TypeError);
        expect(build).toThrow(new RegExp(`${name}.*OpenAI Responses route`));
        expect(t.calls).toHaveLength(0);
      });
    }
  }

  it("does not put the authorization in the refusal", () => {
    expect(() => createProviderFromModel("groq:openai/gpt-oss-120b", { apiKey: "k", mcpServers: [SERVER] })).toThrow(/^(?!.*mcp-token-not-real)/s);
  });
});
