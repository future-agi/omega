// The gateway says on every refusal whether the call was charged. A call the provider refused and nobody paid for is sent
// again; one that was charged, or whose charge or outcome is not known, is not.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as core from "./index.js";
import { modelProviderHttpError } from "./model-provider-http-error.js";
import { createRetryingModelProvider } from "./model-retry.js";
import {
  anthropicStreamError,
  responsesFailedError,
  responsesStreamError,
  streamErrorChunk,
} from "./model-stream-integrity.js";
import * as gateway from "./one-key-gateway.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

const KEY = "sk-agentcc-uncharged-public-fixture";
const ROOT = "https://uncharged.example.invalid/v1";
const SPEC = "futureagi:openai/gpt-4o-mini";
const request = (): ModelRequest => ({
  agent: { id: "a", name: "a", instructions: "", model: SPEC, memory: false },
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  modalities: ["text"],
});
const FREE = {
  "x-agentcc-charge-known": "true",
  "x-agentcc-charge-billable": "false",
  "x-agentcc-charge": "0.000000",
};
type Method = "generate" | "stream";
type Fields = Record<string, string | undefined>;

function refusal(
  providerStatus: number,
  over: {
    readonly status?: number;
    readonly code?: string;
    readonly headers?: Fields;
    readonly metadata?: Record<string, unknown>;
    readonly message?: string;
  } = {},
): Response {
  const headers = new Headers();
  for (const [name, value] of Object.entries({
    ...FREE,
    "x-agentcc-request-id": "01J000000000000000000000001",
    ...over.headers,
  }))
    if (value !== undefined) headers.set(name, value);
  return new Response(
    JSON.stringify({
      error: {
        message: over.message ?? `Provider "openai" returned HTTP ${providerStatus}: no room`,
        type: "upstream_error",
        code: over.code ?? `provider_${providerStatus}`,
        metadata: {
          provider: "openai",
          provider_status: providerStatus,
          provider_message: "no room",
          ...over.metadata,
        },
      },
    }),
    { status: over.status ?? (providerStatus >= 500 ? 502 : providerStatus), headers },
  );
}
const success = (method: Method): Response =>
  new Response(
    method === "generate"
      ? JSON.stringify({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }] })
      : 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  );

async function ask(
  first: () => Response,
  method: Method,
  retry: core.CreateProviderFromModelOptions["retry"] = {
    maxRetries: 2,
    sleep: async () => undefined,
  },
): Promise<{ sent: number; result?: ModelResponse; error?: unknown }> {
  let sent = 0;
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockImplementation(async () => (sent++ === 0 ? first() : success(method)));
  const provider = core.createProviderFromModel(SPEC, {
    env: { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT },
    fetch,
    retry,
  });
  try {
    const result =
      method === "generate"
        ? await provider.generate(request())
        : await core.collectModelStream(provider.stream!(request()));
    return { sent, result };
  } catch (error) {
    return { sent, error };
  }
}
afterEach(() => {
  gateway.resetOneKeyCatalogueCacheForTests();
  core.resetKnownSecretValuesSourcesForTests();
  vi.restoreAllMocks();
});

describe.each(["generate", "stream"] as const)("%s through the gateway", (method) => {
  it.each([408, 409, 429, 503, 529])(
    "sends a call again that the provider refused with %i and nobody paid for",
    async (status) => {
      const { sent, result, error } = await ask(() => refusal(status), method);
      expect(error).toBeUndefined();
      expect(sent).toBe(2);
      expect(result?.content).toBe("ok");
    },
  );

  it("sends a call again that was refused inside the provider's stream before any output", async () => {
    expect((await ask(() => refusal(0, { status: 502, code: "provider_529" }), method)).sent).toBe(
      2,
    );
  });

  it.each<[string, () => Response]>([
    [
      "the gateway says nothing of the charge",
      () =>
        refusal(529, {
          headers: {
            "x-agentcc-charge-known": undefined,
            "x-agentcc-charge-billable": undefined,
            "x-agentcc-charge": undefined,
          },
        }),
    ],
    [
      "the charge is not known",
      () =>
        refusal(529, {
          headers: { "x-agentcc-charge-known": "false", "x-agentcc-charge": undefined },
        }),
    ],
    ["the amount is missing", () => refusal(529, { headers: { "x-agentcc-charge": undefined } })],
    [
      "the call is billable",
      () => refusal(529, { headers: { "x-agentcc-charge-billable": "true" } }),
    ],
    ["the call was charged", () => refusal(529, { headers: { "x-agentcc-charge": "0.000120" } })],
    [
      "a header is there twice",
      () => refusal(529, { headers: { "x-agentcc-charge": "0.000000, 0.000000" } }),
    ],
    [
      "the call is said to be dispatched",
      () => refusal(529, { headers: { "x-agentcc-dispatched": "true" } }),
    ],
    [
      "the dispatch header cannot be read",
      () => refusal(529, { headers: { "x-agentcc-dispatched": "maybe" } }),
    ],
    ["the provider failed at work (500)", () => refusal(500)],
    ["the provider's own gateway failed (502)", () => refusal(502)],
    ["the provider timed out (504)", () => refusal(504)],
    ["the provider never answered", () => refusal(0, { status: 502, code: "provider_0" })],
    ["the stream broke before output", () => refusal(0, { status: 502, code: "provider_502" })],
    ["the request is wrong", () => refusal(400)],
    [
      "the provider's account has no credit",
      () => refusal(429, { metadata: { error_class: "provider_credits" } }),
    ],
    ["the provider's quota is spent", () => refusal(429, { message: "insufficient_quota" })],
    ["the gateway itself says no", () => refusal(429, { code: "budget_exceeded" })],
    ["the gateway timed out", () => refusal(503, { status: 504, code: "gateway_timeout" })],
  ])("sends a call once when %s", async (_name, first) => {
    const { sent, error } = await ask(first, method);
    expect(sent).toBe(1);
    expect(error).toBeInstanceOf(Error);
    expect(gateway.isOneKeyFailoverForbidden(error)).toBe(true);
  });

  it("does not send a third time after the resend for credits in flight was refused", async () => {
    let sent = 0;
    const waiting = (): Response =>
      new Response(
        JSON.stringify({
          error: {
            code: "managed_credits_insufficient",
            metadata: { limit_source: "agentcc_in_flight", remedy_hint: "retry" },
          },
        }),
        { status: 402, headers: { ...FREE, "x-agentcc-dispatched": "false", "retry-after": "0" } },
      );
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockImplementation(async () => (sent++ === 0 ? waiting() : refusal(529)));
    const provider = core.createProviderFromModel(SPEC, {
      env: { AGENTCC_API_KEY: KEY, AGENTCC_BASE_URL: ROOT },
      fetch,
      retry: { maxRetries: 3, sleep: async () => undefined },
    });
    await expect(
      method === "generate"
        ? provider.generate(request())
        : core.collectModelStream(provider.stream!(request())),
    ).rejects.toThrow();
    expect(sent).toBe(2);
  });

  it("says on the error what is known: refused, safe to send again, and the header's own dispatch word", async () => {
    const { error } = await ask(() => refusal(529), method, false);
    expect(error).toMatchObject({
      status: 502,
      refused: true,
      replaySafe: true,
      retry: "backoff",
      gatewayEvidence: { dispatched: "unknown", requestId: "01J000000000000000000000001" },
    });
    expect(Object.keys((error as { gatewayEvidence: object }).gatewayEvidence)).not.toContain(
      "refusedUncharged",
    );
    expect(core.isRefusedModelRequest(error)).toBe(true);
    expect(gateway.isOneKeyFailoverForbidden(error)).toBe(false);
  });
});

describe("a gateway stream that ends with the provider's overload before any output", () => {
  const broken = (metadata: Record<string, unknown> | undefined, code: unknown): Response =>
    new Response(
      `data: ${JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ error: { message: "no room", type: "overloaded_error", code, ...(metadata === undefined ? {} : { metadata }) } })}\n\n`,
      {
        status: 200,
        headers: {
          "content-type": "text/event-stream",
          "x-agentcc-request-id": "01J000000000000000000000001",
        },
      },
    );
  it.each<[string, Record<string, unknown> | undefined]>([
    ["was charged", { charged: true }],
    ["may have been charged", { charged: null }],
    ["says nothing of the charge", undefined],
    ["was not charged", { charged: false }],
  ])("is asked for once when the call %s: the answer had begun", async (_name, metadata) => {
    for (const code of [503, 529, "server_is_overloaded", "provider_529"]) {
      const { sent, error } = await ask(() => broken(metadata, code), "stream");
      expect(sent, String(code)).toBe(1);
      expect(error).toBeInstanceOf(Error);
    }
  });
});

describe("the word about the charge on any other route", () => {
  const provider = (error: () => unknown): { provider: ModelProvider; sent: () => number } => {
    let sent = 0;
    return {
      sent: () => sent,
      provider: createRetryingModelProvider(
        {
          id: "p",
          supports: ["text"],
          async generate() {
            if (sent++ === 0) throw await error();
            return { content: "ok" };
          },
        },
        { sleep: async () => undefined, isAdditionalReplaySafe: core.isRefusedModelRequest },
      ),
    };
  };
  const told = (charged: unknown): Record<string, unknown> => ({
    type: "overloaded_error",
    code: "server_is_overloaded",
    status: 503,
    message: "no room",
    metadata: { charged },
  });
  const builders: readonly [string, (error: Record<string, unknown>) => unknown][] = [
    ["a Messages error", (error) => anthropicStreamError("p", { type: "error", error })],
    ["a Responses error", (error) => responsesStreamError({ type: "error", error })],
    [
      "a Responses error without an object",
      (error) => responsesStreamError({ type: "error", ...error }),
    ],
    [
      "a response.failed",
      (error) => responsesFailedError({ type: "response.failed", response: { error } }, "no room"),
    ],
    ["a chat chunk", (error) => streamErrorChunk("p", { error: { ...error, code: 503 } })],
  ];
  it.each(builders)(
    "%s that was charged, or may have been, is not sent again",
    async (_name, build) => {
      for (const [charged, sends] of [
        [true, 1],
        [null, 1],
        [false, 2],
      ] as const) {
        const route = provider(() => build(told(charged)));
        await route.provider.generate(request()).catch(() => undefined);
        expect(route.sent(), `charged: ${String(charged)}`).toBe(sends);
      }
    },
  );

  it("a refusal whose headers name a charge, or say that it is not known, is not sent again", async () => {
    const said: readonly [Record<string, string>, number][] = [
      [{ ...FREE, "x-agentcc-charge": "0.000120" }, 1],
      [{ ...FREE, "x-agentcc-charge": "0.000120, 0.000120" }, 1],
      [{ "x-agentcc-charge-known": "false" }, 1],
      [FREE, 2],
      [{}, 2],
    ];
    for (const [headers, sends] of said) {
      const route = provider(() =>
        modelProviderHttpError("p", new Response("{}", { status: 503, headers })),
      );
      await route.provider.generate(request()).catch(() => undefined);
      expect(route.sent(), JSON.stringify(headers)).toBe(sends);
    }
  });
});
