import { getEventListeners } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

type Slot = { ok: true; response: ModelResponse } | { ok: false; error: unknown };
type IndexedSlot = Slot & { index: number };
interface Options { concurrency?: number; signal?: AbortSignal; returnExceptions?: boolean }
interface BatchModule {
  batchGenerate(provider: ModelProvider, requests: readonly ModelRequest[], options?: Options): Promise<ModelResponse[] | Slot[]>;
  batchGenerateAsCompleted(provider: ModelProvider, requests: readonly ModelRequest[], options?: Options): AsyncGenerator<IndexedSlot, void, unknown>;
}

// Keep the tests collectible before the new module exists: every case fails an assertion, not an import.
async function api(): Promise<BatchModule> {
  const path = "./model-batch.js";
  const loaded = await import(path).catch(() => undefined) as BatchModule | undefined;
  expect(loaded, "model-batch module must exist").toBeDefined();
  expect(loaded?.batchGenerate).toBeTypeOf("function");
  expect(loaded?.batchGenerateAsCompleted).toBeTypeOf("function");
  return loaded!;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function flush() { for (let i = 0; i < 30; i += 1) await Promise.resolve(); }
function request(index = 0, signal?: AbortSignal): ModelRequest {
  return {
    agent: { name: "Batch fixture", instructions: "Answer", model: "fixture" },
    messages: [{ role: "user", content: String(index) }], tools: [], modalities: ["text"],
    ...(signal === undefined ? {} : { signal })
  };
}
const requests = (count: number) => Array.from({ length: count }, (_, index) => request(index));
const response = (index: number): ModelResponse => ({ content: String(index) });
function controlled() {
  const calls: Array<{ request: ModelRequest; result: ReturnType<typeof deferred<ModelResponse>> }> = [];
  let active = 0;
  let peak = 0;
  const provider: ModelProvider = {
    id: "fixture", supports: ["text"],
    generate(input) {
      const result = deferred<ModelResponse>();
      calls.push({ request: input, result });
      active += 1;
      peak = Math.max(peak, active);
      // Deliberately ignores cancellation, like an uncooperative third-party provider.
      return result.promise.then(
        (value) => { active -= 1; return value; },
        (error: unknown) => { active -= 1; throw error; }
      );
    }
  };
  return { provider, calls, get active() { return active; }, get peak() { return peak; } };
}
function immediate(generate: ModelProvider["generate"] = async () => response(0)): ModelProvider {
  return { id: "fixture", supports: ["text"], generate };
}

// These are deterministic client-side fixtures, not live-provider or benchmark evidence.
describe("model batch", () => {
  it("preserves input order and response identity while bounding provider calls", async () => {
    const { batchGenerate } = await api();
    const fake = controlled();
    const pending = batchGenerate(fake.provider, requests(5), { concurrency: 2 });
    await flush();
    expect(fake.calls).toHaveLength(2);
    const values = Array.from({ length: 5 }, (_, i) => response(i));
    fake.calls[1]!.result.resolve(values[1]!);
    await flush();
    expect(fake.calls).toHaveLength(3);
    fake.calls[2]!.result.resolve(values[2]!);
    await flush();
    fake.calls[0]!.result.resolve(values[0]!);
    await flush();
    expect(fake.calls).toHaveLength(5);
    fake.calls[4]!.result.resolve(values[4]!);
    fake.calls[3]!.result.resolve(values[3]!);
    const result = await pending;
    expect(result).toEqual(values);
    values.forEach((value, index) => expect(result[index]).toBe(value));
    expect(fake.peak).toBe(2);
    expect(fake.active).toBe(0);
  });

  it("defaults to four concurrent calls", async () => {
    const { batchGenerate } = await api();
    const fake = controlled();
    const pending = batchGenerate(fake.provider, requests(6));
    await flush();
    expect(fake.calls).toHaveLength(4);
    fake.calls.slice().forEach((call, i) => call.result.resolve(response(i)));
    await flush();
    expect(fake.calls).toHaveLength(6);
    fake.calls.slice(4).forEach((call, i) => call.result.resolve(response(i + 4)));
    await pending;
    expect(fake.peak).toBe(4);
  });

  it("returns discriminated slots, including synchronous throws and undefined rejections, without retries", async () => {
    const { batchGenerate } = await api();
    const error = new Error("item failed");
    const values = [response(0), response(3)];
    const generate = vi.fn<ModelProvider["generate"]>()
      .mockResolvedValueOnce(values[0]!)
      .mockImplementationOnce(() => { throw error; })
      .mockRejectedValueOnce(undefined)
      .mockResolvedValueOnce(values[1]!);
    await expect(batchGenerate(immediate(generate), requests(4), { returnExceptions: true, concurrency: 1 })).resolves.toEqual([
      { ok: true, response: values[0] }, { ok: false, error }, { ok: false, error: undefined }, { ok: true, response: values[1] }
    ]);
    expect(generate).toHaveBeenCalledTimes(4);
  });

  it("fails fast, aborts uncooperative calls, stops launches and consumes late rejections", async () => {
    const { batchGenerate } = await api();
    const fake = controlled();
    const error = new Error("first failure");
    const pending = batchGenerate(fake.provider, requests(5), { concurrency: 2 });
    const rejected = expect(pending).rejects.toBe(error);
    await flush();
    fake.calls[1]!.result.reject(error);
    await flush();
    await rejected;
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]!.request.signal?.aborted).toBe(true);
    expect(fake.calls[0]!.request.signal?.reason).toBe(error);
    fake.calls[0]!.result.reject(new Error("late ignored failure"));
    await flush();
    expect(fake.calls).toHaveLength(2);
  });

  it("stops immediately on a synchronous throw in default mode", async () => {
    const { batchGenerate } = await api();
    const error = new Error("sync failure");
    const generate = vi.fn<ModelProvider["generate"]>(() => { throw error; });
    await expect(batchGenerate(immediate(generate), requests(5))).rejects.toBe(error);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("caller abort rejects promptly even with returnExceptions=%s", async (returnExceptions) => {
    const { batchGenerate } = await api();
    const fake = controlled();
    const controller = new AbortController();
    const error = { reason: "caller stopped" };
    const pending = batchGenerate(fake.provider, requests(5), { concurrency: 2, signal: controller.signal, returnExceptions });
    const rejected = expect(pending).rejects.toBe(error);
    await flush();
    controller.abort(error);
    await flush();
    await rejected;
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls.every((call) => call.request.signal?.aborted && call.request.signal.reason === error)).toBe(true);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    fake.calls.forEach((call) => call.result.reject(new Error("late")));
    await flush();
  });

  it.each([0, 2])("pre-aborted callers reject without dispatch for %s requests", async (count) => {
    const { batchGenerate, batchGenerateAsCompleted } = await api();
    const controller = new AbortController();
    controller.abort("already stopped");
    const generate = vi.fn<ModelProvider["generate"]>();
    const provider = immediate(generate);
    await expect(batchGenerate(provider, requests(count), { signal: controller.signal })).rejects.toBe("already stopped");
    await expect(batchGenerateAsCompleted(provider, requests(count), { signal: controller.signal }).next()).rejects.toBe("already stopped");
    expect(generate).not.toHaveBeenCalled();
  });

  it("shallow-copies own payload fields without mutation, overriding only signal", async () => {
    const { batchGenerate } = await api();
    const fake = controlled();
    const caller = new AbortController();
    const local = new AbortController();
    const marker = Symbol("extension");
    const original = Object.freeze({ ...request(0, local.signal), temperature: 0.2, metadata: { fixture: true }, [marker]: { value: 1 } });
    const pending = batchGenerate(fake.provider, [original], { signal: caller.signal });
    await flush();
    const seen = fake.calls[0]!.request;
    expect(seen).not.toBe(original);
    for (const key of Reflect.ownKeys(original).filter((key) => key !== "signal")) {
      expect(Reflect.get(seen, key)).toBe(Reflect.get(original, key));
    }
    expect(seen.signal).toBeInstanceOf(AbortSignal);
    expect(seen.signal).not.toBe(local.signal);
    expect(original.signal).toBe(local.signal);
    fake.calls[0]!.result.resolve(response(0));
    await pending;
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
    expect(getEventListeners(local.signal, "abort")).toHaveLength(0);
    caller.abort("after completion");
    local.abort("after completion");
    expect(seen.signal?.aborted).toBe(false);
  });

  it("ignores inherited option and request fields, including throwing inherited getters", async () => {
    const { batchGenerate } = await api();
    const base = Object.create(null) as object;
    for (const key of ["concurrency", "signal", "returnExceptions", "temperature"]) {
      Object.defineProperty(base, key, { get() { throw new Error("inherited field read"); } });
    }
    const options = Object.create(base) as Options;
    const inputs = requests(5).map((value) => Object.assign(Object.create(base) as ModelRequest, value));
    const fake = controlled();
    const pending = batchGenerate(fake.provider, inputs, options);
    await flush();
    expect(fake.calls).toHaveLength(4);
    expect(fake.calls[0]!.request.temperature).toBeUndefined();
    expect(Object.hasOwn(fake.calls[0]!.request, "temperature")).toBe(false);
    fake.calls.slice().forEach((call, index) => call.result.resolve(response(index)));
    await flush();
    fake.calls[4]!.result.resolve(response(4));
    await expect(pending).resolves.toEqual(requests(5).map((_, index) => response(index)));
  });

  it("request abort is an item failure and does not release a physically pending provider slot", async () => {
    const { batchGenerateAsCompleted } = await api();
    const fake = controlled();
    const controller = new AbortController();
    const iterator = batchGenerateAsCompleted(fake.provider, [request(0, controller.signal), request(1)], { concurrency: 1, returnExceptions: true });
    const first = iterator.next();
    await flush();
    controller.abort("item cancelled");
    await expect(first).resolves.toEqual({ done: false, value: { index: 0, ok: false, error: "item cancelled" } });
    const second = iterator.next();
    await flush();
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.request.signal?.reason).toBe("item cancelled");
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    fake.calls[0]!.result.reject("late provider failure");
    await flush();
    expect(fake.calls).toHaveLength(2);
    fake.calls[1]!.result.resolve(response(1));
    await expect(second).resolves.toEqual({ done: false, value: { index: 1, ok: true, response: response(1) } });
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
    expect(fake.peak).toBe(1);
  });

  it("pre-aborted request signals produce slots without calling the provider", async () => {
    const { batchGenerate } = await api();
    const controller = new AbortController();
    controller.abort("skip item");
    const generate = vi.fn<ModelProvider["generate"]>().mockResolvedValue(response(1));
    await expect(batchGenerate(immediate(generate), [request(0, controller.signal), request(1)], { returnExceptions: true })).resolves.toEqual([
      { ok: false, error: "skip item" }, { ok: true, response: response(1) }
    ]);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("request abort in default mode aborts siblings and rejects", async () => {
    const { batchGenerate } = await api();
    const controller = new AbortController();
    const fake = controlled();
    const pending = batchGenerate(fake.provider, [request(0, controller.signal), request(1), request(2)], { concurrency: 2 });
    const rejected = expect(pending).rejects.toBe("item stopped");
    await flush();
    controller.abort("item stopped");
    await rejected;
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]!.request.signal?.reason).toBe("item stopped");
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("settles an empty input without calling the provider", async () => {
    const { batchGenerate, batchGenerateAsCompleted } = await api();
    const generate = vi.fn<ModelProvider["generate"]>();
    const provider = immediate(generate);
    await expect(batchGenerate(provider, [])).resolves.toEqual([]);
    await expect(batchGenerate(provider, [], { returnExceptions: true })).resolves.toEqual([]);
    await expect(batchGenerateAsCompleted(provider, []).next()).resolves.toEqual({ done: true, value: undefined });
    expect(generate).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "2", null])("rejects invalid concurrency %s before dispatch", async (concurrency) => {
    const { batchGenerate, batchGenerateAsCompleted } = await api();
    const generate = vi.fn<ModelProvider["generate"]>();
    const provider = immediate(generate);
    const options = { concurrency } as Options;
    await expect(batchGenerate(provider, [], options)).rejects.toThrow(/concurrency/i);
    await expect((async () => batchGenerateAsCompleted(provider, [], options).next())()).rejects.toThrow(/concurrency/i);
    expect(generate).not.toHaveBeenCalled();
  });
});

describe("model batch as completed", () => {
  it("yields actual completion order and indexes even while the consumer is paused", async () => {
    const { batchGenerateAsCompleted } = await api();
    const fake = controlled();
    const caller = new AbortController();
    const iterator = batchGenerateAsCompleted(fake.provider, requests(4), { concurrency: 4, signal: caller.signal, returnExceptions: true });
    const next = iterator.next();
    await flush();
    fake.calls[2]!.result.resolve(response(2));
    await expect(next).resolves.toEqual({ done: false, value: { index: 2, ok: true, response: response(2) } });
    fake.calls[3]!.result.reject("third failed");
    await flush();
    fake.calls[1]!.result.resolve(response(1));
    await flush();
    fake.calls[0]!.result.resolve(response(0));
    await flush();
    expect((await iterator.next()).value).toEqual({ index: 3, ok: false, error: "third failed" });
    expect((await iterator.next()).value).toEqual({ index: 1, ok: true, response: response(1) });
    expect((await iterator.next()).value).toEqual({ index: 0, ok: true, response: response(0) });
    expect((await iterator.next()).done).toBe(true);
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
  });

  it("counts buffered completions against concurrency, so a paused consumer stops new launches", async () => {
    const { batchGenerateAsCompleted } = await api();
    const fake = controlled();
    const iterator = batchGenerateAsCompleted(fake.provider, requests(4), { concurrency: 1 });
    const first = iterator.next();
    await flush();
    fake.calls[0]!.result.resolve(response(0));
    await expect(first).resolves.toEqual({ done: false, value: { index: 0, ok: true, response: response(0) } });
    await flush();
    expect(fake.calls).toHaveLength(2);
    // The consumer pauses: the completed second result is buffered and nothing else may launch.
    fake.calls[1]!.result.resolve(response(1));
    await flush();
    expect(fake.calls).toHaveLength(2);
    // Each dequeue frees one slot.
    expect((await iterator.next()).value).toEqual({ index: 1, ok: true, response: response(1) });
    await flush();
    expect(fake.calls).toHaveLength(3);
    fake.calls[2]!.result.resolve(response(2));
    expect((await iterator.next()).value).toEqual({ index: 2, ok: true, response: response(2) });
    await flush();
    fake.calls[3]!.result.resolve(response(3));
    expect((await iterator.next()).value).toEqual({ index: 3, ok: true, response: response(3) });
    expect((await iterator.next()).done).toBe(true);
    expect(fake.peak).toBe(1);
  });

  it("keeps order and bounds while the buffer never fully drains", async () => {
    const { batchGenerateAsCompleted } = await api();
    const fake = controlled();
    const iterator = batchGenerateAsCompleted(fake.provider, requests(8), { concurrency: 2 });
    const first = iterator.next();
    await flush();
    fake.calls[0]!.result.resolve(response(0));
    fake.calls[1]!.result.resolve(response(1));
    expect((await first).value).toEqual({ index: 0, ok: true, response: response(0) });
    await flush();
    // Each dequeue admits one call; settle it before the next dequeue so one result always stays unread.
    for (let index = 1; index < 8; index += 1) {
      fake.calls[index + 1]?.result.resolve(response(index + 1));
      await flush();
      expect((await iterator.next()).value).toEqual({ index, ok: true, response: response(index) });
      await flush();
    }
    expect((await iterator.next()).done).toBe(true);
    expect(fake.calls).toHaveLength(8);
    expect(fake.peak).toBeLessThanOrEqual(2);
  });

  it("fails fast during a consumer pause, cancelling siblings without another next call", async () => {
    const { batchGenerateAsCompleted } = await api();
    const fake = controlled();
    const iterator = batchGenerateAsCompleted(fake.provider, requests(5), { concurrency: 2 });
    const next = iterator.next();
    await flush();
    fake.calls[0]!.result.resolve(response(0));
    await next;
    await flush();
    fake.calls[1]!.result.reject("paused failure");
    await flush();
    expect(fake.calls).toHaveLength(3);
    expect(fake.calls[2]!.request.signal?.reason).toBe("paused failure");
    await expect(iterator.next()).rejects.toBe("paused failure");
  });

  it.each([false, true])("caller abort discards buffered completions after all providers settle with returnExceptions=%s", async (returnExceptions) => {
    const { batchGenerateAsCompleted } = await api();
    const fake = controlled();
    const caller = new AbortController();
    const iterator = batchGenerateAsCompleted(fake.provider, requests(3), { concurrency: 3, signal: caller.signal, returnExceptions });
    const first = iterator.next();
    fake.calls[0]!.result.resolve(response(0));
    await expect(first).resolves.toMatchObject({ done: false, value: { index: 0 } });
    fake.calls[1]!.result.resolve(response(1));
    fake.calls[2]!.result.resolve(response(2));
    await flush();
    expect(fake.active).toBe(0);
    const reason = { reason: "cancel buffered results" };
    caller.abort(reason);
    await expect(iterator.next()).rejects.toBe(reason);
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
  });

  it("caller abort wakes a pending next and cancels all in-flight calls", async () => {
    const { batchGenerateAsCompleted } = await api();
    const fake = controlled();
    const controller = new AbortController();
    const iterator = batchGenerateAsCompleted(fake.provider, requests(3), { concurrency: 2, signal: controller.signal, returnExceptions: true });
    const next = iterator.next();
    const rejected = expect(next).rejects.toBe("abort iterator");
    await flush();
    controller.abort("abort iterator");
    await rejected;
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls.every((call) => call.request.signal?.aborted)).toBe(true);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
  });

  it("early return aborts calls, removes listeners, and never launches further items", async () => {
    const { batchGenerateAsCompleted } = await api();
    const fake = controlled();
    const caller = new AbortController();
    const item = new AbortController();
    const iterator = batchGenerateAsCompleted(fake.provider, [request(0), request(1, item.signal), request(2), request(3)], { concurrency: 2, signal: caller.signal });
    const first = iterator.next();
    await flush();
    fake.calls[0]!.result.resolve(response(0));
    await first;
    await iterator.return();
    const callCount = fake.calls.length;
    expect(fake.calls[1]!.request.signal?.aborted).toBe(true);
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
    expect(getEventListeners(item.signal, "abort")).toHaveLength(0);
    fake.calls.slice(1).forEach((call) => call.result.reject("late close rejection"));
    await flush();
    expect(fake.calls).toHaveLength(callCount);
    expect(callCount).toBeLessThan(4);
  });

  it("early return interrupts a pending next even if the provider ignores cancellation", async () => {
    const { batchGenerateAsCompleted } = await api();
    const fake = controlled();
    const iterator = batchGenerateAsCompleted(fake.provider, requests(3), { concurrency: 1 });
    const next = iterator.next();
    await flush();
    const closing = iterator.return();
    await flush();
    expect(fake.calls[0]!.request.signal?.aborted).toBe(true);
    await expect(closing).resolves.toMatchObject({ done: true });
    await expect(next).resolves.toMatchObject({ done: true });
    expect(fake.calls).toHaveLength(1);
  });

  it.each(["return", "throw"] as const)("reentrant %s during initial dispatch cancels before launching more work", async (method) => {
    const { batchGenerateAsCompleted } = await api();
    const caller = new AbortController();
    const item = new AbortController();
    const error = new Error("consumer closed during dispatch");
    let iterator!: AsyncGenerator<IndexedSlot, void, unknown>;
    let closing!: Promise<IteratorResult<IndexedSlot, void>>;
    let closeSettled = false;
    let nextSettled = false;
    const generate = vi.fn<ModelProvider["generate"]>(() => {
      closing = method === "return" ? iterator.return() : iterator.throw(error);
      void closing.then(() => { closeSettled = true; }, () => { closeSettled = true; });
      return new Promise<ModelResponse>(() => {});
    });
    iterator = batchGenerateAsCompleted(immediate(generate), [request(0, item.signal), request(1), request(2)], { concurrency: 2, signal: caller.signal });
    const next = iterator.next();
    void next.then(() => { nextSettled = true; }, () => { nextSettled = true; });
    await flush();
    expect(generate).toHaveBeenCalledTimes(1);
    expect(generate.mock.calls[0]![0].signal?.aborted).toBe(true);
    expect(nextSettled).toBe(true);
    expect(closeSettled).toBe(true);
    await expect(next).resolves.toMatchObject({ done: true });
    if (method === "return") await expect(closing).resolves.toMatchObject({ done: true });
    else await expect(closing).rejects.toBe(error);
    expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
    expect(getEventListeners(item.signal, "abort")).toHaveLength(0);
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
  });

  it("closing before the first next never starts provider work", async () => {
    const { batchGenerateAsCompleted } = await api();
    const generate = vi.fn<ModelProvider["generate"]>();
    const iterator = batchGenerateAsCompleted(immediate(generate), requests(2));
    await iterator.return();
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
    expect(generate).not.toHaveBeenCalled();
  });
});
