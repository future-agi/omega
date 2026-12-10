import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatCompletionsCompatibleProvider, StructuredResponsesProvider, createProviderFromModel } from "./models.js";
import { registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests } from "./provider-secret-mask.js";
import { resetOneKeyCatalogueCacheForTests } from "./one-key-gateway.js";
import { oneKeyGatewayEvidenceOf } from "./one-key-gateway-evidence.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { modelStreamEventToJson } from "./streaming.js";
import type { JsonObject, ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

// Public synthetic fixtures only. Every request uses an injected transport.
const REGISTERED = 'sk-gw200-registered-fixture+/"\\alpha';
const STATIC = "sk-gw200-static-fixture-token";
const SENT = 'sk-gw200-sent-fixture+/"\\beta';
const HEADER = "sk-gw200-header-fixture-token";
const NEXT = "sk-gw200-rotated-fixture-token";
const WATCHED = "sk-agentcc-gw200-watched-fixture";
const UNKNOWN = "sk-gw200-unregistered-genuine-text";
const KEYS = [REGISTERED, STATIC, SENT, HEADER];
const ROOT = "https://gw200.example.invalid/v1";
const SPEC = "futureagi:openai/gpt-4o-mini";
let registered: string[];

beforeEach(() => {
  registered = [REGISTERED];
  registerKnownSecretValuesSource(() => registered);
});
afterEach(() => {
  resetOneKeyCatalogueCacheForTests();
  resetKnownSecretValuesSourcesForTests();
  vi.restoreAllMocks();
});

function request(): ModelRequest {
  return { agent: { name: "gw200", instructions: "", model: "fixture" }, messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"] };
}
function options(fetch: typeof globalThis.fetch) {
  return { id: "gw200-fixture", model: "fixture", baseUrl: ROOT, apiKey: STATIC, token: async () => SENT, defaultHeaders: { "x-fixture-auth": HEADER }, fetch, timeoutMs: 0 };
}
function spellings(value: string): string[] {
  const rows = [value];
  let escaped = value;
  for (let index = 0; index < 3; index += 1) {
    escaped = JSON.stringify(escaped).slice(1, -1);
    rows.push(escaped);
  }
  const percent = encodeURIComponent(value);
  rows.push(percent, percent.replace(/%[0-9A-F]{2}/g, (part) => part.toLowerCase()));
  let lower = false;
  rows.push(percent.replace(/%[0-9A-F]{2}/g, (part) => { lower = !lower; return lower ? part.toLowerCase() : part; }));
  return [...new Set(rows)];
}
function diagnostic(values: readonly string[] = KEYS): JsonObject {
  return { message: `failure ${values.flatMap(spellings).join(" | ")} ${UNKNOWN}`, status_code: 429, retryable: false, metadata: { copies: values.flatMap(spellings), unknown: UNKNOWN, count: 7 }, cause: { message: values.join(" "), cause: { message: values[0] ?? "" } } };
}
function failure(values: readonly string[] = KEYS): JsonObject {
  const error = diagnostic(values);
  return { id: "resp_fixture", status: "failed", error, output_text: error.message!, retained: { error, unknown: UNKNOWN }, usage: { input_tokens: 2, output_tokens: 1 } };
}
function sse(events: readonly JsonObject[]): Response {
  return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}
// Walk non-enumerable Error fields and full cause chains as well as JSON, toString,
// nested raw objects and callback/trace payloads. Do not use the production masker as the oracle.
function observations(value: unknown): string[] {
  const texts: string[] = [];
  const seen = new Set<object>();
  const visit = (item: unknown): void => {
    if (typeof item === "string") { texts.push(item); return; }
    if (item === null || typeof item !== "object" || seen.has(item)) return;
    seen.add(item);
    texts.push(String(item));
    const json = JSON.stringify(item);
    if (json !== undefined) texts.push(json);
    for (const key of Reflect.ownKeys(item)) {
      texts.push(String(key));
      const descriptor = Object.getOwnPropertyDescriptor(item, key);
      if (descriptor !== undefined && "value" in descriptor) visit(descriptor.value);
    }
    if (item instanceof Error) { visit(item.message); visit(item.stack); visit(item.cause); }
  };
  visit(value);
  return texts;
}
function expectMasked(value: unknown, values: readonly string[] = KEYS): void {
  for (const text of observations(value)) {
    for (const key of values) for (const spelling of spellings(key)) expect(text).not.toContain(spelling);
  }
}
async function capture(provider: ModelProvider): Promise<{ events: ModelStreamEvent[]; trace: JsonObject[]; error: unknown }> {
  const events: ModelStreamEvent[] = [];
  const trace: JsonObject[] = [];
  let error: unknown;
  try {
    for await (const event of provider.stream!(request())) {
      events.push(event);
      trace.push(modelStreamEventToJson(event));
    }
  } catch (caught) { error = caught; }
  return { events, trace, error };
}
async function caught(action: () => Promise<unknown>): Promise<unknown> {
  try { await action(); } catch (error) { return error; }
  throw new Error("Expected a synthetic failure");
}

describe("GW200 F1: HTTP-200 failure diagnostics at the first owned boundary", () => {
  it("native JSON masks raw and all retained failure copies before mapping content", async () => {
    const original = failure();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
      registered = [NEXT]; // the request must retain the pre-dispatch registered set
      return Response.json(original);
    });
    const result = await new StructuredResponsesProvider(options(fetch)).generate(request());
    expectMasked(result);
    expect(result.raw).toMatchObject({ status: "failed", error: { status_code: 429, retryable: false, metadata: { count: 7, unknown: UNKNOWN } } });
    expect(result.usage).toMatchObject({ inputTokens: 2, outputTokens: 1 });
    expect(result.content).toContain(UNKNOWN);
    expect(JSON.stringify(original)).toContain(STATIC); // fixture/caller objects are not mutated
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  for (const type of ["response.failed", "response.incomplete", "error", "response.completed"] as const) {
    for (const messageAt of ["message", "error", "response", "reason"] as const) {
      it(`${type}/${messageAt}: raw yield, failed event, trace and thrown Error are already safe`, async () => {
        const detail = diagnostic();
        const response: JsonObject = { status: type === "response.incomplete" ? "incomplete" : "failed", retained: detail };
        const event: JsonObject = { type, response, retained: { copy: detail } };
        if (messageAt === "message") event.message = detail.message!;
        if (messageAt === "error") event.error = detail;
        if (messageAt === "response") response.error = detail;
        if (messageAt === "reason") response.incomplete_details = { reason: detail.message! };
        const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => {
          registered = [NEXT];
          return sse([event]);
        });
        const result = await capture(new StructuredResponsesProvider(options(fetch)));
        expect(result.error).toBeInstanceOf(Error);
        expect(result.events.map((item) => item.kind)).toEqual(["model.stream.raw", "model.stream.failed"]);
        expect(result.events[0]?.raw).toMatchObject({ type, response: { status: response.status } });
        expectMasked(result);
        expect(JSON.stringify(result.events[0]?.raw)).toContain(UNKNOWN);
        if (type === "error" && (messageAt === "response" || messageAt === "reason")) {
          // A typed Responses `error` event reads only its own code and message (responsesStreamError), never
          // response.error or response.incomplete_details, so the upstream free text is not echoed at all.
          expect((result.error as Error).message).toBe("Responses stream error: 500");
          expect((result.events[1] as { error?: string }).error).toBe("Responses stream error: 500");
          for (const text of observations([result.error, result.events[1]])) expect(text).not.toContain(UNKNOWN);
        } else if (type !== "response.completed") expect((result.error as Error).message).toContain(UNKNOWN);
        expect((result.error as Error).cause).toBeUndefined();
        expect(fetch).toHaveBeenCalledTimes(1);
      });
    }
  }

  it("requireStream generate cannot hide an unmasked failure in its thrown cause chain", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => sse([{ type: "response.failed", response: failure() }]));
    const provider = new StructuredResponsesProvider({ ...options(fetch), requireStream: true });
    const error = await caught(() => provider.generate(request()));
    expect(error).toBeInstanceOf(Error);
    expectMasked(error);
    expect(String(error)).toContain(UNKNOWN);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  for (const bodyKind of ["error-object", "failed-status", "string-error"] as const) {
    it(`generic compatible JSON ${bodyKind}: masks raw without inventing a throw or gateway authority`, async () => {
      const body = bodyKind === "error-object" ? { error: diagnostic(), retained: diagnostic() }
        : bodyKind === "failed-status" ? { status: "failed", retained: diagnostic() }
          : { error: diagnostic().message, retained: diagnostic() };
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(body));
      const result = await new ChatCompletionsCompatibleProvider(options(fetch)).generate(request());
      expectMasked(result);
      expect(result.content).toBe("");
      expect(result.gatewayEvidence).toBeUndefined();
      expect(oneKeyGatewayEvidenceOf(result)).toBeUndefined();
      expect(JSON.stringify(result.raw)).toContain(UNKNOWN);
      if (bodyKind === "error-object") expect(result.raw).toMatchObject({ error: { status_code: 429, retryable: false } });
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  }

  it("one-key nonstream JSON keeps typed status and dispatched evidence after watched-key rotation", async () => {
    const env = { AGENTCC_API_KEY: WATCHED, AGENTCC_BASE_URL: ROOT };
    const values = [WATCHED, REGISTERED];
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_input, init) => {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${WATCHED}`);
      env.AGENTCC_API_KEY = NEXT;
      registered = [NEXT];
      return new Response(JSON.stringify({ error: diagnostic(values), retained: diagnostic(values) }), { headers: { "content-type": "application/json", "x-agentcc-dispatched": "true", "x-agentcc-request-id": "gw200-fixture-request" } });
    });
    const provider = createProviderFromModel(SPEC, { env, fetch, retry: false });
    const error = await caught(() => provider.generate(request()));
    expect(error).toBeInstanceOf(ModelProviderHttpError);
    expect(error).toMatchObject({ status: 429, gatewayEvidence: { dispatched: true, requestId: "gw200-fixture-request" } });
    expectMasked(error, values);
    expect(String(error)).toContain(UNKNOWN);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  for (const kind of ["responses", "chat"] as const) {
    it(`${kind}: successful genuine content is not scanned for credentials or key-like patterns`, async () => {
      const genuine = `${REGISTERED} ${SENT} ${UNKNOWN}`;
      const body = kind === "responses"
        ? { status: "completed", output_text: genuine, error: null, output: [] }
        : { choices: [{ message: { content: genuine }, finish_reason: "stop" }], error: null };
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(body));
      const provider = kind === "responses" ? new StructuredResponsesProvider(options(fetch)) : new ChatCompletionsCompatibleProvider(options(fetch));
      const result = await provider.generate(request());
      expect(result.content).toBe(genuine);
      expect(result.raw).toEqual(body);
    });
  }

  it("successful Responses raw events and assembled content retain genuine text", async () => {
    const genuine = `${REGISTERED} ${UNKNOWN}`;
    const events: JsonObject[] = [{ type: "response.output_text.delta", delta: genuine }, { type: "response.completed", response: { status: "completed", output_text: genuine, error: null } }];
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => sse(events));
    const result = await capture(new StructuredResponsesProvider(options(fetch)));
    expect(result.error).toBeUndefined();
    expect(result.events.filter((event) => event.kind === "model.stream.raw").map((event) => event.raw)).toEqual(events);
    expect(result.events.at(-1)?.response?.content).toBe(genuine);
  });

  for (const method of ["generate", "stream"] as const) {
    it(`${method}: max_output_tokens retains completion semantics, typed usage and genuine partial output`, async () => {
      const genuine = `${REGISTERED} ${UNKNOWN}`;
      const body = { status: "incomplete", incomplete_details: { reason: "max_output_tokens", message: diagnostic().message }, output_text: genuine, output: [], retained: diagnostic(), usage: { input_tokens: 2, output_tokens: 1 } };
      const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => method === "generate" ? Response.json(body) : sse([{ type: "response.output_text.delta", delta: genuine }, { type: "response.incomplete", response: body }]));
      const provider = new StructuredResponsesProvider(options(fetch));
      if (method === "generate") {
        const result = await provider.generate(request());
        expect(result.content).toBe(genuine);
        expect(result.raw).toMatchObject({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output_text: genuine });
        const raw = result.raw as JsonObject;
        expectMasked({ retained: raw.retained, details: raw.incomplete_details });
      } else {
        const result = await capture(provider);
        expect(result.error).toBeUndefined();
        const completed = result.events.at(-1);
        expect(completed?.kind).toBe("model.stream.completed");
        expect(completed?.response?.content).toBe(genuine);
        expect(completed?.response?.raw).toMatchObject({ status: "incomplete" });
        const event = result.events.find((item) => item.kind === "model.stream.raw" && (item.raw as JsonObject).type === "response.incomplete");
        const raw = (event?.raw as JsonObject).response as JsonObject;
        expectMasked({ retained: raw.retained, details: raw.incomplete_details });
      }
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  }

  it("incomplete known-value sources withhold diagnostics without making a successful response fail", async () => {
    registerKnownSecretValuesSource(() => ({ values: [], complete: false }));
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ status: "failed", error: { message: REGISTERED, status_code: 429 } }));
    const result = await new StructuredResponsesProvider(options(fetch)).generate(request());
    expectMasked(result, [REGISTERED]);
    expect(result.raw).toMatchObject({ status: "failed", error: { status_code: 429 } });
    const okFetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ status: "completed", output_text: UNKNOWN }));
    expect((await new StructuredResponsesProvider(options(okFetch)).generate(request())).content).toBe(UNKNOWN);
  });
});

// Numeric JSON spellings are diagnostic values too; status remains a typed three-digit field.
describe("GW200 F1 numeric diagnostic spellings", () => {
  it("masks a registered numeric value without changing status or unrelated numbers", async () => {
    const numeric = "1234567890123456"; // public synthetic registered value
    registerKnownSecretValuesSource(() => [numeric]);
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({
      status: "failed",
      error: { status_code: 429, retryable: false, message: UNKNOWN, scalar: 1234567890123456 },
      retained: { scalar: 1234567890123456, unknown: 2345678901234567 }
    }));
    const result = await new StructuredResponsesProvider(options(fetch)).generate(request());
    expectMasked(result, [numeric]);
    expect(result.raw).toMatchObject({
      status: "failed", error: { status_code: 429, retryable: false, message: UNKNOWN },
      retained: { unknown: 2345678901234567 }
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
