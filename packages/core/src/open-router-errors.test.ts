import { describe, expect, it } from "vitest";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import { ModelProviderHttpError, isRefusedModelRequest } from "./model-provider-http-error.js";
import { createRetryingModelProvider } from "./model-retry.js";
import { collectModelStream } from "./streaming.js";
import type { ModelProvider, ModelRequest } from "./types.js";

// OpenRouter answers 402 when credits run out and 429 for a rate limit (https://openrouter.ai/docs/api-reference/errors), and a
// stream can fail part-way with an `error` chunk that carries a code. Deterministic fixtures: an injected fetch, no network.

const endpoint = "https://openrouter.ai/api/v1";
const TOP_UP = "https://openrouter.ai/settings/credits";
const request: ModelRequest = {
  agent: { id: "errors", name: "Errors", instructions: "Reply briefly." },
  messages: [{ role: "user", content: "Hello" }], tools: [], modalities: ["text"], maxOutputTokens: 32
};
const OK = { choices: [{ message: { content: "ok" }, finish_reason: "stop" }] };
const noSleep = async (): Promise<void> => undefined;

function build(baseUrl: string, answer: (call: number, stream: boolean) => Response) {
  let calls = 0;
  const provider = new ChatCompletionsCompatibleProvider({
    id: "openrouter:fixture", model: "fixture", baseUrl,
    fetch: async (_url, init) => answer(++calls, (JSON.parse(String(init?.body)) as { stream?: boolean }).stream === true)
  });
  return { provider, calls: () => calls };
}
const retrying = (provider: ModelProvider): ModelProvider =>
  createRetryingModelProvider(provider, { maxRetries: 3, baseDelayMs: 1, sleep: noSleep, isAdditionalReplaySafe: isRefusedModelRequest });

async function failure(work: () => Promise<unknown>): Promise<ModelProviderHttpError> {
  try { await work(); } catch (error) { return error as ModelProviderHttpError; }
  throw new Error("expected the call to fail");
}
const paymentRequired = (): Response => new Response(JSON.stringify({ error: { code: 402, message: "Insufficient credits. Add more using https://openrouter.ai/settings/credits" } }), { status: 402, headers: { "content-type": "application/json" } });
const sse = (...chunks: unknown[]): Response => new Response(`${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });

describe("OpenRouter 402 insufficient credits", () => {
  for (const mode of ["generate", "stream"] as const) {
    it(`${mode}: is final (one request, even under retry) and says credits are exhausted and where to top up`, async () => {
      const t = build(endpoint, () => paymentRequired());
      const provider = retrying(t.provider);
      const error = await failure(() => mode === "generate" ? provider.generate(request) : collectModelStream(provider.stream!(request)));
      expect(t.calls()).toBe(1);
      expect(error.status).toBe(402);
      expect(error.refused).toBe(false);
      expect(error.message).toMatch(/credits are exhausted/i);
      expect(error.message).toContain(TOP_UP);
    });

    it(`${mode}: the hint holds no account data and appears once`, async () => {
      const t = build(endpoint, () => new Response("{\"error\":{\"code\":402,\"message\":\"Insufficient credits\"},\"user_id\":\"user_123\"}", { status: 402 }));
      const error = await failure(() => mode === "generate" ? t.provider.generate(request) : collectModelStream(t.provider.stream!(request)));
      expect(error.message.split(TOP_UP).length - 1).toBe(1);
    });

    it(`${mode}: another route's 402 carries no hint`, async () => {
      const t = build("https://compatible.example/v1", () => paymentRequired());
      const error = await failure(() => mode === "generate" ? t.provider.generate(request) : collectModelStream(t.provider.stream!(request)));
      expect(error.status).toBe(402);
      expect(error.message).not.toMatch(/credits are exhausted/i);
    });
  }
});

describe("OpenRouter 429 rate limit", () => {
  for (const mode of ["generate", "stream"] as const) {
    it(`${mode}: is retried and the second answer is returned`, async () => {
      const t = build(endpoint, (call, stream) => call === 1
        ? new Response("{\"error\":{\"code\":429,\"message\":\"Rate limit exceeded\"}}", { status: 429, headers: { "retry-after": "0" } })
        : stream ? sse({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }) : Response.json(OK));
      const provider = retrying(t.provider);
      const response = mode === "generate" ? await provider.generate(request) : await collectModelStream(provider.stream!(request));
      expect(t.calls()).toBe(2);
      expect(response.content).toBe("ok");
    });
  }
});

describe("OpenRouter mid-stream error chunk", () => {
  const chunk = (code: unknown) => sse(
    { choices: [{ index: 0, delta: { content: "par" } }] },
    { error: { code, message: "Provider disconnected" }, choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] }
  );

  it("keeps a string code on the thrown error", async () => {
    const t = build(endpoint, () => chunk("server_error"));
    const error = await failure(() => collectModelStream(t.provider.stream!(request)));
    expect((error as { providerCode?: unknown }).providerCode).toBe("server_error");
  });

  it("keeps a numeric code as its text beside the status", async () => {
    const t = build(endpoint, () => chunk(502));
    const error = await failure(() => collectModelStream(t.provider.stream!(request)));
    expect(error.status).toBe(502);
    expect((error as { providerCode?: unknown }).providerCode).toBe("502");
  });

  it("a mid-stream 402 carries the top-up hint and is not retried", async () => {
    const t = build(endpoint, () => chunk(402));
    const provider = retrying(t.provider);
    const error = await failure(() => collectModelStream(provider.stream!(request)));
    expect(t.calls()).toBe(1);
    expect(error.message).toContain(TOP_UP);
  });

  it("another route's chunk error gains no providerCode", async () => {
    const t = build("https://compatible.example/v1", () => chunk("server_error"));
    const error = await failure(() => collectModelStream(t.provider.stream!(request)));
    expect(error).not.toHaveProperty("providerCode");
  });

  it("a code that is not a plain name is dropped", async () => {
    const t = build(endpoint, () => chunk("bad code with spaces\nand a newline"));
    const error = await failure(() => collectModelStream(t.provider.stream!(request)));
    expect(error).not.toHaveProperty("providerCode");
  });
});
