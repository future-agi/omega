// R1-core-models-b (ruling 104, Q-c): the retry and replay classifiers decide on an error's type and fields
// (a TimeoutError by name or code, ModelStreamInterruptedError by type, an HTTP status from status, statusCode or a
// numeric code) before any message pattern. A call's TimeoutError names its limit ("received nothing for 503 ms"), so
// a message pattern read first took a timeoutMs of 500 to 599 for a server error and one of 400, 401, 403, 404, 405
// or 422 for a client error. Repro: R1-core-models-verify LOW-1.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { modelCall } from "./model-call-deadline.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { createRetryingModelProvider, isTransientModelError, modelErrorHttpStatus } from "./model-retry.js";
import { ModelStreamInterruptedError } from "./model-stream-integrity.js";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import type { ModelRequest } from "./types.js";

/** The TimeoutError a model call throws when nothing arrives for `timeoutMs`: a real call, against a silent fetch. */
async function idleTimeout(timeoutMs: number): Promise<unknown> {
  const silent = ((_input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
  const call = modelCall(silent, undefined, { timeoutMs });
  return call.fetch("http://127.0.0.1:9/never", { signal: call.signal! }).then(() => undefined, (error: unknown) => error);
}

/** The TimeoutError of a call's wall clock, `totalTimeoutMs`. */
async function wallClockTimeout(totalTimeoutMs: number): Promise<unknown> {
  const silent = ((_input: string | URL | Request, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
  const call = modelCall(silent, undefined, { timeoutMs: 0, totalTimeoutMs });
  return call.fetch("http://127.0.0.1:9/never", { signal: call.signal! }).then(() => undefined, (error: unknown) => error);
}

describe("a timeout is a timeout, whatever number its message names", () => {
  it.each([500, 503])("timeoutMs %i: the TimeoutError has no HTTP status and is transient as a timeout", async (ms) => {
    const error = await idleTimeout(ms);
    expect((error as Error).name).toBe("TimeoutError");
    expect((error as Error).message).toContain(`received nothing for ${ms} ms`);
    expect(modelErrorHttpStatus(error)).toBeUndefined();
    expect(isTransientModelError(error)).toBe(true);
  });

  it.each([400, 401, 403, 404, 405, 422])("timeoutMs %i: the TimeoutError is still transient, not a client error", async (ms) => {
    const error = await idleTimeout(ms);
    expect(modelErrorHttpStatus(error)).toBeUndefined();
    expect(isTransientModelError(error)).toBe(true);
  });

  it.each([404, 503])("totalTimeoutMs %i: the wall clock's TimeoutError has no HTTP status and is transient", async (ms) => {
    const error = await wallClockTimeout(ms);
    expect((error as Error).message).toContain(`ran for ${ms} ms`);
    expect(modelErrorHttpStatus(error)).toBeUndefined();
    expect(isTransientModelError(error)).toBe(true);
  });

  it("a TimeoutError named only by its code, and one wrapped as another error's cause, decide the same way", () => {
    const byCode = Object.assign(new Error("deadline passed after 404 ms"), { code: "TIMEOUT_ERR" });
    expect(isTransientModelError(byCode)).toBe(true);
    const wrapped = new Error("Model provider x failed", { cause: new DOMException("The operation was aborted due to timeout: 503 ms", "TimeoutError") });
    expect(modelErrorHttpStatus(wrapped)).toBeUndefined();
    expect(isTransientModelError(wrapped)).toBe(true);
  });

  it("the type decides before any field: a TimeoutError or a cut stream that carries a status (or a cause with one) has no HTTP status", () => {
    const timeoutWithStatus = Object.assign(new Error("deadline passed"), { name: "TimeoutError", status: 504 });
    expect(modelErrorHttpStatus(timeoutWithStatus)).toBeUndefined();
    expect(isTransientModelError(timeoutWithStatus)).toBe(true);
    const timeoutOverAnswer = Object.assign(new Error("deadline passed", { cause: { status: 400 } }), { name: "TimeoutError" });
    expect(modelErrorHttpStatus(timeoutOverAnswer)).toBeUndefined();
    expect(isTransientModelError(timeoutOverAnswer)).toBe(true);
    const cutOverAnswer = new ModelStreamInterruptedError("p", "chat.completions", "finish_reason");
    Object.assign(cutOverAnswer, { cause: { status: 404 } });
    expect(modelErrorHttpStatus(cutOverAnswer)).toBeUndefined();
    expect(isTransientModelError(cutOverAnswer)).toBe(true);
  });

  it("a cut stream is transient by its type, and has no HTTP status, whatever its message says", () => {
    const cut = new ModelStreamInterruptedError("p", "chat.completions", "finish_reason", "stream cut after the vendor's 400");
    expect(modelErrorHttpStatus(cut)).toBeUndefined();
    expect(isTransientModelError(cut)).toBe(true);
  });
});

describe("a real HTTP status is still read as one", () => {
  it.each([
    [500, true],
    [503, true],
    [429, true],
    [400, false],
    [404, false]
  ])("ModelProviderHttpError %i", (status, transient) => {
    const error = new ModelProviderHttpError(`Model provider p failed: ${status} {}`, status);
    expect(modelErrorHttpStatus(error)).toBe(status);
    expect(isTransientModelError(error)).toBe(transient);
  });

  it("statusCode and a numeric code (OpenRouter's error chunk) are statuses; the message is read only when no field says", () => {
    expect(modelErrorHttpStatus({ statusCode: 502, message: "x" })).toBe(502);
    expect(modelErrorHttpStatus({ code: 503, message: "x" })).toBe(503);
    // The field decides, though the message names a server error.
    expect(isTransientModelError({ code: 404, message: "retry later: upstream 503" })).toBe(false);
    expect(isTransientModelError({ status: 503, message: "bad request 400" })).toBe(true);
    // No field: the message is the last resort, as before.
    expect(modelErrorHttpStatus(new Error("upstream 503"))).toBeUndefined();
    expect(isTransientModelError(new Error("upstream 503"))).toBe(true);
    expect(isTransientModelError(new Error("400 bad request"))).toBe(false);
  });
});

describe("a replay rule built on modelErrorHttpStatus never resends a timed-out call", () => {
  let server: Server;
  let base: string;
  let calls = 0;
  beforeAll(async () => {
    server = createServer((req) => {
      calls += 1;
      req.resume(); // never answers
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const request = { agent: { id: "a", name: "a", instructions: "sys", model: "c:m", tools: [] }, messages: [{ role: "user", content: "hi" }], tools: [], modalities: ["text"] } as unknown as ModelRequest;

  it("timeoutMs 503 against a silent server: one call, a TimeoutError, no resend; a message pattern would have resent it", async () => {
    const provider = (onRetry: () => void, replay: (error: unknown) => boolean) =>
      createRetryingModelProvider(new ChatCompletionsCompatibleProvider({ id: "c:m", model: "m", baseUrl: `${base}/v1`, apiKey: "k", timeoutMs: 503 }), {
        maxRetries: 1,
        baseDelayMs: 0,
        sleep: async () => undefined,
        onRetry,
        isAdditionalReplaySafe: replay
      });
    let retries = 0;
    calls = 0;
    const typed = await provider(() => (retries += 1), (error) => modelErrorHttpStatus(error) === 503).generate(request).catch((error: unknown) => error);
    expect((typed as Error).name).toBe("TimeoutError");
    expect([calls, retries]).toEqual([1, 0]);
    // The rule the docs taught before: it reads "503 ms" as a 503 and sends the timed-out call again.
    retries = 0;
    calls = 0;
    await provider(() => (retries += 1), (error) => /\b503\b/.test(String((error as Error)?.message))).generate(request).catch(() => undefined);
    expect([calls, retries]).toEqual([2, 1]);
  }, 15_000);
});
