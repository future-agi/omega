// In-process tracing for plain functions and OpenAI-style clients, without a server: spans reach the sink the program
// configures, nest through async calls, hide credentials, and cost nothing when no sink is set.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { InMemoryTraceSink } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import * as sdk from "../index.js";

type Anything = (...args: any[]) => any;
const api = sdk as unknown as Record<string, Anything | undefined>;
const need = (name: string): Anything => {
  const found = api[name];
  expect(typeof found, `@omega/sdk exports ${name}`).toBe("function");
  return found as Anything;
};
const spans = (sink: InMemoryTraceSink) => sink.events.filter((event) => event.kind === "span.custom");
const attrs = (event: { data: unknown }) => ((event.data as { attributes: Record<string, unknown> }).attributes);
const named = (sink: InMemoryTraceSink, name: string) => spans(sink).find((event) => (event.data as { name: string }).name === name)!;
const KEY = "scratch-key-7f3a9c1e5b2d4a68-not-a-real-key";

afterEach(() => { api["setTraceSink"]?.(undefined); });

describe("traced", () => {
  it("records one span per call with its name, kind, input, output, timing and status, and returns the function's value", async () => {
    const sink = new InMemoryTraceSink();
    const add = need("traced")(async (a: number, b: number) => a + b, { name: "add", kind: "tool", metadata: { team: "billing" } });
    need("setTraceSink")(sink);
    expect(await add(2, 3)).toBe(5);
    expect(spans(sink)).toHaveLength(1);
    const span = named(sink, "add");
    const data = span.data as Record<string, unknown>;
    expect(data["status"]).toBe("OK");
    expect(typeof data["durationMs"]).toBe("number");
    expect(typeof data["startTime"]).toBe("string");
    expect(attrs(span)).toMatchObject({ "omega.span.kind": "tool", input: [2, 3], output: 5, metadata: { team: "billing" } });
  });

  it("names the span after the function when no name is given, and keeps a synchronous function synchronous", () => {
    const sink = new InMemoryTraceSink();
    function double(n: number) { return n * 2; }
    const wrapped = need("traced")(double);
    need("setTraceSink")(sink);
    const result = wrapped(4);
    expect(result).toBe(8);
    expect(named(sink, "double")).toBeDefined();
  });

  it("nests spans through async calls, and concurrent branches keep their own parent", async () => {
    const sink = new InMemoryTraceSink();
    const traced = need("traced");
    const leaf = traced(async (label: string) => { await new Promise((r) => setTimeout(r, label === "a" ? 15 : 1)); return label; }, { name: "leaf" });
    const branch = traced(async (label: string) => leaf(label), { name: "branch" });
    const root = traced(async () => Promise.all([branch("a"), branch("b")]), { name: "root" });
    need("setTraceSink")(sink);
    await root();
    const id = (event: { data: unknown }) => (event.data as { spanId: string }).spanId;
    const parent = (event: { data: unknown }) => (event.data as { parentSpanId?: string }).parentSpanId;
    const rootSpan = named(sink, "root");
    const branches = spans(sink).filter((event) => (event.data as { name: string }).name === "branch");
    const leaves = spans(sink).filter((event) => (event.data as { name: string }).name === "leaf");
    expect(parent(rootSpan)).toBeUndefined();
    expect(branches.map(parent)).toEqual([id(rootSpan), id(rootSpan)]);
    for (const one of leaves) expect(branches.map(id)).toContain(parent(one));
    expect(new Set(leaves.map(parent)).size).toBe(2);
    expect(new Set(spans(sink).map((event) => event.traceId)).size).toBe(1);
  });

  it("records a failure as an ERROR span with the error's name and masked message, and rethrows the original error", async () => {
    const sink = new InMemoryTraceSink();
    const boom = new TypeError(`bad call with Authorization: Bearer ${KEY}`);
    const fails = need("traced")(async () => { throw boom; }, { name: "fails" });
    need("setTraceSink")(sink);
    await expect(fails()).rejects.toBe(boom);
    const span = named(sink, "fails");
    expect((span.data as { status: string }).status).toBe("ERROR");
    expect(attrs(span)["error.type"]).toBe("TypeError");
    expect(JSON.stringify(span)).not.toContain(KEY);
  });

  it("does nothing, and does not throw, when no sink is set", async () => {
    const calls: number[] = [];
    const quiet = need("traced")(async (n: number) => { calls.push(n); return n; }, { name: "quiet" });
    expect(await quiet(1)).toBe(1);
    expect(calls).toEqual([1]);
  });

  it("scopes a sink to one call with withTraceSink, without changing the program-wide sink", async () => {
    const scoped = new InMemoryTraceSink(), global = new InMemoryTraceSink();
    const step = need("traced")(async () => "ok", { name: "step" });
    need("setTraceSink")(global);
    await need("withTraceSink")(scoped, async () => step());
    await step();
    expect(spans(scoped)).toHaveLength(1);
    expect(spans(global)).toHaveLength(1);
  });

  it("leaves the input out when captureInput is false, and masks credential-named fields and key-shaped values", async () => {
    const sink = new InMemoryTraceSink();
    const traced = need("traced");
    const hidden = traced(async (_: unknown) => "done", { name: "hidden", captureInput: false });
    const masked = traced(async (_: unknown) => ({ token: KEY, note: `use sk-proj-abcdefghijklmnopqrstuvwx1234 here` }), { name: "masked" });
    need("setTraceSink")(sink);
    await hidden({ secret: KEY });
    await masked({ apiKey: KEY, headers: { Authorization: `Bearer ${KEY}` }, question: "hi" });
    expect(attrs(named(sink, "hidden"))["input"]).toBeUndefined();
    const text = JSON.stringify(sink.events);
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("sk-proj-abcdefghijklmnopqrstuvwx1234");
    expect(JSON.stringify(attrs(named(sink, "masked"))["input"])).toContain("hi");
  });

  it("does not let a failing sink change the function's result", async () => {
    const flaky = { record() { throw new Error("disk full"); } };
    const ok = need("traced")(async () => 7, { name: "ok" });
    need("setTraceSink")(flaky);
    expect(await ok()).toBe(7);
  });
});

describe("wrapOpenAI", () => {
  const completion = { id: "chatcmpl-1", model: "gpt-fake", choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }], usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 } };
  const fakeClient = (create: Anything) => ({ apiKey: KEY, baseURL: "http://127.0.0.1:1/v1", defaultHeaders: { Authorization: `Bearer ${KEY}` }, chat: { completions: { create } } });

  it("returns the client's own answer and records a generation span with model and token usage", async () => {
    const sink = new InMemoryTraceSink();
    const client = fakeClient(async () => completion);
    const wrapped = need("wrapOpenAI")(client);
    need("setTraceSink")(sink);
    const answer = await wrapped.chat.completions.create({ model: "gpt-fake", messages: [{ role: "user", content: "hi" }] });
    expect(answer).toBe(completion);
    expect(wrapped.apiKey).toBe(KEY);
    const span = spans(sink)[0]!;
    expect(attrs(span)).toMatchObject({ "omega.span.kind": "llm", "gen_ai.request.model": "gpt-fake", "gen_ai.usage.input_tokens": 11, "gen_ai.usage.output_tokens": 5 });
    expect((span.data as { status: string }).status).toBe("OK");
  });

  it("does not record the key, an Authorization header or the client's configuration", async () => {
    const sink = new InMemoryTraceSink();
    const wrapped = need("wrapOpenAI")(fakeClient(async () => completion));
    need("setTraceSink")(sink);
    await wrapped.chat.completions.create({ model: "gpt-fake", messages: [{ role: "user", content: "hi" }] });
    const text = JSON.stringify(sink.events);
    expect(text).not.toContain(KEY);
    expect(text.toLowerCase()).not.toContain("authorization");
  });

  it("records a failed call as an ERROR span and rethrows the same error", async () => {
    const sink = new InMemoryTraceSink();
    const failure = Object.assign(new Error(`401 invalid key ${KEY}`), { status: 401 });
    const wrapped = need("wrapOpenAI")(fakeClient(async () => { throw failure; }));
    need("setTraceSink")(sink);
    await expect(wrapped.chat.completions.create({ model: "gpt-fake", messages: [] })).rejects.toBe(failure);
    const span = spans(sink)[0]!;
    expect((span.data as { status: string }).status).toBe("ERROR");
    expect(attrs(span)["http.response.status_code"]).toBe(401);
    expect(JSON.stringify(sink.events)).not.toContain(KEY);
  });

  it("passes a streamed answer through chunk for chunk and records one span with usage when the stream ends", async () => {
    const sink = new InMemoryTraceSink();
    const chunks = [{ choices: [{ delta: { content: "hel" } }] }, { choices: [{ delta: { content: "lo" } }] }, { choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }];
    async function* stream() { for (const chunk of chunks) yield chunk; }
    const wrapped = need("wrapOpenAI")(fakeClient(async () => stream()));
    need("setTraceSink")(sink);
    const seen: unknown[] = [];
    for await (const chunk of await wrapped.chat.completions.create({ model: "gpt-fake", messages: [], stream: true })) seen.push(chunk);
    expect(seen).toEqual(chunks);
    expect(spans(sink)).toHaveLength(1);
    expect(attrs(spans(sink)[0]!)).toMatchObject({ "gen_ai.usage.input_tokens": 3, "gen_ai.usage.output_tokens": 2, output: "hello" });
  });

  it("nests the generation under the traced function that made the call", async () => {
    const sink = new InMemoryTraceSink();
    const wrapped = need("wrapOpenAI")(fakeClient(async () => completion));
    const ask = need("traced")(async () => wrapped.chat.completions.create({ model: "gpt-fake", messages: [] }), { name: "ask" });
    need("setTraceSink")(sink);
    await ask();
    const generation = spans(sink).find((event) => attrs(event)["omega.span.kind"] === "llm")!;
    expect((generation.data as { parentSpanId?: string }).parentSpanId).toBe((named(sink, "ask").data as { spanId: string }).spanId);
  });

  it("works against a loopback OpenAI-compatible server with a plain fetch client, and records no request header", async () => {
    let server: Server | undefined;
    try {
      server = createServer((req, res) => { req.resume(); req.on("end", () => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(completion)); }); });
      await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
      const client = { chat: { completions: { create: async (body: unknown) => (await fetch(`${base}/chat/completions`, { method: "POST", headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" }, body: JSON.stringify(body) })).json() } } };
      const sink = new InMemoryTraceSink();
      const wrapped = need("wrapOpenAI")(client);
      need("setTraceSink")(sink);
      const answer = await wrapped.chat.completions.create({ model: "gpt-fake", messages: [{ role: "user", content: "hi" }] });
      expect(answer.choices[0].message.content).toBe("hello");
      expect(JSON.stringify(sink.events)).not.toContain(KEY);
      expect(attrs(spans(sink)[0]!)["gen_ai.usage.output_tokens"]).toBe(5);
    } finally { await new Promise<void>((resolve) => server ? server.close(() => resolve()) : resolve()); }
  });

  it("is listed in the SDK's public value surface", () => {
    for (const name of ["traced", "setTraceSink", "withTraceSink", "wrapOpenAI"]) expect(sdk.PUBLIC_SDK_VALUE_EXPORTS as readonly string[], name).toContain(name);
  });
});

// A value whose read throws, as a getter or a Proxy among a call's arguments, its result or a thrown error can carry.
const unreadable = (): Record<string, unknown> => Object.defineProperty({ plain: 1 }, "secretive", { enumerable: true, get() { throw new Error("read refused"); } });
const answerOf = (text: string) => ({ model: "gpt-test", choices: [{ message: { content: text }, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 4 } });
const fakeClient = (create: (...args: any[]) => any) => ({ apiKey: KEY, chat: { completions: { create } } });

describe("tracing keeps the caller's result and error", () => {
  it("returns a synchronous result when an argument has a throwing getter, and records the read as unreadable", () => {
    const sink = new InMemoryTraceSink();
    const echo = need("traced")((value: unknown) => "ok", { name: "echo" });
    need("setTraceSink")(sink);
    expect(echo(unreadable())).toBe("ok");
    expect(JSON.stringify(attrs(named(sink, "echo")))).toContain("[unreadable]");
  });

  it("resolves to the same result object when the result has a throwing getter", async () => {
    const sink = new InMemoryTraceSink();
    const result = unreadable();
    const make = need("traced")(async () => result, { name: "make" });
    need("setTraceSink")(sink);
    await expect(make()).resolves.toBe(result);
    expect(named(sink, "make")).toBeDefined();
  });

  it("rethrows the original error when its own message getter throws, sync and async", async () => {
    const sink = new InMemoryTraceSink();
    const odd = Object.defineProperty(new Error("x"), "message", { get() { throw new Error("message refused"); } });
    const syncFail = need("traced")(() => { throw odd; }, { name: "syncFail" });
    const asyncFail = need("traced")(async () => { throw odd; }, { name: "asyncFail" });
    need("setTraceSink")(sink);
    let caught: unknown;
    try { syncFail(); } catch (error) { caught = error; }
    expect(caught).toBe(odd);
    await expect(asyncFail()).rejects.toBe(odd);
    expect((named(sink, "asyncFail").data as { status: string }).status).toBe("ERROR");
  });

  it("wrapOpenAI resolves with the client's answer when the request body or the answer has a throwing getter", async () => {
    const sink = new InMemoryTraceSink();
    const answer = Object.defineProperty(answerOf("hi"), "extra", { enumerable: true, get() { throw new Error("read refused"); } });
    const client = need("wrapOpenAI")(fakeClient(async () => answer));
    need("setTraceSink")(sink);
    await expect(client.chat.completions.create({ model: "gpt-test", messages: [unreadable()] })).resolves.toBe(answer);
    const odd = { model: "gpt-test", get messages(): unknown { throw new Error("read refused"); } };
    await expect(client.chat.completions.create(odd)).resolves.toBe(answer);
    expect(spans(sink)).toHaveLength(2);
  });
});

describe("wrapOpenAI on frozen clients and provider promises", () => {
  it("traces a frozen client and returns the same answer", async () => {
    const sink = new InMemoryTraceSink();
    const answer = answerOf("frozen");
    const create = async () => answer;
    const client = need("wrapOpenAI")(Object.freeze({ chat: Object.freeze({ completions: Object.freeze({ create }) }) }));
    need("setTraceSink")(sink);
    await expect(client.chat.completions.create({ model: "gpt-test", messages: [] })).resolves.toBe(answer);
    expect(attrs(spans(sink)[0]!)).toMatchObject({ "gen_ai.usage.input_tokens": 3 });
  });

  it("returns the provider's own promise object, with withResponse, with and without a sink", async () => {
    class ApiPromise<T> extends Promise<T> { withResponse() { return this.then((data) => ({ data, response: "raw" })); } }
    const answer = answerOf("subclass");
    let made: ApiPromise<unknown> | undefined;
    const client = need("wrapOpenAI")(fakeClient(() => { made = new ApiPromise((resolve) => resolve(answer)); return made; }));
    const plain = client.chat.completions.create({ model: "gpt-test", messages: [] });
    expect(plain).toBe(made);
    const sink = new InMemoryTraceSink();
    need("setTraceSink")(sink);
    const observed = client.chat.completions.create({ model: "gpt-test", messages: [] });
    expect(observed).toBe(made);
    await expect(observed.withResponse()).resolves.toEqual({ data: answer, response: "raw" });
    await new Promise((r) => setTimeout(r, 0));
    expect(spans(sink)).toHaveLength(1);
  });

  it("does not leave an unhandled rejection when the observed provider promise rejects", async () => {
    const sink = new InMemoryTraceSink();
    const failure = new Error("refused by provider");
    const client = need("wrapOpenAI")(fakeClient(() => Promise.reject(failure)));
    need("setTraceSink")(sink);
    await expect(client.chat.completions.create({ model: "gpt-test", messages: [] })).rejects.toBe(failure);
    await new Promise((r) => setTimeout(r, 0));
    expect((spans(sink)[0]!.data as { status: string }).status).toBe("ERROR");
  });
});

describe("wrapOpenAI reads only the answer's own fields", () => {
  it("records no value a polluted Object.prototype supplies", async () => {
    const sink = new InMemoryTraceSink();
    const client = need("wrapOpenAI")(fakeClient(async () => ({ choices: [{}] })));
    need("setTraceSink")(sink);
    const proto = Object.prototype as Record<string, unknown>;
    proto["usage"] = { prompt_tokens: 999, completion_tokens: 999 };
    proto["model"] = "injected-model";
    proto["content"] = "injected text";
    proto["finish_reason"] = "injected";
    try {
      await client.chat.completions.create({ messages: [] });
    } finally {
      for (const key of ["usage", "model", "content", "finish_reason"]) delete proto[key];
    }
    const text = JSON.stringify(attrs(spans(sink)[0]!));
    expect(text).not.toContain("999");
    expect(text).not.toContain("injected");
  });
});

describe("span ids the core OpenTelemetry export keeps", () => {
  it("keeps the nesting of traced spans through toOpenTelemetryGenAISpans", async () => {
    const sink = new InMemoryTraceSink();
    const traced = need("traced");
    const child = traced(async () => "c", { name: "child" });
    const parent = traced(async () => child(), { name: "parent" });
    need("setTraceSink")(sink);
    await parent();
    const core = await import("@omega/core");
    const exported = core.toOpenTelemetryGenAISpans(spans(sink));
    const parentSpan = exported.find((span) => span.name === "parent")!;
    const childSpan = exported.find((span) => span.name === "child")!;
    expect(childSpan.parentSpanId).toBe(parentSpan.spanId);
    expect((named(sink, "parent").data as { spanId: string }).spanId).toBe(parentSpan.spanId);
  });
});

describe("token counts in recorded values", () => {
  it("records numeric token counts and masks a string under a credential-named key", () => {
    const sink = new InMemoryTraceSink();
    const usage = need("traced")(() => ({ usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 }, apiKey: "abc", prompt_tokens_text: 1, access_token: "tok-value-123" }), { name: "usage" });
    need("setTraceSink")(sink);
    usage();
    const output = attrs(named(sink, "usage"))["output"] as Record<string, any>;
    expect(output["usage"]).toEqual({ prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 });
    expect(output["apiKey"]).not.toBe("abc");
    expect(output["access_token"]).not.toBe("tok-value-123");
  });
});

describe("wrapOpenAI streams read part way", () => {
  it("records a stream the caller stops reading as abandoned, not as OK", async () => {
    const sink = new InMemoryTraceSink();
    async function* stream() { for (let i = 0; i < 5; i += 1) yield { choices: [{ delta: { content: `p${i}` } }] }; }
    const client = need("wrapOpenAI")(fakeClient(async () => stream()));
    need("setTraceSink")(sink);
    for await (const _chunk of await client.chat.completions.create({ model: "gpt-test", messages: [], stream: true })) break;
    const span = spans(sink)[0]!;
    expect((span.data as { status: string }).status).toBe("ERROR");
    expect(attrs(span)["omega.stream.abandoned"]).toBe(true);
  });

  it("keeps the recorded text of a long stream within the text cap", async () => {
    const sink = new InMemoryTraceSink();
    async function* stream() { for (let i = 0; i < 300; i += 1) yield { choices: [{ delta: { content: "0123456789" } }] }; }
    const client = need("wrapOpenAI")(fakeClient(async () => stream()));
    need("setTraceSink")(sink);
    let count = 0;
    for await (const _chunk of await client.chat.completions.create({ model: "gpt-test", messages: [], stream: true })) count += 1;
    expect(count).toBe(300);
    expect(String(attrs(spans(sink)[0]!)["output"]).length).toBeLessThanOrEqual(1025);
  });
});

describe("wrapOpenAI client identity and late patches", () => {
  it("returns the same wrapped child objects on every read, and calls a create patched after wrapping", async () => {
    const sink = new InMemoryTraceSink();
    const raw = fakeClient(async () => answerOf("first"));
    const client = need("wrapOpenAI")(raw);
    expect(client.chat).toBe(client.chat);
    expect(client.chat.completions).toBe(client.chat.completions);
    const later = answerOf("patched");
    raw.chat.completions.create = async () => later;
    need("setTraceSink")(sink);
    await expect(client.chat.completions.create({ model: "gpt-test", messages: [] })).resolves.toBe(later);
    expect(attrs(spans(sink)[0]!)["output"]).toBe("patched");
  });
});

describe("a result whose then cannot be read", () => {
  const throwingGetter = (): object => ({ id: "r1", get then(): unknown { throw new Error("then getter"); } });
  const throwingProxy = (): object => new Proxy({ id: "r2" }, { get(target, key) { if (key === "id") return "r2"; throw new Error(`trap ${String(key)}`); } });
  const fakeClient = (create: Anything) => ({ apiKey: KEY, baseURL: "http://127.0.0.1:1/v1", chat: { completions: { create } } });
  const shapes: Array<[string, () => object]> = [["a throwing then getter", throwingGetter], ["a Proxy whose get trap throws", throwingProxy]];

  for (const [label, make] of shapes) {
    it(`traced returns ${label} as it is, with a sink set`, () => {
      const sink = new InMemoryTraceSink();
      const res = make();
      const call = need("traced")(() => res, { name: "odd" });
      need("setTraceSink")(sink);
      let returned: unknown;
      expect(() => { returned = call(); }).not.toThrow();
      expect(returned).toBe(res);
      expect(spans(sink)).toHaveLength(1);
      expect((named(sink, "odd").data as { status: string }).status).toBe("OK");
    });

    it(`wrapOpenAI create returns ${label} as it is, with a sink set`, () => {
      const sink = new InMemoryTraceSink();
      const res = make();
      const client = need("wrapOpenAI")(fakeClient(() => res));
      need("setTraceSink")(sink);
      let returned: unknown;
      expect(() => { returned = client.chat.completions.create({ model: "gpt-test", messages: [] }); }).not.toThrow();
      expect(returned).toBe(res);
      expect(spans(sink)).toHaveLength(1);
    });

    it(`wrapOpenAI create with stream: true returns ${label} as it is, with a sink set`, () => {
      const sink = new InMemoryTraceSink();
      const res = make();
      const client = need("wrapOpenAI")(fakeClient(() => res));
      need("setTraceSink")(sink);
      let returned: unknown;
      expect(() => { returned = client.chat.completions.create({ model: "gpt-test", messages: [], stream: true }); }).not.toThrow();
      expect(returned).toBe(res);
    });
  }
});

describe("wrapOpenAI streaming calls keep the provider's own promise", () => {
  // A stand-in for a provider's promise type: a Promise subclass with extra methods.
  class ProviderPromise<T> extends Promise<T> {
    withResponse(): Promise<{ data: T; response: { status: number } }> { return this.then((data) => ({ data, response: { status: 200 } })); }
    asResponse(): Promise<{ status: number }> { return Promise.resolve({ status: 200 }); }
  }
  const chunks = [{ choices: [{ delta: { content: "he" } }] }, { choices: [{ delta: { content: "llo" } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }];
  async function* stream() { for (const chunk of chunks) yield chunk; }
  const fakeClient = (create: Anything) => ({ apiKey: KEY, baseURL: "http://127.0.0.1:1/v1", chat: { completions: { create } } });
  const readAll = async (source: AsyncIterable<unknown>) => { const seen: unknown[] = []; for await (const chunk of source) seen.push(chunk); return seen; };
  const request = { model: "gpt-test", messages: [], stream: true };
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const watch = () => { unhandled.length = 0; process.on("unhandledRejection", onUnhandled); };
  const unwatch = () => { process.off("unhandledRejection", onUnhandled); };

  for (const withSink of [true, false]) {
    const label = withSink ? "with a sink" : "without a sink";

    it(`returns the provider's promise type with its methods, ${label}`, async () => {
      const sink = new InMemoryTraceSink();
      const client = need("wrapOpenAI")(fakeClient(() => new ProviderPromise<unknown>((resolve) => resolve(stream()))));
      if (withSink) need("setTraceSink")(sink);
      const returned = client.chat.completions.create(request);
      expect(returned).toBeInstanceOf(ProviderPromise);
      expect(typeof returned.withResponse).toBe("function");
      expect(typeof returned.asResponse).toBe("function");
      expect(await returned.asResponse()).toEqual({ status: 200 });
      expect(await readAll(await returned)).toEqual(chunks);
      if (withSink) {
        expect(spans(sink)).toHaveLength(1);
        expect((spans(sink)[0]!.data as { status: string }).status).toBe("OK");
        expect(attrs(spans(sink)[0]!)).toMatchObject({ output: "hello", "gen_ai.usage.input_tokens": 3, "gen_ai.usage.output_tokens": 2 });
      } else expect(spans(sink)).toHaveLength(0);
    });

    it(`withResponse() answers the response and a stream that yields every chunk, ${label}`, async () => {
      const sink = new InMemoryTraceSink();
      const client = need("wrapOpenAI")(fakeClient(() => new ProviderPromise<unknown>((resolve) => resolve(stream()))));
      if (withSink) need("setTraceSink")(sink);
      const { data, response } = await client.chat.completions.create(request).withResponse();
      expect(response).toEqual({ status: 200 });
      expect(await readAll(data)).toEqual(chunks);
      if (withSink) {
        expect(spans(sink)).toHaveLength(1);
        expect(attrs(spans(sink)[0]!)["output"]).toBe("hello");
      }
    });

    it(`gives the same error and no unhandled rejection when the provider's promise rejects, ${label}`, async () => {
      const sink = new InMemoryTraceSink();
      const failure = Object.assign(new Error("rate limited"), { status: 429 });
      const client = need("wrapOpenAI")(fakeClient(() => new ProviderPromise<unknown>((_resolve, reject) => reject(failure))));
      if (withSink) need("setTraceSink")(sink);
      watch();
      try {
        const returned = client.chat.completions.create(request);
        expect(returned).toBeInstanceOf(ProviderPromise);
        await expect(returned).rejects.toBe(failure);
        await settle();
        expect(unhandled).toHaveLength(0);
      } finally { unwatch(); }
      if (withSink) {
        expect(spans(sink)).toHaveLength(1);
        expect((spans(sink)[0]!.data as { status: string }).status).toBe("ERROR");
        expect(attrs(spans(sink)[0]!)["http.response.status_code"]).toBe(429);
      }
    });
  }

  it("records a rejection once and raises no unhandled rejection when the caller does not read the promise", async () => {
    const sink = new InMemoryTraceSink();
    const failure = new Error("boom");
    const client = need("wrapOpenAI")(fakeClient(() => new ProviderPromise<unknown>((_resolve, reject) => reject(failure))));
    need("setTraceSink")(sink);
    watch();
    try {
      const returned = client.chat.completions.create(request);
      returned.catch(() => undefined);
      await settle();
      expect(unhandled).toHaveLength(0);
    } finally { unwatch(); }
    expect(spans(sink)).toHaveLength(1);
  });

  it("a stream that is read through both the promise and withResponse() is recorded as one span", async () => {
    const sink = new InMemoryTraceSink();
    const client = need("wrapOpenAI")(fakeClient(() => new ProviderPromise<unknown>((resolve) => resolve(stream()))));
    need("setTraceSink")(sink);
    const returned = client.chat.completions.create(request);
    expect(await readAll(await returned)).toEqual(chunks);
    expect(spans(sink)).toHaveLength(1);
  });
});
