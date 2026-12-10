import { describe, expect, it, vi } from "vitest";
import { agent, createOmega, runAgent } from "./framework.js";
import { withCallBudget } from "./testing/call-budget.js";
import { createProviderFromModel } from "./models.js";
import { markTestFetch } from "./test-fetch-mark.js";

/** A vendor that answers each request from a script: an HTTP error with a body, or (status 200) a streamed chat completion. */
function scriptedVendor(steps: Array<{ status: number; body?: unknown; headers?: Record<string, string> }>) {
  const seen: string[] = [];
  const fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    seen.push(String(init?.body ?? ""));
    const streaming = JSON.parse(String(init?.body ?? "{}")).stream === true;
    const step = steps[Math.min(seen.length - 1, steps.length - 1)]!;
    if (step.status === 200 && !streaming) {
      return new Response(JSON.stringify({ id: "c1", model: "m", choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "hello after retry" } }], usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 } }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (step.status === 200) {
      const chunk = (delta: unknown, finish: string | null) => `data: ${JSON.stringify({ id: "c1", model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      const usage = `data: ${JSON.stringify({ id: "c1", model: "m", choices: [], usage: { prompt_tokens: 3, completion_tokens: 3, total_tokens: 6 } })}\n\n`;
      return new Response(chunk({ role: "assistant", content: "hello after retry" }, null) + chunk({}, "stop") + usage + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    }
    return new Response(JSON.stringify(step.body ?? {}), { status: step.status, headers: { "content-type": "application/json", ...step.headers } });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, seen };
}
const spec = agent({ id: "a", name: "a", instructions: "x", model: "groq:test-model", tools: [] });
/** runAgent with no providers: it builds the vendor route itself, on the global fetch (marked as a test's stand-in). */
async function run(vendor: ReturnType<typeof scriptedVendor>, env: Record<string, string> = {}) {
  const previous = { key: process.env.GROQ_API_KEY, retry: process.env.OMEGA_MODEL_RETRY };
  process.env.GROQ_API_KEY = "k";
  if (env.OMEGA_MODEL_RETRY !== undefined) process.env.OMEGA_MODEL_RETRY = env.OMEGA_MODEL_RETRY; else delete process.env.OMEGA_MODEL_RETRY;
  vi.stubGlobal("fetch", markTestFetch(vendor.fetch));
  try {
    return await runAgent(spec, "hi");
  } finally {
    vi.unstubAllGlobals();
    if (previous.key === undefined) delete process.env.GROQ_API_KEY; else process.env.GROQ_API_KEY = previous.key;
    if (previous.retry === undefined) delete process.env.OMEGA_MODEL_RETRY; else process.env.OMEGA_MODEL_RETRY = previous.retry;
  }
}

describe("models and providers: a real vendor route through runAgent", () => {
  it("a 429 followed by a 200 succeeds, with exactly two requests sent", async () => {
    const v = scriptedVendor([{ status: 429, body: { error: { message: "slow down" } }, headers: { "retry-after": "0" } }, { status: 200 }]);
    const out = await run(v, { OMEGA_MODEL_RETRY: "on" });
    expect(out.content).toBe("hello after retry");
    expect(v.seen).toHaveLength(2);
  });

  it("a 503 followed by a 200 succeeds", async () => {
    const v = scriptedVendor([{ status: 503, body: { error: { message: "busy" } }, headers: { "retry-after": "0" } }, { status: 200 }]);
    expect((await run(v, { OMEGA_MODEL_RETRY: "on" })).content).toBe("hello after retry");
    expect(v.seen).toHaveLength(2);
  });

  it("a 401 is not retried and reports the vendor's message", async () => {
    const v = scriptedVendor([{ status: 401, body: { error: { message: "bad key" } } }]);
    await expect(run(v, { OMEGA_MODEL_RETRY: "on" })).rejects.toThrow(/bad key|401/);
    expect(v.seen).toHaveLength(1);
  });
});

describe("models and providers: Bedrock reports its own HTTP error", () => {
  it("a streamed call refused with a JSON body names Bedrock's message, never an event-stream decode error", async () => {
    const fetch = (async () => new Response(JSON.stringify({ message: "The security token included in the request is expired" }), {
      status: 403, headers: { "content-type": "application/json", "x-amzn-errortype": "ExpiredTokenException:http://internal.amazon.com/" }
    })) as unknown as typeof globalThis.fetch;
    const bedrock = createProviderFromModel("bedrock:amazon.nova-lite-v1:0", { env: { AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "AKIDEXAMPLE", AWS_SECRET_ACCESS_KEY: "secret" }, fetch });
    const request = { agent: { id: "a", name: "a", instructions: "x", model: "m" }, messages: [{ role: "user", content: "hi" }], tools: [] } as never;
    for (const call of [() => bedrock.generate(request), async () => { for await (const _ of bedrock.stream!(request)) void _; }]) {
      const error = await call().then(() => undefined, (e: Error) => e);
      expect(error?.message).toMatch(/403 ExpiredTokenException .*security token included in the request is expired/);
      expect(error?.message).not.toMatch(/prelude checksum/);
    }
  });
});

describe("middleware and wrappers: the default vendor retry with the call budget", () => {
  it("a 429 and a 503 before a 200 cost three requests on the wire but one counted call; a fourth call is refused", async () => {
    const v = scriptedVendor([{ status: 429, headers: { "retry-after": "0" } }, { status: 503, headers: { "retry-after": "0" } }, { status: 200 }]);
    const budgeted = withCallBudget(createProviderFromModel("groq:test-model", { env: { GROQ_API_KEY: "k" }, fetch: v.fetch, retry: true }), { maxCalls: 1 });
    const app = createOmega({ providers: [budgeted], agents: [{ id: "a", name: "a", instructions: "x", model: budgeted.id, tools: [] }], defaultAgent: "a" });
    const out = await app.run("hi");
    expect(out.content).toBe("hello after retry");
    expect(v.seen).toHaveLength(3);
    expect(budgeted.calls).toBe(1);
    await expect(app.run("again")).rejects.toThrow(/call|budget|limit/i);
    expect(v.seen).toHaveLength(3);
  });

  it("runAgent sends a 429 again by default, and reports the first one under OMEGA_MODEL_RETRY=off (as the docs say)", async () => {
    const v = scriptedVendor([{ status: 429, body: { error: { message: "slow down" } }, headers: { "retry-after": "0" } }, { status: 200 }]);
    expect((await run(v)).content).toBe("hello after retry");
    expect(v.seen).toHaveLength(2);
    const off = scriptedVendor([{ status: 429, body: { error: { message: "slow down" } }, headers: { "retry-after": "0" } }, { status: 200 }]);
    await expect(run(off, { OMEGA_MODEL_RETRY: "off" })).rejects.toThrow(/429/);
    expect(off.seen).toHaveLength(1);
  });

  it("a providerFromModel the host supplies is its own: no retry is added (here it turns its own off)", async () => {
    const v = scriptedVendor([{ status: 429, body: { error: { message: "slow down" } }, headers: { "retry-after": "0" } }, { status: 200 }]);
    await expect(runAgent(spec, "hi", { providerFromModel: (m) => createProviderFromModel(m, { env: { GROQ_API_KEY: "k" }, fetch: v.fetch, retry: false }) })).rejects.toThrow(/429/);
    expect(v.seen).toHaveLength(1);
  });
});
