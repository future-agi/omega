import { describe, expect, it } from "vitest";
import { runBatch as runBatchFromBarrel, agent, createOmega, type ModelProvider, type ModelRequest, type RunBatchTarget, type RunOutput } from "./index.js";

type Slot = { ok: true; output: RunOutput } | { ok: false; error: unknown };
type IndexedSlot = Slot & { index: number };
interface Options { agentId?: string; concurrency?: number; signal?: AbortSignal; returnExceptions?: boolean; run?: Record<string, unknown> }
type App = ReturnType<typeof createOmega>;
interface BatchModule {
  runBatch(app: App, inputs: readonly string[], options?: Options): Promise<Array<RunOutput | Slot>>;
  runBatchAsCompleted(app: App, inputs: readonly string[], options?: Options): AsyncGenerator<IndexedSlot, void, unknown>;
}

// Keep the tests collectible before the new module exists: every case fails an assertion, not an import.
async function api(): Promise<BatchModule> {
  const path = "./agent-run-batch.js";
  const loaded = await import(path).catch(() => undefined) as BatchModule | undefined;
  expect(loaded, "agent-run-batch module must exist").toBeDefined();
  expect(loaded?.runBatch).toBeTypeOf("function");
  expect(loaded?.runBatchAsCompleted).toBeTypeOf("function");
  return loaded!;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function flush() { for (let i = 0; i < 50; i += 1) await new Promise<void>((done) => setImmediate(done)); }
const lastUser = (request: ModelRequest): string => String(request.messages.filter((message) => message.role === "user").at(-1)?.content ?? "");

// A provider whose calls stay pending until the test settles them, keyed by the user text.
function controlled(id = "batch-fixture") {
  const calls: Array<{ text: string; agent: string; signal: AbortSignal | undefined; result: ReturnType<typeof deferred<{ content: string }>> }> = [];
  let active = 0;
  let peak = 0;
  const provider: ModelProvider = {
    id, supports: ["text"],
    generate(request) {
      const result = deferred<{ content: string }>();
      calls.push({ text: lastUser(request), agent: request.agent.name, signal: request.signal, result });
      active += 1;
      peak = Math.max(peak, active);
      return result.promise.finally(() => { active -= 1; });
    }
  };
  return { provider, calls, get active() { return active; }, get peak() { return peak; } };
}
function appFor(provider: ModelProvider) {
  return createOmega({
    providers: [provider],
    agents: [
      agent({ id: "first", name: "First", instructions: "x", model: provider.id }),
      agent({ id: "second", name: "Second", instructions: "y", model: provider.id })
    ]
  });
}
const echo = (id = "echo-fixture"): ModelProvider => ({ id, supports: ["text"], generate: async (request) => ({ content: `echo:${lastUser(request)}` }) });

describe("runBatch (LangChain .batch parity)", () => {
  it("returns outputs in input order, whatever order the runs finish in", async () => {
    const { runBatch } = await api();
    const fixture = controlled();
    const pending = runBatch(appFor(fixture.provider), ["a", "b", "c"], { concurrency: 3 });
    await flush();
    expect(fixture.calls.map((call) => call.text)).toEqual(["a", "b", "c"]);
    for (const text of ["c", "a", "b"]) fixture.calls.find((call) => call.text === text)!.result.resolve({ content: `done:${text}` });
    const outputs = await pending as RunOutput[];
    expect(outputs.map((output) => output.content)).toEqual(["done:a", "done:b", "done:c"]);
  });

  it("caps how many runs are in flight at once at the concurrency option", async () => {
    const { runBatch } = await api();
    const fixture = controlled();
    const pending = runBatch(appFor(fixture.provider), ["1", "2", "3", "4", "5"], { concurrency: 2 });
    await flush();
    expect(fixture.calls).toHaveLength(2);
    fixture.calls[0]!.result.resolve({ content: "r1" });
    await flush();
    expect(fixture.calls).toHaveLength(3);
    for (let next = 1; next < 5; next += 1) { await flush(); fixture.calls[next]!.result.resolve({ content: `r${next + 1}` }); }
    await flush();
    fixture.calls[4]?.result.resolve({ content: "r5" });
    const outputs = await pending as RunOutput[];
    expect(outputs).toHaveLength(5);
    expect(fixture.peak).toBe(2);
  });

  it("defaults to four runs at once", async () => {
    const { runBatch } = await api();
    const fixture = controlled();
    const pending = runBatch(appFor(fixture.provider), Array.from({ length: 6 }, (_, n) => String(n)));
    await flush();
    expect(fixture.calls).toHaveLength(4);
    for (const call of fixture.calls) call.result.resolve({ content: "ok" });
    await flush();
    for (const call of fixture.calls.slice(4)) call.result.resolve({ content: "ok" });
    expect(await pending).toHaveLength(6);
    expect(fixture.peak).toBe(4);
  });

  it("rejects an invalid concurrency before running anything", async () => {
    const { runBatch } = await api();
    const fixture = controlled();
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      await expect(runBatch(appFor(fixture.provider), ["a"], { concurrency: bad })).rejects.toThrow(/concurrency/);
    }
    expect(fixture.calls).toHaveLength(0);
  });

  it("fails fast by default: the first failure rejects and aborts the runs still in flight", async () => {
    const { runBatch } = await api();
    const fixture = controlled();
    const pending = runBatch(appFor(fixture.provider), ["a", "b", "c", "d"], { concurrency: 2 });
    const caught = pending.then(() => undefined, (error: unknown) => error);
    await flush();
    fixture.calls[0]!.result.reject(new Error("item a failed"));
    const error = await caught;
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("item a failed");
    await flush();
    expect(fixture.calls).toHaveLength(2); // no run starts after the failure
    expect(fixture.calls[1]!.signal?.aborted).toBe(true);
  });

  it("with returnExceptions, reports each item's failure in its own slot and keeps going", async () => {
    const { runBatch } = await api();
    const provider: ModelProvider = {
      id: "flaky", supports: ["text"],
      generate: async (request) => {
        if (lastUser(request) === "bad") throw new Error("boom");
        return { content: `ok:${lastUser(request)}` };
      }
    };
    const slots = await runBatch(appFor(provider), ["a", "bad", "c"], { returnExceptions: true, concurrency: 2 }) as Slot[];
    expect(slots.map((slot) => slot.ok)).toEqual([true, false, true]);
    expect((slots[0] as { output: RunOutput }).output.content).toBe("ok:a");
    expect((slots[1] as { error: Error }).error).toBeInstanceOf(Error);
    expect((slots[2] as { output: RunOutput }).output.content).toBe("ok:c");
  });

  it("runs the named agent when agentId is given, else the default agent", async () => {
    const { runBatch } = await api();
    const fixture = controlled();
    const app = appFor(fixture.provider);
    const named = runBatch(app, ["a"], { agentId: "second" });
    await flush();
    expect(fixture.calls[0]!.agent).toBe("Second");
    fixture.calls[0]!.result.resolve({ content: "ok" });
    await named;
    const fallback = runBatch(app, ["b"]);
    await flush();
    expect(fixture.calls[1]!.agent).toBe("First");
    fixture.calls[1]!.result.resolve({ content: "ok" });
    await fallback;
  });

  it("shares one AbortSignal: aborting it rejects the batch with the reason, even with returnExceptions", async () => {
    const { runBatch } = await api();
    for (const returnExceptions of [false, true]) {
      const fixture = controlled();
      const controller = new AbortController();
      const pending = runBatch(appFor(fixture.provider), ["a", "b", "c"], { concurrency: 2, signal: controller.signal, returnExceptions });
      const caught = pending.then(() => undefined, (error: unknown) => error);
      await flush();
      const reason = new Error("stop the batch");
      controller.abort(reason);
      expect(await caught).toBe(reason);
      expect(fixture.calls.every((call) => call.signal?.aborted === true)).toBe(true);
      expect(fixture.calls).toHaveLength(2);
    }
  });

  it("starts nothing when the signal is already aborted", async () => {
    const { runBatch } = await api();
    const fixture = controlled();
    const controller = new AbortController();
    controller.abort(new Error("already"));
    await expect(runBatch(appFor(fixture.provider), ["a"], { signal: controller.signal })).rejects.toThrow("already");
    expect(fixture.calls).toHaveLength(0);
  });

  it("takes any object with a run method as the target, and forwards the shared run options and agentId to every run", async () => {
    const { runBatch } = await api();
    const seen: Array<{ args: unknown[]; signal: AbortSignal | undefined }> = [];
    const target = { async run(...args: unknown[]) { const options = args.at(-1) as { signal?: AbortSignal }; seen.push({ args, signal: options.signal }); return { content: String(args[args.length - 2]) } as unknown as RunOutput; } };
    const own = await runBatch(target as unknown as App, ["a", "b"], { run: { sessionId: "S1", maxHandoffs: 3 } });
    expect(own.map((output) => (output as RunOutput).content)).toEqual(["a", "b"]);
    for (const call of seen) expect(call.args.at(-1)).toMatchObject({ sessionId: "S1", maxHandoffs: 3 });
    expect(seen).toHaveLength(2);
    seen.length = 0;
    await runBatch(target as unknown as App, ["c"], { agentId: "second", run: { sessionId: "S2" } });
    expect(seen[0]!.args.slice(0, 2)).toEqual(["second", "c"]);
    expect(seen[0]!.args.at(-1)).toMatchObject({ sessionId: "S2" });
  });

  it.each(["journal", "pendingToolTurn", "receiptCarry", "handoffResume"])("refuses a caller-supplied %s run option before any run", async (key) => {
    const { runBatch, runBatchAsCompleted } = await api();
    let runs = 0;
    const target = { async run() { runs += 1; return { content: "x" } as unknown as RunOutput; } };
    const options = { run: { [key]: {} } };
    await expect(runBatch(target as unknown as App, ["a", "b"], options)).rejects.toThrow(new TypeError(`Batch run options do not support ${key}.`));
    await expect(runBatch(target as unknown as App, ["a"], { ...options, returnExceptions: true })).rejects.toThrow(TypeError);
    expect(() => runBatchAsCompleted(target as unknown as App, ["a"], options)).toThrow(TypeError);
    expect(runs).toBe(0);
  });

  it.each(["journal", "pendingToolTurn", "receiptCarry", "handoffResume"])("does not apply a %s run option that a getter supplies only after the first read", async (key) => {
    const { runBatch, runBatchAsCompleted } = await api();
    const seen: Array<Record<string, unknown>> = [];
    const target = { async run(_input: unknown, options: Record<string, unknown>) { seen.push(options); return { content: "x" } as unknown as RunOutput; } };
    const shifting = () => {
      let reads = 0;
      return { run: Object.defineProperty({ sessionId: "S" }, key, { enumerable: true, get: () => (reads++ === 0 ? undefined : {}) }) };
    };
    // Either the batch refuses the option before any run, or no run ever receives it.
    const outcome = await runBatch(target as unknown as App, ["a", "b"], shifting()).then(() => "ran", (error: unknown) => error);
    if (outcome !== "ran") { expect(outcome).toBeInstanceOf(TypeError); expect(seen).toHaveLength(0); }
    const iterated: unknown[] = [];
    try { for await (const slot of runBatchAsCompleted(target as unknown as App, ["c", "d"], shifting())) iterated.push(slot); }
    catch (error) { expect(error).toBeInstanceOf(TypeError); }
    for (const options of seen) expect(options[key]).toBeUndefined();
  });

  it("does not apply a refused run option that a Proxy's get trap answers but its property does not hold", async () => {
    const { runBatch } = await api();
    const seen: Array<Record<string, unknown>> = [];
    const target = { async run(_input: unknown, options: Record<string, unknown>) { seen.push(options); return { content: "x" } as unknown as RunOutput; } };
    const run = new Proxy({ sessionId: "S", journal: undefined } as Record<string, unknown>, { get: (held, key, receiver) => (key === "journal" ? {} : Reflect.get(held, key, receiver)) });
    const outcome = await runBatch(target as unknown as App, ["a", "b"], { run }).then(() => "ran", (error: unknown) => error);
    if (outcome !== "ran") { expect(outcome).toBeInstanceOf(TypeError); expect(seen).toHaveLength(0); }
    for (const options of seen) expect(options.journal).toBeUndefined();
  });

  it("does not apply a refused run option that a Proxy reports as absent on the first look and present after it", async () => {
    const { runBatch } = await api();
    const seen: Array<Record<string, unknown>> = [];
    const target = { async run(_input: unknown, options: Record<string, unknown>) { seen.push(options); return { content: "x" } as unknown as RunOutput; } };
    let looks = 0;
    const run = new Proxy({ sessionId: "S" } as Record<string, unknown>, {
      ownKeys: () => ["sessionId", "journal"],
      getOwnPropertyDescriptor: (held, key) => key !== "journal" ? Reflect.getOwnPropertyDescriptor(held, key) : looks++ === 0 ? undefined : { value: {}, enumerable: true, configurable: true, writable: true },
      get: (held, key, receiver) => (key === "journal" ? {} : Reflect.get(held, key, receiver))
    });
    const outcome = await runBatch(target as unknown as App, ["a", "b"], { run }).then(() => "ran", (error: unknown) => error);
    if (outcome !== "ran") { expect(outcome).toBeInstanceOf(TypeError); expect(seen).toHaveLength(0); }
    for (const options of seen) expect(options.journal).toBeUndefined();
  });

  it("reads the shared run options once, so every run gets the same values however many inputs run", async () => {
    const { runBatch } = await api();
    const seen: Array<Record<string, unknown>> = [];
    const target = { async run(_input: unknown, options: Record<string, unknown>) { seen.push(options); return { content: "x" } as unknown as RunOutput; } };
    let reads = 0;
    const run = { get sessionId() { reads += 1; return `S${reads}`; } };
    await runBatch(target as unknown as App, ["a", "b", "c"], { run });
    expect(seen.map((options) => options.sessionId)).toEqual(["S1", "S1", "S1"]);
    expect(reads).toBe(1);
  });

  it("does not let a signal inside the run options replace the batch's own signal", async () => {
    const { runBatch } = await api();
    const own = new AbortController();
    const seen: Array<AbortSignal | undefined> = [];
    const target = { async run(_input: unknown, options: { signal?: AbortSignal }) { seen.push(options.signal); return { content: "ok" } as unknown as RunOutput; } };
    await runBatch(target as unknown as App, ["a"], { run: { signal: own.signal } as never });
    expect(seen[0]).toBeDefined();
    expect(seen[0]).not.toBe(own.signal);
  });

  it("keeps an input's own RunInput signal: it cancels that run only, and the batch signal still reaches every run", async () => {
    const { runBatch } = await api();
    const own = new AbortController();
    const seen: Array<AbortSignal | undefined> = [];
    const hold = { run(_input: unknown, options: { signal?: AbortSignal }) { seen.push(options.signal); return new Promise<RunOutput>(() => undefined); } };
    const batch = new AbortController();
    const running = runBatch(hold as unknown as App, [{ input: "a", signal: own.signal }, "b"] as unknown as string[], { signal: batch.signal }).catch((error: unknown) => error);
    await flush();
    expect(seen).toHaveLength(2);
    expect(seen[0]!.aborted).toBe(false);
    own.abort(new Error("own timeout"));
    expect(seen[0]!.aborted).toBe(true);
    expect(seen[1]!.aborted).toBe(false);
    const stop = new Error("batch stop");
    batch.abort(stop);
    expect(await running).toBe(stop);
    expect(seen[1]!.aborted).toBe(true);
    // The batch signal also reaches a run whose input carries a signal that stays live.
    const live = new AbortController();
    const seenLive: Array<AbortSignal | undefined> = [];
    const hanging = { run(_input: unknown, options: { signal?: AbortSignal }) { seenLive.push(options.signal); return new Promise<RunOutput>(() => undefined); } };
    const second = new AbortController();
    const pending = runBatch(hanging as unknown as App, [{ input: "a", signal: live.signal }] as unknown as string[], { signal: second.signal }).catch(() => undefined);
    await flush();
    second.abort(new Error("second stop"));
    await pending;
    expect(seenLive[0]!.aborted).toBe(true);
    expect(live.signal.aborted).toBe(false);
  });

  it("gives every run the one batch signal, which the batch aborts when it fails fast or closes", async () => {
    const { runBatch } = await api();
    const seen: Array<AbortSignal | undefined> = [];
    const target = { async run(input: string, options: { signal?: AbortSignal }) { seen.push(options.signal); if (input === "b") throw new Error("b failed"); return { content: input } as unknown as RunOutput; } };
    await runBatch(target as unknown as App, ["a", "b"], { returnExceptions: true, concurrency: 2 });
    expect(seen[0]).toBe(seen[1]);
    expect(seen[0]!.aborted).toBe(true);
  });

  it("surfaces the first failure itself, even when the rejection reason is undefined", async () => {
    const { runBatch } = await api();
    const boom = new Error("item b failed");
    const target = { run: async (input: string) => { if (input === "b") throw boom; return { content: input } as unknown as RunOutput; } };
    await expect(runBatch(target as unknown as App, ["a", "b", "c"], { concurrency: 1 })).rejects.toBe(boom);
    const rejectsUndefined = { run: () => Promise.reject(undefined) };
    let thrown: unknown = "not thrown";
    await runBatch(rejectsUndefined as unknown as App, ["a"]).then(() => { thrown = "resolved"; }, (error: unknown) => { thrown = error; });
    expect(thrown).toBeUndefined();
  });

  it("treats a synchronous throw from run as that input's failure", async () => {
    const { runBatch } = await api();
    const target = { run: (input: string) => { if (input === "b") throw new Error("sync"); return Promise.resolve({ content: input } as unknown as RunOutput); } };
    const slots = await runBatch(target as unknown as App, ["a", "b"], { returnExceptions: true }) as Slot[];
    expect(slots.map((slot) => slot.ok)).toEqual([true, false]);
    expect(((slots[1] as { error: Error }).error).message).toBe("sync");
  });

  it("resolves an empty input list to an empty list", async () => {
    const { runBatch } = await api();
    expect(await runBatch(appFor(echo()), [])).toEqual([]);
  });
});

describe("the migration page's example", () => {
  // The same call as docs/public-docs/get-started/migrate/from-langchain.md ("Cap a batch of runs"), against an echo provider.
  it("runs three topics with concurrency 2 and returnExceptions, one ok slot each", async () => {
    const app: RunBatchTarget = appFor(echo()); // an OmegaApp is a target
    const topics = ["why parrots talk", "how airplanes fly", "why the sky is blue"];
    const slots = await runBatchFromBarrel(app, topics.map((topic) => `Explain ${topic} in one sentence.`), { concurrency: 2, returnExceptions: true });
    expect(slots.map((slot) => (slot.ok ? slot.output.content : "failed"))).toEqual(topics.map((topic) => `echo:Explain ${topic} in one sentence.`));
  });
});

describe("runBatchAsCompleted (batch_as_completed parity)", () => {
  it("yields indexed slots in completion order", async () => {
    const { runBatchAsCompleted } = await api();
    const fixture = controlled();
    const seen: IndexedSlot[] = [];
    const consumer = (async () => { for await (const slot of runBatchAsCompleted(appFor(fixture.provider), ["a", "b", "c"], { concurrency: 3, returnExceptions: true })) seen.push(slot); })();
    await flush();
    fixture.calls[2]!.result.resolve({ content: "c-done" });
    await flush();
    fixture.calls[0]!.result.reject(new Error("a failed"));
    await flush();
    fixture.calls[1]!.result.resolve({ content: "b-done" });
    await consumer;
    expect(seen.map((slot) => slot.index)).toEqual([2, 0, 1]);
    expect(seen.map((slot) => slot.ok)).toEqual([true, false, true]);
    expect((seen[0] as { output: RunOutput }).output.content).toBe("c-done");
  });

  it("stops launching and aborts what is in flight when the consumer stops early", async () => {
    const { runBatchAsCompleted } = await api();
    const fixture = controlled();
    const stream = runBatchAsCompleted(appFor(fixture.provider), ["a", "b", "c", "d"], { concurrency: 2 });
    const first = stream.next();
    await flush();
    fixture.calls[0]!.result.resolve({ content: "a-done" });
    expect(((await first).value as IndexedSlot).index).toBe(0);
    await stream.return(undefined);
    await flush();
    expect(fixture.calls.length).toBeLessThanOrEqual(3);
    expect(fixture.calls.slice(1).every((call) => call.signal?.aborted === true)).toBe(true);
  });

  it("holds a slot for each finished result the consumer has not taken, so a paused consumer stops new runs", async () => {
    const { runBatchAsCompleted } = await api();
    const fixture = controlled();
    const stream = runBatchAsCompleted(appFor(fixture.provider), ["a", "b", "c", "d"], { concurrency: 2 });
    const first = stream.next();
    await flush();
    expect(fixture.calls).toHaveLength(2);
    fixture.calls[0]!.result.resolve({ content: "a-done" });
    fixture.calls[1]!.result.resolve({ content: "b-done" });
    expect(((await first).value as IndexedSlot).index).toBe(0);
    await flush();
    expect(fixture.calls).toHaveLength(3); // one unread result still holds a slot of 2
    expect(((await stream.next()).value as IndexedSlot).index).toBe(1);
    await flush();
    expect(fixture.calls).toHaveLength(4);
    fixture.calls[2]!.result.resolve({ content: "c-done" });
    fixture.calls[3]!.result.resolve({ content: "d-done" });
    const rest: number[] = [];
    for await (const slot of stream) rest.push(slot.index);
    expect(rest.sort()).toEqual([2, 3]);
  });

  it("return() while a next() is pending resolves and aborts every run in flight", async () => {
    const { runBatchAsCompleted } = await api();
    const fixture = controlled();
    const stream = runBatchAsCompleted(appFor(fixture.provider), ["a", "b"], { concurrency: 2 });
    const pending = stream.next();
    await flush();
    const outcome = await Promise.race([stream.return(undefined).then(() => "returned"), new Promise<string>((done) => setTimeout(() => done("hang"), 1000))]);
    expect(outcome).toBe("returned");
    expect((await pending).done).toBe(true);
    expect(fixture.calls.every((call) => call.signal?.aborted === true)).toBe(true);
  });

  it("throw() while a next() is pending rejects with the error and aborts every run in flight", async () => {
    const { runBatchAsCompleted } = await api();
    const fixture = controlled();
    const stream = runBatchAsCompleted(appFor(fixture.provider), ["a", "b"], { concurrency: 2 });
    const pending = stream.next().then(() => undefined, () => undefined);
    await flush();
    const reason = new Error("consumer gave up");
    const outcome = await Promise.race([stream.throw(reason).then(() => "resolved", (error: unknown) => error), new Promise<string>((done) => setTimeout(() => done("hang"), 1000))]);
    expect(outcome).toBe(reason);
    await pending;
    expect(fixture.calls.every((call) => call.signal?.aborted === true)).toBe(true);
  });

  it("throws on an item failure unless returnExceptions is set", async () => {
    const { runBatchAsCompleted } = await api();
    const provider: ModelProvider = { id: "always-fails", supports: ["text"], generate: async () => { throw new Error("nope"); } };
    const stream = runBatchAsCompleted(appFor(provider), ["a", "b"]);
    await expect(stream.next()).rejects.toThrow();
  });
});
