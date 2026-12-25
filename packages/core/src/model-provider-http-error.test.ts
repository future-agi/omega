import { describe, expect, it, vi } from "vitest";
import { isTransientModelError, createRetryingModelProvider } from "./model-retry.js";
import { ModelProviderHttpError, isRefusedModelRequest, modelProviderHttpError, modelProviderRateLimitFromHeaders, retryAfterMsFromHeaders } from "./model-provider-http-error.js";
import { isModelHttpAnswerBodyCut } from "./model-gateway-error-resend.js";
import { AnthropicMessagesProvider, StructuredResponsesProvider } from "./models.js";
import { notingSentHeaders } from "./sent-key-mask.js";
import type { ModelProvider } from "./types.js";

const reply = (status: number, headers: Record<string, string> = {}, body = '{"error":{"message":"slow down"}}') =>
  new Response(body, { status, headers });

describe("retryAfterMsFromHeaders", () => {
  it("reads retry-after-ms, retry-after seconds and HTTP dates", () => {
    expect(retryAfterMsFromHeaders(new Headers({ "retry-after-ms": "250" }))).toBe(250);
    expect(retryAfterMsFromHeaders(new Headers({ "retry-after": "3" }))).toBe(3000);
    const now = Date.parse("2026-10-08T10:00:00Z");
    expect(retryAfterMsFromHeaders(new Headers({ "retry-after": "Thu, 08 Oct 2026 10:00:07 GMT" }), now)).toBe(7000);
  });
  it("reads vendor reset durations on a 429 when there is no retry-after", () => {
    expect(retryAfterMsFromHeaders(new Headers({ "x-ratelimit-reset-requests": "2m59.5s", "x-ratelimit-reset-tokens": "7.66s" }))).toBe(7660);
    expect(retryAfterMsFromHeaders(new Headers({ "retry-after-ms": "" }))).toBeUndefined();
    expect(retryAfterMsFromHeaders(new Headers({ "x-ratelimit-reset-tokens": "20ms" }))).toBe(20);
    expect(retryAfterMsFromHeaders(new Headers({ "x-ratelimit-reset-requests": "6m0s" }))).toBe(360_000);
    expect(retryAfterMsFromHeaders(new Headers())).toBeUndefined();
    expect(retryAfterMsFromHeaders(new Headers({ "retry-after": "soon" }))).toBeUndefined();
  });
  it("captures request and token allowance headers without exposing their values in the error message", () => {
    const now = Date.parse("2026-10-08T10:00:00Z");
    expect(modelProviderRateLimitFromHeaders(new Headers({
      "x-ratelimit-limit-requests": "100",
      "x-ratelimit-remaining-requests": "7",
      "x-ratelimit-limit-tokens": "10000",
      "x-ratelimit-remaining-tokens": "250",
      "x-ratelimit-reset-requests": "2m"
    }), now)).toEqual({
      limitRequests: 100,
      remainingRequests: 7,
      limitTokens: 10000,
      remainingTokens: 250,
      resetAtMs: now + 120_000
    });
  });
});

describe("modelProviderHttpError", () => {
  it("keeps the vendor's message and carries status, retry wait and replay safety", async () => {
    const error = await modelProviderHttpError("groq:x", reply(429, { "retry-after": "2" }));
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect(error.message).toBe('Model provider groq:x failed: 429 {"error":{"message":"slow down"}}');
    expect(error.status).toBe(429);
    expect(error.retryAfterMs).toBe(2000);
    expect(error.rateLimit).toEqual({ resetAtMs: expect.any(Number) });
    expect(error.refused).toBe(true);
    expect(error.replaySafe).toBeUndefined();
    expect(isTransientModelError(error)).toBe(true);
  });
  it("is terminal for a spent quota, a 500 (the server may have started), and a client error", async () => {
    const quota = await modelProviderHttpError("openai:x", reply(429, {}, '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota"}}'));
    expect(quota.refused).toBe(false);
    const failed = await modelProviderHttpError("x", reply(500));
    expect(failed.refused).toBe(false);
    for (const status of [502, 503, 504, 408, 409]) expect((await modelProviderHttpError("x", reply(status))).refused).toBe(true);
  });

  it("is refused, not spent, when a quota without a code of its own comes with a short wait", async () => {
    const said = "You exceeded your current quota, please check your plan and billing details.";
    const refused = async (wait: string | undefined, code?: string) =>
      (await modelProviderHttpError("x", reply(429, wait === undefined ? {} : { "retry-after": wait }, JSON.stringify({ error: { message: said, code } })))).refused;
    expect(await refused("2")).toBe(true);
    expect(await refused("300")).toBe(true);
    expect(await refused("301")).toBe(false);
    expect(await refused(undefined)).toBe(false);
    expect(await refused("2", "insufficient_quota")).toBe(false);
    expect(await refused("2", "GenerateRequestsPerDayPerProject")).toBe(false);
  });

  it("a bare retry wrapper resends nothing until the caller opts in", async () => {
    let calls = 0;
    const inner: ModelProvider = { id: "f", supports: ["text"], async generate() { calls += 1; throw await modelProviderHttpError("f", reply(429)); } };
    await expect(createRetryingModelProvider(inner, { sleep: async () => undefined }).generate({ messages: [] } as never)).rejects.toThrow(/429/);
    expect(calls).toBe(1);
  });

  it("is terminal for a client error", async () => {
    const error = await modelProviderHttpError("openai:x", reply(401));
    expect(error.refused).toBe(false);
    expect(isTransientModelError(error)).toBe(false);
  });
});

describe("a provider that throws ModelProviderHttpError is retried by createRetryingModelProvider", () => {
  const providerOf = (statuses: number[], headers: Record<string, string> = {}) => {
    let calls = 0;
    const inner: ModelProvider = {
      id: "fake",
      supports: ["text"],
      async generate() {
        const status = statuses[calls++] ?? 200;
        if (status !== 200) throw await modelProviderHttpError("fake", reply(status, headers));
        return { content: "ok" };
      }
    };
    return { inner, calls: () => calls };
  };

  it("retries 429 then 200, waiting at least Retry-After", async () => {
    const { inner, calls } = providerOf([429, 200], { "retry-after": "2" });
    const waits: number[] = [];
    const provider = createRetryingModelProvider(inner, { isAdditionalReplaySafe: isRefusedModelRequest, sleep: async (ms) => void waits.push(ms) });
    expect((await provider.generate({ messages: [] } as never)).content).toBe("ok");
    expect(calls()).toBe(2);
    // Default full jitter lengthens a Retry-After wait by up to half; it never waits less than asked.
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(2000);
    expect(waits[0]).toBeLessThanOrEqual(3000);
  });

  it("does not wait longer than maxRetryAfterMs: it throws the vendor's error instead", async () => {
    const { inner, calls } = providerOf([429, 200], { "retry-after": "3600" });
    const provider = createRetryingModelProvider(inner, { isAdditionalReplaySafe: isRefusedModelRequest, sleep: async () => undefined });
    await expect(provider.generate({ messages: [] } as never)).rejects.toThrow(/failed: 429 .*slow down/);
    expect(calls()).toBe(1);
  });

  it("gives up after maxRetries with the last vendor message", async () => {
    const { inner, calls } = providerOf([429, 429, 429, 429, 429]);
    const provider = createRetryingModelProvider(inner, { isAdditionalReplaySafe: isRefusedModelRequest, maxRetries: 2, sleep: async () => undefined });
    await expect(provider.generate({ messages: [] } as never)).rejects.toThrow(/failed: 429 .*slow down/);
    expect(calls()).toBe(3);
  });

  it("re-wrapping keeps the replay-safety rule, so tuning maxRetries does not lose the rate-limit retry", async () => {
    const { inner, calls } = providerOf([429, 429, 429, 200]);
    const once = createRetryingModelProvider(inner, { isAdditionalReplaySafe: isRefusedModelRequest, maxRetries: 1, sleep: async () => undefined });
    const tuned = createRetryingModelProvider(once, { maxRetries: 4, sleep: async () => undefined });
    expect((await tuned.generate({ messages: [] } as never)).content).toBe("ok");
    expect(calls()).toBe(4);
  });

  it("does not stack: wrapping a retrying provider again replaces the policy", async () => {
    const { inner, calls } = providerOf([429, 429, 429, 429, 429, 429, 429, 429]);
    const once = createRetryingModelProvider(inner, { isAdditionalReplaySafe: isRefusedModelRequest, maxRetries: 3, sleep: async () => undefined });
    const twice = createRetryingModelProvider(once, { isAdditionalReplaySafe: isRefusedModelRequest, maxRetries: 1, sleep: async () => undefined });
    await expect(twice.generate({ messages: [] } as never)).rejects.toThrow(/429/);
    expect(calls()).toBe(2);
  });
});

describe("the vendor's reply in the message, when it is long", () => {
  const LIMIT = 16_384;
  const words = (chars: number) => "word ".repeat(Math.ceil(chars / 5)).slice(0, chars);
  const errorOf = (body: string, status = 400) => modelProviderHttpError("x", reply(status, {}, body));
  const bodyOf = (error: Error) => error.message.replace(/^Model provider x failed: \d{3} /u, "");
  const turns = (count: number) => Array.from({ length: count }, (_unused, index) => ({ index, role: "user", content: words(90) }));

  it("is the reply as it came up to 16,384 characters, and at most that many above", async () => {
    const whole = words(LIMIT);
    expect(bodyOf(await errorOf(whole))).toBe(whole);
    const shorter = bodyOf(await errorOf(`first ${whole}last`));
    expect(shorter.length).toBeLessThanOrEqual(LIMIT);
    expect(shorter).toMatch(/^first word .*word ….*word wordlast$/u);
    const pretty = JSON.stringify({ error: { message: "no", code: "bad", at: Array.from({ length: 90 }, () => 1) }, pad: " ".repeat(LIMIT) }, null, 2);
    expect(JSON.parse(bodyOf(await errorOf(pretty)))).toMatchObject({ error: { message: "no", code: "bad" } });
  });

  it("keeps JSON readable with its reason, type and code, whatever part of it is long", async () => {
    const error = { message: "The model does not exist.", type: "invalid_request_error", code: "model_not_found" };
    let deep: unknown = "end";
    for (let level = 0; level < 3_000; level += 1) deep = { deep, text: "words" };
    const fields = Object.fromEntries(Array.from({ length: 3_000 }, (_unused, index) => [`field ${index}`, words(20)]));
    const long: Record<string, unknown> = {
      text: words(100_000),
      texts: Array.from({ length: 400 }, () => words(400)),
      objects: turns(5_000),
      fields,
      nested: Object.fromEntries(Array.from({ length: 40 }, (_unused, index) => [`part ${index}`, fields])),
      name: { [words(40_000)]: 1 },
      deep
    };
    for (const [name, value] of Object.entries(long)) {
      const body = bodyOf(await errorOf(JSON.stringify({ request: value, error })));
      expect(body.length, name).toBeLessThanOrEqual(LIMIT);
      expect((JSON.parse(body) as { error: unknown }).error, name).toEqual(error);
      expect(body, name).toContain("…");
    }
    // The reason beside thousands of other fields, in the object itself.
    expect(JSON.parse(bodyOf(await errorOf(JSON.stringify({ ...fields, ...error }))))).toMatchObject(error);
    const detail = [{ type: "missing", loc: ["body", "messages", 0, "content"], msg: "Field required", input: { messages: turns(900) } }];
    expect(JSON.parse(bodyOf(await errorOf(JSON.stringify({ detail }), 422))))
      .toMatchObject({ detail: [{ type: "missing", loc: ["body", "messages", 0, "content"], msg: "Field required" }] });
  });

  it("keeps the end of a long text, where a traceback has its reason", async () => {
    const reason = "maximum context length is 8192 tokens";
    expect(bodyOf(await errorOf(`Traceback ${words(40_000)}\nValueError: ${reason}`))).toMatch(new RegExp(`^Traceback .*…[^]*ValueError: ${reason}$`, "u"));
    const body = JSON.parse(bodyOf(await errorOf(JSON.stringify({ error: { message: `Traceback ${words(40_000)}\nValueError: ${reason}` } })))) as { error: { message: string } };
    expect(body.error.message).toMatch(new RegExp(`^Traceback .*…[^]*ValueError: ${reason}$`, "u"));
  });

  it("decides the same from it: a spent quota, a gateway's refusal, an answer that was received whole", async () => {
    const quota = await errorOf(JSON.stringify({ error: { message: words(40_000), code: "insufficient_quota" } }), 429);
    expect(quota.refused).toBe(false);
    expect((await errorOf(JSON.stringify({ error: { message: words(40_000), code: "rate_limit_exceeded" } }), 429)).refused).toBe(true);
    const metadata = { cap_scope: "agent", cap_ref: "agent-1", cap_kind: "run", policy_revision: 3 };
    const admission = await errorOf(JSON.stringify({ error: { type: "payment_required", code: "agent_budget_exhausted", message: words(40_000), metadata } }), 402);
    expect(admission.admissionRefusal).toMatchObject({ capRef: "agent-1", policyRevision: 3 });
    expect(isModelHttpAnswerBodyCut(quota)).toBe(false);
  });

  it("cuts no run of characters without a space, and no character, in two", async () => {
    expect(bodyOf(await errorOf("x".repeat(LIMIT + 1)))).toBe("…");
    expect(JSON.parse(bodyOf(await errorOf(JSON.stringify({ error: { message: "no", data: "x".repeat(LIMIT) } }))))).toEqual({ error: { message: "no", data: "…" } });
    for (const pad of ["", " "]) {
      const faces = bodyOf(await errorOf(`${pad}${"\u{1F600}".repeat(LIMIT)}`));
      expect(faces.length).toBeGreaterThan(LIMIT - 8);
      expect(faces.replaceAll("\u{1F600}", "").trim()).toBe("…");
    }
    expect(bodyOf(await errorOf("模型不存在".repeat(LIMIT))).length).toBe(LIMIT);
  });

  /** `value` in a reply at every place from before the cut to behind it, at the end of the first part and at the start of the last one. */
  const around = (value: string, limit: number, wrap: (text: string) => string) => {
    const head = Math.floor((limit * 3) / 4), tail = limit - head - 1;
    return Array.from({ length: value.length + 2 }, (_unused, before) => [
      wrap(`${words(Math.max(0, head - before - 1))} ${value} ${words(LIMIT)}`),
      wrap(`${words(LIMIT)} ${value} ${words(Math.max(0, tail - value.length + before - 1))}`)
    ]).flat();
  };
  const plain = (text: string) => text;
  const json = (text: string) => JSON.stringify({ error: { message: text } });
  /** Every piece of `value` of four characters: none of them may be left. */
  const pieces = (value: string) => Array.from({ length: value.length - 3 }, (_unused, index) => value.slice(index, index + 4));

  it("leaves no part of a credential the process knows where it is shortened", async () => {
    for (const value of ["Kn0wnValueOfTheTest", "zebra quilt \"jumps\" vexing"]) {
      vi.stubEnv("LONG_REPLY_TEST_API_KEY", value);
      try {
        for (const body of [...around(value, LIMIT, plain), ...around(value, 8_000, json)]) {
          const said = (await errorOf(body)).message;
          for (const piece of pieces(value)) expect(said).not.toContain(piece);
        }
      } finally {
        vi.unstubAllEnvs();
      }
    }
  });

  it("leaves no part of a value that only the provider's own masks know", async () => {
    const request = { agent: { id: "a", name: "A", instructions: "", model: "m" }, messages: [{ role: "user", content: "hi" }], modalities: ["text"] };
    const secret = "zebra quilt \"jumps\" vexing", label = "zygote 4711 quartz";
    const answer = (body: string) => ({ baseUrl: "https://v.example/v1", fetch: (async () => reply(400, {}, body)) as typeof fetch });
    const failures: Record<string, readonly [string, (body: string) => Promise<unknown>]> = {
      "Anthropic, MCP token": [secret, (body) => new AnthropicMessagesProvider({ id: "x", model: "test", authMode: "apiKey", token: () => "unused", mcpServers: [{ name: "s", url: "https://mcp.example/sse", authorizationToken: secret }], ...answer(body) }).generate(request as never)],
      "Responses, MCP header": [secret, (body) => new StructuredResponsesProvider({ id: "x", model: "m", apiKey: "unused-key-value", mcpServers: [{ label: "s", url: "https://mcp.example/mcp", requireApproval: "never", headers: { "x-pass": secret } }], ...answer(body) } as never).generate(request as never)],
      "Responses, cache key": [label, (body) => new StructuredResponsesProvider({ id: "x", model: "m", apiKey: "unused-key-value", ...answer(body) } as never).generate({ ...request, promptCache: { key: label } } as never)]
    };
    for (const [name, [value, call]] of Object.entries(failures)) {
      for (const body of [...around(value, LIMIT, plain), ...around(value, 8_000, json)]) {
        const error = await call(body).catch((caught: unknown) => caught as Error);
        expect(error, name).toBeInstanceOf(ModelProviderHttpError);
        const said = `${(error as Error).message}${(error as Error).stack}`;
        expect(said, name).toContain("…");
        for (const piece of pieces(value)) expect(said, name).not.toContain(piece);
      }
    }
  });

  it("leaves no part of a value that only the sent headers or the route's own mask know", async () => {
    const secret = "zebra quilt \"jumps\" vexing", spelled = JSON.stringify(secret).slice(1, -1);
    const asked = async (body: string, headers: Record<string, string>) =>
      notingSentHeaders((async () => reply(400, {}, body)) as typeof fetch)("https://v.example/v1", { method: "POST", headers });
    const failures: Record<string, (body: string) => Promise<ModelProviderHttpError>> = {
      "sent header": async (body) => modelProviderHttpError("x", await asked(body, { "x-pass": secret })),
      "mask of the route": async (body) => modelProviderHttpError("x", await asked(body, {}), "", (text) => text.split(spelled).join("[redacted]").split(secret).join("[redacted]"))
    };
    for (const [name, call] of Object.entries(failures)) {
      for (const body of [...around(secret, LIMIT, plain), ...around(secret, 8_000, json)]) {
        const error = await call(body);
        const said = `${error.message}${error.stack}`;
        expect(said, name).toContain("…");
        for (const piece of pieces(secret)) expect(said, name).not.toContain(piece);
      }
    }
  });
});
