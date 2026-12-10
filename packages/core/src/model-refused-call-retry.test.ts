// The refused-call retry of createProviderFromModel, case by case. These cases were written for the fetch-level
// retry module-hardening added (`retryRefusedCalls`); launch/6 keeps one retry, live-sweep's provider-level
// default (429 unless a spent quota, 408, 409, 502, 503, 504, 529; never 500 or a network failure), and every case
// now runs against it.
import { describe, expect, it, vi } from "vitest";
import { ModelProviderHttpError, retryAfterMsFromHeaders } from "./model-provider-http-error.js";
import { modelRetryEnabled } from "./model-retry.js";
import { createProviderFromModel, type CreateProviderFromModelOptions } from "./models.js";
import { markTestFetch } from "./test-fetch-mark.js";

const answer = () =>
  new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }), { status: 200, headers: { "content-type": "application/json" } });
const reply = (status: number, headers: Record<string, string> = {}) => (status === 200 ? answer() : new Response(`status ${status}`, { status, headers }));
function sequence(statuses: Array<number | [number, Record<string, string>]>) {
  const calls: number[] = [];
  const bodies: unknown[] = [];
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const step = statuses[Math.min(calls.length, statuses.length - 1)]!;
    const [status, headers] = typeof step === "number" ? [step, {}] : step;
    calls.push(status);
    bodies.push(init?.body);
    return reply(status, headers);
  }) as typeof globalThis.fetch;
  return { fetch, calls, bodies };
}
const waits = () => { const log: number[] = []; return { log, sleep: async (ms: number) => { log.push(ms); } }; };
const request = (model: string, signal?: AbortSignal) =>
  ({ agent: { id: "a", name: "a", instructions: "x", model }, messages: [{ role: "user", content: "hi" }], tools: [], ...(signal !== undefined ? { signal } : {}) }) as never;
const env = { GROQ_API_KEY: "k" };
const groq = (fetch: typeof globalThis.fetch, retry: CreateProviderFromModelOptions["retry"] = {}) => createProviderFromModel("groq:m", { env, fetch, retry });

describe("a refused call is sent again", () => {
  it("retries 408, 409, 429, 502, 503, 504 and 529 and returns the first accepted answer", async () => {
    for (const refused of [408, 409, 429, 502, 503, 504, 529]) {
      const s = sequence([refused, 200]);
      const w = waits();
      expect((await groq(s.fetch, { sleep: w.sleep }).generate(request("groq:m"))).content).toBe("ok");
      expect(s.calls).toEqual([refused, 200]);
      expect(w.log).toHaveLength(1);
    }
  });

  it.each([400, 401, 403, 404, 422, 500, 501])("never retries status %i", async (status) => {
    const s = sequence([status, 200]);
    await expect(groq(s.fetch, { sleep: waits().sleep }).generate(request("groq:m"))).rejects.toThrow(new RegExp(`${status}`));
    expect(s.calls).toHaveLength(1);
  });

  it("a 429 that says the quota is spent is not retried", async () => {
    const quota = (async () => new Response('{"error":{"message":"You exceeded your current quota"}}', { status: 429 })) as typeof globalThis.fetch;
    let n = 0;
    const counted = (async (...args: Parameters<typeof globalThis.fetch>) => { n += 1; return quota(...args); }) as typeof globalThis.fetch;
    await expect(groq(counted, { sleep: waits().sleep }).generate(request("groq:m"))).rejects.toThrow(/quota/);
    expect(n).toBe(1);
  });

  it("gives up after maxRetries and throws the last refusal with the vendor's status and message", async () => {
    const s = sequence([429]);
    const error = await groq(s.fetch, { maxRetries: 2, sleep: waits().sleep }).generate(request("groq:m")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect((error as ModelProviderHttpError).status).toBe(429);
    expect((error as Error).message).toContain("status 429");
    expect(s.calls).toHaveLength(3);
  });

  it("maxRetries 0 sends once", async () => {
    const s = sequence([503, 200]);
    await expect(groq(s.fetch, { maxRetries: 0, sleep: waits().sleep }).generate(request("groq:m"))).rejects.toThrow(/503/);
    expect(s.calls).toHaveLength(1);
  });

  it("waits Retry-After when it asks for longer than the backoff, else exponential backoff", async () => {
    const s = sequence([[429, { "retry-after": "2" }], 503, 503, 200]);
    const w = waits();
    await groq(s.fetch, { maxRetries: 4, baseDelayMs: 100, maxDelayMs: 5_000, sleep: w.sleep }).generate(request("groq:m"));
    expect(w.log).toEqual([2_000, 100 * 2 ** 1, 100 * 2 ** 2]);
  });

  it("a Retry-After longer than maxRetryAfterMs is not waited out: the refusal is thrown at once", async () => {
    const s = sequence([[429, { "retry-after": "9999" }], 200]);
    const w = waits();
    await expect(groq(s.fetch, { sleep: w.sleep }).generate(request("groq:m"))).rejects.toThrow(/429/);
    expect(s.calls).toEqual([429]);
    expect(w.log).toEqual([]);
  });

  it("sends the same request body on every attempt", async () => {
    const s = sequence([429, 200]);
    await groq(s.fetch, { sleep: waits().sleep }).generate(request("groq:m"));
    expect(s.bodies).toHaveLength(2);
    expect(s.bodies[1]).toEqual(s.bodies[0]);
  });

  it("an abort during the wait rejects and sends no further request", async () => {
    const s = sequence([429, 200]);
    const c = new AbortController();
    const run = groq(s.fetch, { baseDelayMs: 60_000, maxDelayMs: 60_000 }).generate(request("groq:m", c.signal));
    setTimeout(() => c.abort(new Error("stop")), 10);
    await expect(run).rejects.toThrow("stop");
    expect(s.calls).toEqual([429]);
  });

  it("a network error is not retried", async () => {
    let n = 0;
    const failing = (async () => { n += 1; throw new TypeError("fetch failed"); }) as typeof globalThis.fetch;
    await expect(groq(failing, { sleep: waits().sleep }).generate(request("groq:m"))).rejects.toThrow("fetch failed");
    expect(n).toBe(1);
  });
});

describe("retryAfterMsFromHeaders", () => {
  it("reads seconds and HTTP dates and rejects junk", () => {
    const h = (value: string) => new Headers({ "retry-after": value });
    expect(retryAfterMsFromHeaders(h("3"))).toBe(3000);
    expect(retryAfterMsFromHeaders(h("0"))).toBe(0);
    expect(retryAfterMsFromHeaders(h("1.5"))).toBe(1500);
    expect(retryAfterMsFromHeaders(h(new Date(10_000).toUTCString()), 4_000)).toBe(6_000);
    expect(retryAfterMsFromHeaders(h(new Date(1_000).toUTCString()), 4_000)).toBe(0);
    expect(retryAfterMsFromHeaders(new Headers())).toBeUndefined();
    for (const bad of ["", "  ", "-5", "soon", "NaN"]) expect(retryAfterMsFromHeaders(h(bad))).toBeUndefined();
  });
});

describe("createProviderFromModel: the retry is on by default", () => {
  it("by default a refused call is sent again; retry: false sends it once, so a router over it falls back at once", async () => {
    const on = sequence([[429, { "retry-after": "0" }], 200]);
    expect((await createProviderFromModel("groq:m", { env, fetch: on.fetch }).generate(request("groq:m"))).content).toBe("ok");
    expect(on.calls).toEqual([429, 200]);
    const off = sequence([[429, { "retry-after": "0" }], 200]);
    await expect(createProviderFromModel("groq:m", { env, fetch: off.fetch, retry: false }).generate(request("groq:m"))).rejects.toThrow(/429/);
    expect(off.calls).toEqual([429]);
  });

  it("OMEGA_MODEL_RETRY=off in the provider's env sends it once; retry: true keeps it on whatever the env says", async () => {
    const off = sequence([[429, { "retry-after": "0" }], 200]);
    await expect(createProviderFromModel("groq:m", { env: { ...env, OMEGA_MODEL_RETRY: "off" }, fetch: off.fetch }).generate(request("groq:m"))).rejects.toThrow(/429/);
    expect(off.calls).toEqual([429]);
    const forced = sequence([[429, { "retry-after": "0" }], 200]);
    await createProviderFromModel("groq:m", { env: { ...env, OMEGA_MODEL_RETRY: "off" }, fetch: forced.fetch, retry: true }).generate(request("groq:m"));
    expect(forced.calls).toEqual([429, 200]);
  });

  it("retry: true sends it again on a host's own fetch, and on the global fetch", async () => {
    const own = sequence([[429, { "retry-after": "0" }], 400]);
    await expect(createProviderFromModel("groq:m", { env, fetch: own.fetch, retry: true }).generate(request("groq:m"))).rejects.toThrow(/400/);
    expect(own.calls).toEqual([429, 400]);
    const global = sequence([[429, { "retry-after": "0" }], 400]);
    // A provider built with no `fetch` calls a replaced global fetch only when it is marked as a test's stand-in.
    vi.stubGlobal("fetch", markTestFetch(global.fetch));
    try {
      await expect(createProviderFromModel("groq:m", { env, retry: true }).generate(request("groq:m"))).rejects.toThrow(/400/);
      expect(global.calls).toEqual([429, 400]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("retry: { maxRetries } bounds the attempts and retry: false sends once", async () => {
    const bounded = sequence([[429, { "retry-after": "0" }]]);
    await expect(createProviderFromModel("groq:m", { env, fetch: bounded.fetch, retry: { maxRetries: 1 } }).generate(request("groq:m"))).rejects.toThrow(/429/);
    expect(bounded.calls).toEqual([429, 429]);
    const off = sequence([[429, { "retry-after": "0" }], 200]);
    await expect(createProviderFromModel("groq:m", { env, fetch: off.fetch, retry: false }).generate(request("groq:m"))).rejects.toThrow(/429/);
    expect(off.calls).toEqual([429]);
  });

  it("the Anthropic route honours retry too", async () => {
    const s = sequence([[429, { "retry-after": "0" }], 400]);
    await expect(createProviderFromModel("anthropic:claude-x", { apiKey: "k", fetch: s.fetch, retry: true }).generate(request("anthropic:claude-x"))).rejects.toThrow();
    expect(s.calls).toEqual([429, 400]);
  });
});

describe("modelRetryEnabled", () => {
  it.each([["on", true], ["1", true], ["TRUE", true], ["off", false], ["0", false], ["False", false]])("%s -> %s", (v, want) => {
    expect(modelRetryEnabled(v, !want)).toBe(want);
  });
  it("unset or unknown uses the fallback", () => {
    expect(modelRetryEnabled(undefined, true)).toBe(true);
    expect(modelRetryEnabled("maybe", false)).toBe(false);
  });
});
