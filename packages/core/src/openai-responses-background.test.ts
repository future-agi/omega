import { describe, expect, it } from "vitest";
import { StructuredResponsesProvider, type AgentSpec, type ModelRequest } from "./index.js";

// Responses background mode: POST with background:true, poll GET /responses/{id}, cancel on abort or timeout.
// Deterministic wire fixtures: a fake fetch, no network.

const agent: AgentSpec = { id: "a", name: "a", instructions: "x", model: "responses", sandbox: { mode: "none" } };
const request = (extra: Record<string, unknown> = {}): ModelRequest =>
  ({ agent, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"], ...extra } as never);
const done = {
  id: "resp_1", object: "response", status: "completed", model: "m",
  output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }],
  usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 }
};

function build(statuses: string[], extra: Record<string, unknown> = {}) {
  const calls: { method: string; url: string; body?: Record<string, any> }[] = [];
  let polls = 0;
  const provider = new StructuredResponsesProvider({
    id: "p", model: "gpt-5-mini", baseUrl: "https://gateway.example.test/v1", apiKey: "k", background: true,
    backgroundPoll: { intervalMs: 1 }, ...extra,
    fetch: async (url: unknown, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      const body = init?.body !== undefined ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url: String(url), ...(body !== undefined ? { body } : {}) });
      if (method === "POST" && String(url).endsWith("/responses")) return Response.json({ id: "resp_1", object: "response", status: "queued", output: [] });
      if (method === "POST" && String(url).endsWith("/cancel")) return Response.json({ id: "resp_1", status: "cancelled" });
      const status = statuses[Math.min(polls++, statuses.length - 1)]!;
      if (status === "completed") return Response.json(done);
      if (status === "failed") return Response.json({ id: "resp_1", object: "response", status, error: { code: "server_error", message: "boom" }, output: [] });
      return Response.json({ id: "resp_1", object: "response", status, output: [] });
    }
  } as never);
  return { provider, calls };
}

describe("OpenAI Responses background mode", () => {
  it("sends background and store", async () => {
    const { provider, calls } = build(["completed"]);
    await provider.generate(request());
    expect(calls[0]?.body?.background).toBe(true);
    expect(calls[0]?.body?.store).toBe(true);
  });

  it("polls until completed and returns the response with usage", async () => {
    const { provider, calls } = build(["queued", "in_progress", "completed"]);
    const response = await provider.generate(request());
    expect(response.content).toBe("ok");
    expect(response.usage?.totalTokens ?? response.usage?.outputTokens).toBeDefined();
    expect(calls.filter((call) => call.method === "GET").map((call) => call.url)).toEqual(Array(3).fill("https://gateway.example.test/v1/responses/resp_1"));
  });

  it("raises an error for a failed response", async () => {
    const { provider } = build(["in_progress", "failed"]);
    await expect(provider.generate(request())).rejects.toThrow(/boom/);
  });

  it("cancels and rejects when the run aborts mid-poll", async () => {
    const { provider, calls } = build(["in_progress"], { backgroundPoll: { intervalMs: 5 } });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await expect(provider.generate(request({ signal: controller.signal }))).rejects.toThrow();
    expect(calls.some((call) => call.method === "POST" && call.url.endsWith("/responses/resp_1/cancel"))).toBe(true);
  });

  it("cancels and throws when timeoutMs passes", async () => {
    const { provider, calls } = build(["in_progress"], { backgroundPoll: { intervalMs: 1, timeoutMs: 15 } });
    await expect(provider.generate(request())).rejects.toThrow(/timed out/);
    expect(calls.some((call) => call.url.endsWith("/responses/resp_1/cancel"))).toBe(true);
  });

  it("refuses background with store false or with streaming before dispatch", async () => {
    expect(() => build(["completed"], { store: false })).toThrow(TypeError);
    const streamed = build(["completed"]);
    await expect((async () => { for await (const _ of streamed.provider.stream(request())) { /* drain */ } })()).rejects.toThrow(TypeError);
    expect(streamed.calls).toHaveLength(0);
  });

  it("leaves the body unchanged when background is unset", async () => {
    const { provider, calls } = build(["completed"], { background: undefined });
    await provider.generate(request());
    expect("background" in calls[0]!.body!).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("maps a background final status of incomplete like the synchronous path", async () => {
    const incomplete = {
      ...done, status: "incomplete", incomplete_details: { reason: "max_output_tokens" }
    };
    const sync = new StructuredResponsesProvider({
      id: "p", model: "gpt-5-mini", baseUrl: "https://gateway.example.test/v1", apiKey: "k",
      fetch: async () => Response.json(incomplete)
    } as never);
    const background = new StructuredResponsesProvider({
      id: "p", model: "gpt-5-mini", baseUrl: "https://gateway.example.test/v1", apiKey: "k", background: true,
      backgroundPoll: { intervalMs: 1 },
      fetch: async (_url: unknown, init?: RequestInit) =>
        Response.json(init?.method === "POST" ? { id: "resp_1", object: "response", status: "queued", output: [] } : incomplete)
    } as never);
    const expected = await sync.generate(request());
    const actual = await background.generate(request());
    expect(actual.content).toBe(expected.content);
    expect(actual.finishReason).toBe(expected.finishReason);
    expect(actual.usage).toEqual(expected.usage);
  });

  it("does not honour a status inherited from a prototype when polling", async () => {
    const { status: _status, ...withoutStatus } = done;
    const text = (value: unknown): Response => new Response(JSON.stringify(value), { status: 200, statusText: "OK", headers: {} });
    const provider = new StructuredResponsesProvider({
      id: "p", model: "gpt-5-mini", baseUrl: "https://gateway.example.test/v1", apiKey: "k", background: true,
      backgroundPoll: { intervalMs: 1, timeoutMs: 300 },
      fetch: async (_url: unknown, init?: RequestInit) =>
        text(init?.method === "POST" ? { id: "resp_1", object: "response", status: "queued", output: [] } : withoutStatus)
    } as never);
    // The poll body has no own status; an inherited "in_progress" must not keep the poll running.
    (Object.prototype as Record<string, unknown>).status = "in_progress";
    try {
      const response = await provider.generate(request());
      expect(response.content).toBe("ok");
    } finally {
      delete (Object.prototype as Record<string, unknown>).status;
    }
  });
});
