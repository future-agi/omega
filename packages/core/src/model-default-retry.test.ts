import { describe, expect, it } from "vitest";
import { createProviderFromModel } from "./models.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { withCallBudget } from "./testing/call-budget.js";

const ok = () =>
  new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }), {
    status: 200,
    headers: { "content-type": "application/json" }
  });
const limited = (headers: Record<string, string> = {}) =>
  new Response('{"error":{"message":"Rate limit reached for model"}}', { status: 429, headers: { "content-type": "application/json", ...headers } });
const request = { messages: [{ role: "user", content: "hi" }] } as never;

function stub(replies: (() => Response)[]) {
  const seen: string[] = [];
  const fetchImpl = (async (url: string | URL | Request) => {
    seen.push(String(url));
    return (replies[Math.min(seen.length - 1, replies.length - 1)] as () => Response)();
  }) as typeof fetch;
  return { fetchImpl, seen };
}

describe("createProviderFromModel retries rate limits by default", () => {
  it("answers 429 then 200 with the answer, after waiting out Retry-After", async () => {
    const { fetchImpl, seen } = stub([() => limited({ "retry-after": "0" }), ok]);
    const provider = createProviderFromModel("groq:openai/gpt-oss-20b", { apiKey: "k", fetch: fetchImpl, retry: { baseDelayMs: 1 } });
    const response = await provider.generate(request);
    expect(response.content).toBe("hello");
    expect(seen).toHaveLength(2);
  });

  it("honours Retry-After as a floor and refuses to wait past the cap", async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    const { fetchImpl } = stub([() => limited({ "retry-after": "5" }), ok]);
    const provider = createProviderFromModel("groq:openai/gpt-oss-20b", { apiKey: "k", fetch: fetchImpl, retry: { sleep } });
    await provider.generate(request);
    expect(waits).toEqual([5000]);

    const day = stub([() => limited({ "retry-after": "86400" })]);
    const capped = createProviderFromModel("groq:openai/gpt-oss-20b", { apiKey: "k", fetch: day.fetchImpl, retry: { sleep } });
    await expect(capped.generate(request)).rejects.toThrow(/failed: 429 .*Rate limit reached for model/);
    expect(day.seen).toHaveLength(1);
  });

  it("after the last attempt the error still carries the vendor's message", async () => {
    const { fetchImpl, seen } = stub([() => limited()]);
    const provider = createProviderFromModel("openai:gpt-4o-mini", { apiKey: "k", fetch: fetchImpl, retry: { maxRetries: 2, baseDelayMs: 1 } });
    await expect(provider.generate(request)).rejects.toThrow('Model provider openai:gpt-4o-mini failed: 429 {"error":{"message":"Rate limit reached for model"}}');
    expect(seen).toHaveLength(3);
  });

  it("wrapping a default provider again to tune it keeps the 429 retry", async () => {
    const { fetchImpl, seen } = stub([() => limited(), () => limited(), ok]);
    const base = createProviderFromModel("groq:openai/gpt-oss-20b", { apiKey: "k", fetch: fetchImpl });
    const tuned = createRetryingModelProvider(base, { maxRetries: 4, baseDelayMs: 1 });
    expect((await tuned.generate(request)).content).toBe("hello");
    expect(seen).toHaveLength(3);
  });

  it("does not retry a client error, and `retry: false` sends one request", async () => {
    const bad = stub([() => new Response('{"error":{"message":"bad key"}}', { status: 401 })]);
    await expect(createProviderFromModel("openai:gpt-4o-mini", { apiKey: "k", fetch: bad.fetchImpl }).generate(request)).rejects.toThrow(/401/);
    expect(bad.seen).toHaveLength(1);
    const off = stub([() => limited()]);
    await expect(createProviderFromModel("openai:gpt-4o-mini", { apiKey: "k", fetch: off.fetchImpl, retry: false }).generate(request)).rejects.toThrow(/429/);
    expect(off.seen).toHaveLength(1);
  });

  it("a stream that fails before its first chunk is retried", async () => {
    const sse = () => new Response('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\ndata: [DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } });
    const { fetchImpl, seen } = stub([() => limited(), sse]);
    const provider = createProviderFromModel("groq:openai/gpt-oss-20b", { apiKey: "k", fetch: fetchImpl, retry: { baseDelayMs: 1 } });
    const kinds: string[] = [];
    for await (const event of provider.stream!(request)) kinds.push(event.kind);
    expect(seen).toHaveLength(2);
    expect(kinds).toContain("model.stream.delta");
  });

  it("withCallBudget counts logical calls, not the attempts a retry made", async () => {
    const { fetchImpl, seen } = stub([() => limited(), () => limited(), ok]);
    const budgeted = withCallBudget(createProviderFromModel("groq:openai/gpt-oss-20b", { apiKey: "k", fetch: fetchImpl, retry: { baseDelayMs: 1 } }), { maxCalls: 1, label: "t" });
    await budgeted.generate(request);
    expect(seen).toHaveLength(3);
    expect(budgeted.calls).toBe(1);
  });
});
