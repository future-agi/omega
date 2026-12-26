import { afterEach, describe, expect, it, vi } from "vitest";
import { modelCall } from "./model-call-deadline.js";
import { ChatCompletionsCompatibleProvider } from "./models.js";
import { captureOneKeyGatewayEvidence, isOneKeyReplayForbidden, oneKeyGatewayEvidenceOf, startOneKeyGatewayAttempt } from "./one-key-gateway-evidence.js";
import { OneKeyGatewayOutcomeUnknownError } from "./one-key-gateway-outcome.js";
import type { ModelRequest } from "./types.js";

// Synthetic signal-insensitive transports only: no network or credentials.
const url = "http://127.0.0.1/deadline-fixture";
const limits = [
  { option: "timeoutMs", options: { timeoutMs: 10 } },
  { option: "totalTimeoutMs", options: { timeoutMs: 0, totalTimeoutMs: 10 } }
] as const;
const request: ModelRequest = {
  agent: { id: "fixture", name: "fixture", instructions: "Reply briefly.", model: "fixture", tools: [] },
  messages: [{ role: "user", content: "hello" }], tools: [], modalities: ["text"]
};

// Inspect settlement without awaiting a promise that is deliberately stuck on the RED arm.
function observe(work: Promise<unknown>) {
  const result: { status: "pending" | "fulfilled" | "rejected"; value: unknown } = { status: "pending", value: undefined };
  void work.then(
    (value) => { result.status = "fulfilled"; result.value = value; },
    (error: unknown) => { result.status = "rejected"; result.value = error; }
  );
  return result;
}

afterEach(() => { vi.clearAllTimers(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe("pre-header deadlines do not depend on fetch honoring abort", () => {
  for (const { option, options } of limits) {
    it(`${option}: a never-settling fetch rejects promptly and detaches its listener`, async () => {
      vi.useFakeTimers();
      const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise<Response>(() => {}));
      const call = modelCall(fetch, undefined, options);
      const add = vi.spyOn(call.signal!, "addEventListener");
      const remove = vi.spyOn(call.signal!, "removeEventListener");
      const result = observe(call.fetch(url, { signal: call.signal }));
      await vi.advanceTimersByTimeAsync(9);
      expect(result.status).toBe("pending");
      await vi.advanceTimersByTimeAsync(2);
      expect(result.status).toBe("rejected");
      expect(result.value).toMatchObject({ name: "TimeoutError", message: expect.stringContaining(option) });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]![1]);
      expect(vi.getTimerCount()).toBe(0);
    });

    for (const mode of ["generate", "stream"] as const) {
      it(`${option}: public ${mode} settles even when fetch never does`, async () => {
        vi.useFakeTimers();
        const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise<Response>(() => {}));
        const provider = new ChatCompletionsCompatibleProvider({ id: "fixture", model: "fixture", baseUrl: url, fetch, ...options });
        const result = observe(mode === "generate" ? provider.generate(request) : provider.stream(request)[Symbol.asyncIterator]().next());
        await vi.advanceTimersByTimeAsync(11);
        expect(result.status).toBe("rejected");
        expect(result.value).toMatchObject({ name: "TimeoutError", message: expect.stringContaining(option) });
        expect(fetch).toHaveBeenCalledTimes(1);
      });
    }
  }

  it("cancels late headers without waiting for body cancellation and retains their captured evidence", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const answer = new Response(new ReadableStream<Uint8Array>({ cancel }), { headers: { "x-agentcc-dispatched": "true" } });
    const evidence = captureOneKeyGatewayEvidence(answer);
    const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise<Response>((resolve) => { setTimeout(() => resolve(answer), 20); }));
    const call = modelCall(fetch, undefined, { timeoutMs: 10 });
    const result = observe(call.fetch(url, { signal: call.signal }));
    await vi.advanceTimersByTimeAsync(11);
    expect(result.status).toBe("rejected");
    expect(result.value).toMatchObject({ name: "TimeoutError" });
    await vi.advanceTimersByTimeAsync(10);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(oneKeyGatewayEvidenceOf(result.value)).toBe(evidence);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not await cancellation when headers resolve in the abort handler", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn(() => new Promise<void>(() => {}));
    const answer = new Response(new ReadableStream<Uint8Array>({ cancel }));
    const fetch = vi.fn<typeof globalThis.fetch>((_input, init) => new Promise<Response>((resolve) => {
      init!.signal!.addEventListener("abort", () => resolve(answer), { once: true });
    }));
    const call = modelCall(fetch, undefined, { timeoutMs: 10 });
    const result = observe(call.fetch(url, { signal: call.signal }));
    await vi.advanceTimersByTimeAsync(11);
    expect(result.status).toBe("rejected");
    expect(result.value).toMatchObject({ name: "TimeoutError" });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("observes a late transport rejection without replacing the timeout", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>(() => new Promise<Response>((_resolve, reject) => {
      setTimeout(() => reject(new TypeError("late transport failure")), 20);
    }));
    const call = modelCall(fetch, undefined, { timeoutMs: 10 });
    const result = observe(call.fetch(url, { signal: call.signal }));
    await vi.advanceTimersByTimeAsync(11);
    expect(result.status).toBe("rejected");
    const reason = result.value;
    await vi.advanceTimersByTimeAsync(10);
    expect(result.value).toBe(reason);
    expect(reason).toMatchObject({ name: "TimeoutError" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("preserves the typed one-key no-response outcome through asynchronous abort wrappers", async () => {
    vi.useFakeTimers();
    const outcome = new OneKeyGatewayOutcomeUnknownError();
    const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      try {
        return await new Promise<Response>((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(new TypeError("transport abort")), { once: true });
        });
      } catch {
        throw outcome;
      }
    });
    const call = modelCall(fetch, undefined, { timeoutMs: 10 });
    const result = observe(call.fetch(url, { signal: call.signal }));
    await vi.advanceTimersByTimeAsync(11);
    expect(result.status).toBe("rejected");
    expect(result.value).toBe(outcome);
    expect(isOneKeyReplayForbidden(result.value)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("retains the provisional one-key replay veto even if the physical send never settles", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn<typeof globalThis.fetch>(() => {
      startOneKeyGatewayAttempt((text) => text);
      return new Promise<Response>(() => {});
    });
    const call = modelCall(fetch, undefined, { timeoutMs: 10 });
    const result = observe(call.fetch(url, { signal: call.signal }));
    await vi.advanceTimersByTimeAsync(11);
    expect(result.status).toBe("rejected");
    expect(result.value).toMatchObject({ name: "TimeoutError" });
    expect(oneKeyGatewayEvidenceOf(result.value)).toEqual({ dispatched: "unknown" });
    expect(isOneKeyReplayForbidden(result.value)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  for (const mode of ["response", "rejection", "throw"] as const) {
    it(`preserves a prompt ${mode} and cleans up the abort listener`, async () => {
      vi.useFakeTimers();
      const answer = new Response(null, { status: 204 });
      const error = new TypeError("prompt transport failure");
      const fetch = vi.fn<typeof globalThis.fetch>(() => {
        if (mode === "throw") throw error;
        return mode === "response" ? Promise.resolve(answer) : Promise.reject(error);
      });
      const call = modelCall(fetch, undefined, { timeoutMs: 10 });
      const add = vi.spyOn(call.signal!, "addEventListener");
      const remove = vi.spyOn(call.signal!, "removeEventListener");
      const result = observe(call.fetch(url, { signal: call.signal }));
      await vi.advanceTimersByTimeAsync(1);
      expect(result.status).toBe(mode === "response" ? "fulfilled" : "rejected");
      expect(result.value).toBe(mode === "response" ? answer : error);
      expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]![1]);
      expect(vi.getTimerCount()).toBe(0);
      expect(fetch).toHaveBeenCalledTimes(1);
    });
  }

  it("passes the request, the response and the caller signal on unchanged when both deadlines are disabled", async () => {
    const response = new Response("ok");
    const fetch = vi.fn<typeof globalThis.fetch>(async () => response);
    const signal = new AbortController().signal;
    const call = modelCall(fetch, signal, { timeoutMs: 0, totalTimeoutMs: 0 });
    expect(call.signal).toBe(signal);
    expect(fetch).not.toHaveBeenCalled();
    const init: RequestInit = { method: "POST", body: "{}", signal };
    expect(await call.fetch("https://host.example/v1", init)).toBe(response);
    expect(fetch.mock.calls).toEqual([["https://host.example/v1", init]]);
    expect(fetch.mock.calls[0]![1]).toBe(init);
  });
});
