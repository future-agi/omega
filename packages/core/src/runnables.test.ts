import { describe, expect, it } from "vitest";
import type * as RunnablesModule from "./runnables.js";
import { chatPromptTemplate, promptTemplate } from "./prompt-templates.js";
import { commaSeparatedListParser } from "./output-parsers.js";
import type { ModelProvider, ModelRequest, ModelResponse, ModelStreamEvent } from "./types.js";

// Keep the tests collectible before the module exists: every case fails an assertion, not an import.
async function api(): Promise<typeof RunnablesModule> {
  const path = "./runnables.js";
  const loaded = await import(path).catch(() => undefined) as typeof RunnablesModule | undefined;
  expect(loaded, "runnables module must exist").toBeDefined();
  return loaded!;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function flush() { for (let i = 0; i < 30; i += 1) await Promise.resolve(); }
const sleepNow = () => Promise.resolve();

function lastText(request: ModelRequest): string {
  const last = request.messages[request.messages.length - 1];
  return typeof last?.content === "string" ? last.content : "";
}

/** Echo provider that records every request. `deltas` makes it stream. */
function fakeProvider(id = "fake", options: { deltas?: string[]; generate?: (request: ModelRequest) => Promise<ModelResponse> } = {}) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id, supports: ["text"],
    async generate(request) {
      requests.push(request);
      return options.generate ? options.generate(request) : { content: `echo:${lastText(request)}` };
    },
    ...(options.deltas === undefined ? {} : {
      async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
        requests.push(request);
        yield { kind: "model.stream.started" };
        for (const delta of options.deltas!) yield { kind: "model.stream.delta", content: delta };
        yield { kind: "model.stream.completed", response: { content: options.deltas!.join("") } };
      }
    })
  };
  return { provider, requests };
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const item of iterable) out.push(item);
  return out;
}

describe("runnableSequence", () => {
  it("runs prompt -> model -> parser and .pipe() builds the same chain", async () => {
    const r = await api();
    const { provider, requests } = fakeProvider();
    const prompt = r.promptRunnable(promptTemplate("Explain {topic}."));
    const model = r.modelRunnable(provider);
    const parser = r.parserRunnable();
    const sequence = r.runnableSequence(prompt, model, parser);
    expect(await sequence.invoke({ topic: "parrots" })).toBe("echo:Explain parrots.");
    const piped = prompt.pipe(model).pipe(parser);
    expect(await piped.invoke({ topic: "kites" })).toBe("echo:Explain kites.");
    expect(requests.map(lastText)).toEqual(["Explain parrots.", "Explain kites."]);
  });

  it("decodes with an OutputParser and rejects an empty sequence", async () => {
    const r = await api();
    const { provider } = fakeProvider("list", { generate: async () => ({ content: "red, green, blue" }) });
    const chain = r.runnableSequence(r.promptRunnable(promptTemplate("Colors of {thing}")), r.modelRunnable(provider), r.parserRunnable(commaSeparatedListParser()));
    expect(await chain.invoke({ thing: "flags" })).toEqual(["red", "green", "blue"]);
    expect(() => (r.runnableSequence as (...steps: unknown[]) => unknown)()).toThrow(TypeError);
  });

  it("feeds a chat prompt step into a ModelProvider as the exact ModelRequest messages", async () => {
    const r = await api();
    const { provider, requests } = fakeProvider();
    const chat = r.chatPromptRunnable(chatPromptTemplate([["system", "Be {style}."], ["user", "Describe {subject}."]]));
    const chain = chat.pipe(r.modelRunnable(provider)).pipe(r.parserRunnable());
    expect(await chain.invoke({ style: "brief", subject: "tides" })).toBe("echo:Describe tides.");
    expect(requests).toHaveLength(1);
    expect(requests[0]!.messages).toEqual([
      { role: "system", content: "Be brief." },
      { role: "user", content: "Describe tides." }
    ]);
    expect(requests[0]!.tools).toEqual([]);
    expect(requests[0]!.modalities).toEqual(["text"]);
  });
});

describe("runnableLambda", () => {
  it("wraps sync and async functions and passes the signal", async () => {
    const r = await api();
    const seen: Array<AbortSignal | undefined> = [];
    const sync = r.runnableLambda((n: number) => n + 1);
    const async_ = r.runnableLambda(async (n: number, options) => { seen.push(options?.signal); return n * 2; });
    expect(await sync.pipe(async_).invoke(2)).toBe(6);
    const controller = new AbortController();
    await async_.invoke(1, { signal: controller.signal });
    expect(seen.at(-1)).toBe(controller.signal);
  });
});

describe("runnableParallel", () => {
  it("runs the steps concurrently and returns an object", async () => {
    const r = await api();
    const gate = deferred();
    const started: string[] = [];
    const slow = (name: string) => r.runnableLambda(async (x: number) => { started.push(name); await gate.promise; return `${name}${x}`; });
    const run = r.runnableParallel({ a: slow("a"), b: slow("b") }).invoke(7);
    await flush();
    expect(started.sort()).toEqual(["a", "b"]); // both started before either finished
    gate.resolve();
    expect(await run).toEqual({ a: "a7", b: "b7" });
  });

  it("aborts sibling steps when one step fails", async () => {
    const r = await api();
    let siblingSignal: AbortSignal | undefined;
    const waiting = r.runnableLambda(async (_x: number, options) => {
      siblingSignal = options?.signal;
      await new Promise<void>((resolve) => options?.signal?.addEventListener("abort", () => resolve(), { once: true }));
      return "late";
    });
    const failing = r.runnableLambda(async (_x: number): Promise<string> => { throw new Error("boom"); });
    await expect(r.runnableParallel({ waiting, failing }).invoke(1)).rejects.toThrow("boom");
    await flush();
    expect(siblingSignal?.aborted).toBe(true);
  });
});

describe("runnablePassthrough", () => {
  it("assign keeps the input keys and adds computed ones", async () => {
    const r = await api();
    const step = r.runnablePassthrough<{ q: string }>().assign({
      extra: (input: { q: string }) => input.q.toUpperCase(),
      length: r.runnableLambda(async (input: { q: string }) => input.q.length)
    });
    expect(await step.invoke({ q: "abc" })).toEqual({ q: "abc", extra: "ABC", length: 3 });
    expect(await r.runnablePassthrough<number>().invoke(5)).toBe(5);
  });
});

describe("runnableBranch", () => {
  it("picks the first matching branch, otherwise the fallback", async () => {
    const r = await api();
    const tag = (name: string) => r.runnableLambda((n: number) => `${name}:${n}`);
    const calls: string[] = [];
    const branch = r.runnableBranch<number, string>(
      [(n) => { calls.push("c1"); return n > 10; }, tag("big")],
      [async (n) => { calls.push("c2"); return n > 5; }, tag("mid")],
      tag("small")
    );
    expect(await branch.invoke(20)).toBe("big:20");
    expect(calls).toEqual(["c1"]);
    expect(await branch.invoke(7)).toBe("mid:7");
    expect(await branch.invoke(1)).toBe("small:1");
  });

  it("requires a fallback runnable", async () => {
    const r = await api();
    expect(() => (r.runnableBranch as (...args: unknown[]) => unknown)()).toThrow(TypeError);
  });
});

describe("batch", () => {
  function gauge() {
    let active = 0;
    let peak = 0;
    const started: number[] = [];
    return {
      started,
      get peak() { return peak; },
      step(r: typeof RunnablesModule, fail: number[] = []) {
        return r.runnableLambda(async (n: number) => {
          started.push(n);
          active += 1; peak = Math.max(peak, active);
          await flush();
          active -= 1;
          if (fail.includes(n)) throw new Error(`fail-${n}`);
          return n * 10;
        });
      }
    };
  }

  it("caps in-flight calls, keeps input order and puts Errors in failed slots", async () => {
    const r = await api();
    const g = gauge();
    const out = await g.step(r, [2]).batch([0, 1, 2, 3, 4, 5], { maxConcurrency: 2, returnExceptions: true });
    expect(g.peak).toBe(2);
    expect(out.map((v) => (v instanceof Error ? v.message : v))).toEqual([0, 10, "fail-2", 30, 40, 50]);
    expect(out[2]).toBeInstanceOf(Error);
  });

  it("rejects on the first error and launches no new items after it", async () => {
    const r = await api();
    const g = gauge();
    await expect(g.step(r, [1]).batch([0, 1, 2, 3, 4, 5], { maxConcurrency: 1 })).rejects.toThrow("fail-1");
    await flush();
    expect(g.started).toEqual([0, 1]);
  });

  it("validates maxConcurrency and stops pending items on abort", async () => {
    const r = await api();
    const step = r.runnableLambda(async (n: number) => n);
    await expect(step.batch([1], { maxConcurrency: 0 })).rejects.toBeInstanceOf(RangeError);
    const controller = new AbortController();
    const started: number[] = [];
    const slow = r.runnableLambda(async (n: number) => { started.push(n); controller.abort(); await flush(); return n; });
    await expect(slow.batch([1, 2, 3], { maxConcurrency: 1, signal: controller.signal })).rejects.toThrow();
    expect(started).toEqual([1]);
  });

  it("batches a whole chain", async () => {
    const r = await api();
    const { provider } = fakeProvider();
    const chain = r.promptRunnable(promptTemplate("Q {n}")).pipe(r.modelRunnable(provider)).pipe(r.parserRunnable());
    expect(await chain.batch([{ n: 1 }, { n: 2 }, { n: 3 }], { maxConcurrency: 2 })).toEqual(["echo:Q 1", "echo:Q 2", "echo:Q 3"]);
  });
});

describe("stream", () => {
  it("yields the model's text deltas through a final string parser step", async () => {
    const r = await api();
    const { provider } = fakeProvider("streaming", { deltas: ["he", "llo", "!"] });
    const chain = r.promptRunnable(promptTemplate("Say {word}")).pipe(r.modelRunnable(provider)).pipe(r.parserRunnable());
    expect(await collect(chain.stream({ word: "hi" }))).toEqual(["he", "llo", "!"]);
  });

  it("yields one final chunk for steps that are not streamable", async () => {
    const r = await api();
    const lambda = r.runnableLambda((n: number) => n + 1);
    expect(await collect(lambda.stream(1))).toEqual([2]);
    const { provider } = fakeProvider("streaming", { deltas: ["a", "b"] });
    const parsed = r.modelRunnable(provider).pipe(r.parserRunnable(commaSeparatedListParser()));
    expect(await collect(parsed.stream("x"))).toEqual([["ab"]]);
    const noStream = fakeProvider("plain");
    const plain = r.modelRunnable(noStream.provider).pipe(r.parserRunnable());
    expect(await collect(plain.stream("go"))).toEqual(["echo:go"]);
  });
});

describe("withRetry and withFallbacks", () => {
  it("retries a flaky lambda up to maxAttempts", async () => {
    const r = await api();
    let calls = 0;
    const flaky = r.runnableLambda(async (n: number) => { calls += 1; if (calls < 3) throw new Error("flaky"); return n; });
    expect(await flaky.withRetry({ maxAttempts: 3 }).invoke(9)).toBe(9);
    expect(calls).toBe(3);
    calls = -10;
    await expect(flaky.withRetry({ maxAttempts: 2 }).invoke(1)).rejects.toThrow("flaky");
    expect(calls).toBe(-8);
  });

  it("does not retry after the signal aborts", async () => {
    const r = await api();
    const controller = new AbortController();
    let calls = 0;
    const step = r.runnableLambda(async () => { calls += 1; controller.abort(); throw new Error("x"); });
    await expect(step.withRetry({ maxAttempts: 5 }).invoke(0, { signal: controller.signal })).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it("falls through to an alternative", async () => {
    const r = await api();
    const bad = r.runnableLambda(async (_n: number): Promise<string> => { throw new Error("primary down"); });
    const alt = r.runnableLambda(async (n: number) => `alt:${n}`);
    expect(await bad.withFallbacks([alt]).invoke(4)).toBe("alt:4");
    const worse = r.runnableLambda(async (_n: number): Promise<string> => { throw new Error("alt down"); });
    await expect(bad.withFallbacks([worse]).invoke(4)).rejects.toBeInstanceOf(AggregateError);
  });

  it("reuses createRetryingModelProvider for a model step", async () => {
    const r = await api();
    let calls = 0;
    const { provider } = fakeProvider("flaky-model", {
      generate: async () => { calls += 1; if (calls < 3) throw Object.assign(new Error("503 service unavailable"), { status: 503, replaySafe: true }); return { content: "ok" }; }
    });
    const step = r.modelRunnable(provider).withRetry({ maxAttempts: 3, sleep: sleepNow });
    expect((await step.invoke("hi")).content).toBe("ok");
    expect(calls).toBe(3);
  });

  it("reuses withModelFallbacks for model steps, keeping its transient-only default", async () => {
    const r = await api();
    const primary = fakeProvider("primary", { generate: async () => { throw Object.assign(new Error("503 service unavailable"), { status: 503 }); } });
    const alt = fakeProvider("alt", { generate: async () => ({ content: "from alt" }) });
    const step = r.modelRunnable(primary.provider).withFallbacks([r.modelRunnable(alt.provider)]);
    expect((await step.invoke("hi")).content).toBe("from alt");
    const client = fakeProvider("client", { generate: async () => { throw Object.assign(new Error("400 bad request"), { status: 400 }); } });
    const guarded = r.modelRunnable(client.provider).withFallbacks([r.modelRunnable(alt.provider)]);
    await expect(guarded.invoke("hi")).rejects.toThrow("400 bad request");
  });
});

describe("AbortSignal", () => {
  it("stops pending sequence steps once the signal aborts", async () => {
    const r = await api();
    const controller = new AbortController();
    const ran: string[] = [];
    const first = r.runnableLambda((n: number) => { ran.push("first"); controller.abort(new Error("stop")); return n; });
    const second = r.runnableLambda((n: number) => { ran.push("second"); return n; });
    await expect(first.pipe(second).invoke(1, { signal: controller.signal })).rejects.toThrow("stop");
    expect(ran).toEqual(["first"]);
  });

  it("passes the signal to the provider request", async () => {
    const r = await api();
    const { provider, requests } = fakeProvider();
    const controller = new AbortController();
    await r.modelRunnable(provider).invoke("hi", { signal: controller.signal });
    expect(requests[0]!.signal?.aborted).toBe(false);
    controller.abort();
    expect(requests[0]!.signal?.aborted).toBe(true);
  });

  it("rejects a pre-aborted invoke without calling a step", async () => {
    const r = await api();
    let calls = 0;
    const step = r.runnableLambda(() => { calls += 1; return 1; });
    await expect(step.invoke(0, { signal: AbortSignal.abort(new Error("pre")) })).rejects.toThrow("pre");
    expect(calls).toBe(0);
  });
});

describe("migration guide chain", () => {
  it("invokes, batches and streams the prompt -> model -> parser chain from the guide", async () => {
    const r = await api();
    const { provider } = fakeProvider("guide", { deltas: ["Wings ", "lift."], generate: async () => ({ content: "Wings lift." }) });
    const chain = r.promptRunnable(promptTemplate("Explain {topic} in one sentence."))
      .pipe(r.modelRunnable(provider))
      .pipe(r.parserRunnable());
    expect(await chain.invoke({ topic: "flight" })).toBe("Wings lift.");
    const batch = await chain.batch([{ topic: "feathers" }, { topic: "airplanes" }], { maxConcurrency: 2 });
    expect(batch).toEqual(["Wings lift.", "Wings lift."]);
    expect((await collect(chain.stream({ topic: "airplanes" }))).join("")).toBe("Wings lift.");
  });
});

describe("review follow-ups", () => {
  it("withRetry on a model step stops on a client error and honors maxAttempts", async () => {
    const r = await api();
    let calls = 0;
    const client = fakeProvider("client", { generate: async () => { calls += 1; throw Object.assign(new Error("400 bad request"), { status: 400, replaySafe: true }); } });
    await expect(r.modelRunnable(client.provider).withRetry({ maxAttempts: 3, sleep: sleepNow }).invoke("x")).rejects.toThrow("400 bad request");
    expect(calls).toBe(1);
    calls = 0;
    const down = fakeProvider("down", { generate: async () => { calls += 1; throw Object.assign(new Error("503 service unavailable"), { status: 503, replaySafe: true }); } });
    await expect(r.modelRunnable(down.provider).withRetry({ maxAttempts: 2, sleep: sleepNow }).invoke("x")).rejects.toThrow("503");
    expect(calls).toBe(2);
  });

  it("withFallbacks keeps the agent of a fallback built with another agent", async () => {
    const r = await api();
    const seen: string[] = [];
    const primary = fakeProvider("primary", { generate: async () => { throw Object.assign(new Error("503 service unavailable"), { status: 503, replaySafe: true }); } });
    const alt = fakeProvider("alt", { generate: async (request) => { seen.push(request.agent.instructions); return { content: "alt" }; } });
    const agent = { id: "alt-agent", name: "Alt", instructions: "alt instructions", model: "alt" };
    const step = r.modelRunnable(primary.provider).withFallbacks([r.modelRunnable(alt.provider, { agent })]);
    expect((await step.invoke("hi")).content).toBe("alt");
    expect(seen).toEqual(["alt instructions"]);
  });

  it("batch keeps input order when items finish in reverse order", async () => {
    const r = await api();
    const gates = [deferred(), deferred(), deferred()];
    const step = r.runnableLambda(async (n: number) => { await gates[n]!.promise; if (n === 1) throw new Error("one"); return n; });
    const run = step.batch([0, 1, 2], { returnExceptions: true });
    await flush();
    gates[2]!.resolve(); await flush(); gates[1]!.resolve(); await flush(); gates[0]!.resolve();
    const out = await run;
    expect(out[0]).toBe(0);
    expect(out[1]).toBeInstanceOf(Error);
    expect(out[2]).toBe(2);
  });

  it("a caller abort rejects batch with returnExceptions, parallel and a running stream", async () => {
    const r = await api();
    const controller = new AbortController();
    const waiting = r.runnableLambda((_n: number, options) => new Promise<number>((_, reject) => options.signal?.addEventListener("abort", () => reject(options.signal!.reason), { once: true })));
    const batch = waiting.batch([1, 2], { returnExceptions: true, signal: controller.signal });
    const parallel = r.runnableParallel({ a: waiting }).invoke(1, { signal: controller.signal });
    const streamed = collect(waiting.pipe(r.runnableLambda((n: number) => n)).stream(1, { signal: controller.signal }));
    await flush();
    controller.abort(new Error("caller stop"));
    await expect(batch).rejects.toThrow("caller stop");
    await expect(parallel).rejects.toThrow("caller stop");
    await expect(streamed).rejects.toThrow("caller stop");
  });

  it("stream yields a chunk before the provider produces the next one", async () => {
    const r = await api();
    const gate = deferred();
    const provider: ModelProvider = {
      id: "gated", supports: ["text"],
      async generate() { return { content: "ab" }; },
      async *stream(): AsyncIterable<ModelStreamEvent> {
        yield { kind: "model.stream.delta", content: "a" };
        await gate.promise;
        yield { kind: "model.stream.delta", content: "b" };
      }
    };
    const iterator = r.modelRunnable(provider).pipe(r.parserRunnable()).stream("x")[Symbol.asyncIterator]();
    expect((await iterator.next()).value).toBe("a"); // arrives while the provider still waits
    gate.resolve();
    expect((await iterator.next()).value).toBe("b");
  });

  it("retry and fallback streams replay before the first chunk but not after it", async () => {
    const r = await api();
    let attempts = 0;
    const flaky = r.runnableLambda(async (n: number) => { attempts += 1; if (attempts < 2) throw new Error("early"); return n; });
    expect(await collect(flaky.withRetry({ maxAttempts: 2 }).stream(5))).toEqual([5]);
    const failsMidStream = Object.assign(Object.create(r.runnableLambda((n: number) => String(n))) as Runnable_, {
      async *stream() { yield "first"; throw new Error("mid"); }
    });
    const alt = r.runnableLambda(async () => "alt");
    const seen: string[] = [];
    await expect((async () => { for await (const chunk of failsMidStream.withFallbacks([alt]).stream(0)) seen.push(chunk); })()).rejects.toThrow("mid");
    expect(seen).toEqual(["first"]);
  });

  it("runnableBranch rejects a [condition, step] pair as the last argument", async () => {
    const r = await api();
    const step = r.runnableLambda((n: number) => n);
    expect(() => (r.runnableBranch as (...args: unknown[]) => unknown)([() => true, step])).toThrow(TypeError);
  });
});

type Runnable_ = RunnablesModule.Runnable<number, string>;
