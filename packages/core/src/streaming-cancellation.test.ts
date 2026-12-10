import { expect, it, vi } from "vitest";
import { collectModelStream, streamModelResponse } from "./streaming.js";
import { promiseWithAbort } from "./streaming-abort.js";
import type { ModelProvider, ModelRequest, ModelStreamEvent } from "./types.js";

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const request = (signal: AbortSignal): ModelRequest => ({
  agent: { id: "stream-test", name: "Stream test", instructions: "Wait", model: "held" },
  messages: [], tools: [], modalities: ["text"], signal
});
const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

it.each(["resolve", "reject"] as const)("abandons a held next/return, observes late %s, and removes the abort listener", async (settlement) => {
  const stop = new AbortController(), began = deferred<void>();
  const pending = deferred<IteratorResult<ModelStreamEvent>>(), cleanup = deferred<IteratorResult<ModelStreamEvent>>();
  const next = vi.fn(() => { began.resolve(); return pending.promise; });
  const finish = vi.fn(() => cleanup.promise);
  const events: AsyncIterable<ModelStreamEvent> = { [Symbol.asyncIterator]: () => ({ next, return: finish }) };
  const add = vi.spyOn(stop.signal, "addEventListener"), remove = vi.spyOn(stop.signal, "removeEventListener");
  const onEvent = vi.fn();
  const running = collectModelStream(events, { signal: stop.signal, onEvent });
  await began.promise;
  const reason = new Error("stop held iterator"); stop.abort(reason);
  await expect(running).rejects.toBe(reason);
  expect(finish).toHaveBeenCalledTimes(1); expect(next).toHaveBeenCalledTimes(1); expect(onEvent).not.toHaveBeenCalled();
  for (const [name, callback] of add.mock.calls) expect(remove.mock.calls.some(([type, listener]) => name === type && callback === listener)).toBe(true);
  if (settlement === "reject") pending.reject(new Error("late next rejection"));
  else pending.resolve({ done: false, value: { kind: "model.stream.delta", content: "too late" } });
  cleanup.reject(new Error("late return rejection"));
  await tick(); expect(onEvent).not.toHaveBeenCalled();
}, 1000);

it("requests native generator cleanup without waiting for its held provider promise", async () => {
  const stop = new AbortController(), began = deferred<void>(), held = deferred<void>();
  const cleanup = vi.fn(); let providerSignal: AbortSignal | undefined;
  const provider: ModelProvider = {
    id: "held", supports: ["text"], generate: async () => { throw new Error("must stream"); },
    async *stream(req) {
      providerSignal = req.signal; began.resolve();
      try { await held.promise; yield { kind: "model.stream.delta", content: "late" }; }
      finally { cleanup(); }
    }
  };
  const running = collectModelStream(streamModelResponse(provider, request(stop.signal)));
  await began.promise; stop.abort(new Error("deadline"));
  await expect(running).rejects.toThrow("deadline");
  expect(providerSignal?.aborted).toBe(true); expect(cleanup).not.toHaveBeenCalled();
  held.resolve(); await tick(); expect(cleanup).toHaveBeenCalledTimes(1);
}, 1000);

it("settles cancellation even if an event observer never settles", async () => {
  const stop = new AbortController(), began = deferred<void>();
  const running = collectModelStream([{ kind: "model.stream.delta", content: "a" }], {
    signal: stop.signal, onEvent: () => { began.resolve(); return new Promise(() => undefined); }
  });
  await began.promise; stop.abort(new Error("observer deadline"));
  await expect(running).rejects.toThrow("observer deadline");
}, 1000);

it("observes a rejection returned by work that synchronously aborted its signal", async () => {
  const stop = new AbortController();
  stop.abort(new Error("already stopped"));
  await expect(promiseWithAbort(Promise.reject(new Error("late rejection")), stop.signal, () => new Error("fallback"))).rejects.toThrow("already stopped");
  await tick();
});

it("does not pull an already-aborted stream and still requests cleanup", async () => {
  const next = vi.fn(), finish = vi.fn(async () => ({ done: true as const, value: undefined }));
  const events: AsyncIterable<ModelStreamEvent> = { [Symbol.asyncIterator]: () => ({ next, return: finish }) };
  await expect(collectModelStream(events, { signal: AbortSignal.abort(new Error("pre-abort")) })).rejects.toThrow("pre-abort");
  expect(next).not.toHaveBeenCalled(); expect(finish).toHaveBeenCalledTimes(1);
});
