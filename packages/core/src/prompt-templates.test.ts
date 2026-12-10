import { runInNewContext } from "node:vm";
import { beforeAll, describe, expect, it } from "vitest";
import type { Message } from "./types.js";

// Keep RED collectible without a product stub: a missing module fails each named test.
let loaded: typeof import("./prompt-templates.js") | undefined;
let loadError: unknown;
beforeAll(async () => {
  const modulePath = "./prompt-templates.ts";
  try {
    loaded = await import(modulePath) as typeof import("./prompt-templates.js");
  } catch (error) {
    loadError = error;
  }
});
function api(): typeof import("./prompt-templates.js") {
  if (!loaded) throw new Error("Missing prompt templates API", { cause: loadError });
  return loaded;
}

function inherited(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.create(fields) as Record<string, unknown>;
}

describe("promptTemplate", () => {
  it("extracts unique variables in first-occurrence order", () => {
    const { promptTemplate } = api();
    const prompt = promptTemplate("{z} {a_1} {z} {_last}");
    expect(prompt.inputVariables).toEqual(["z", "a_1", "_last"]);
    expect(prompt.format({ z: "Z", a_1: "A", _last: "L", extra: {} })).toBe("Z A Z L");
  });

  it("escapes braces without reinterpreting rendered values", () => {
    const { promptTemplate } = api();
    const prompt = promptTemplate("{{literal}} {{{value}}} {{}} {{{{x}}}}");
    expect(prompt.inputVariables).toEqual(["value"]);
    expect(prompt.format({ value: "{not_a_variable}" })).toBe("{literal} {{not_a_variable}} {} {{x}}");
    expect(promptTemplate("").format({})).toBe("");
  });

  it("names missing variables and ignores extra getters", () => {
    const { promptTemplate } = api();
    const prompt = promptTemplate("Hello {name}");
    expect(() => prompt.format({})).toThrow(/name/);
    const values = { name: "Ada", get extra() { throw new Error("must not read extra"); } };
    expect(prompt.format(values)).toBe("Hello Ada");
  });

  it("rejects invalid names and unmatched braces at construction", () => {
    const { promptTemplate } = api();
    for (const text of ["{", "}", "a{b", "a}b", "{{{", "}}}", "{}", "{a.b}", "{a[0]}", "{x()}", "{x!r}", "{x:2}", "{two words}", "{1a}", "{é}", "{a\nb}", "{a{b}}", "{x\n}"]) {
      expect(() => promptTemplate(text), text).toThrow();
    }
  });

  it("stringifies only strings numbers and booleans", () => {
    const { promptTemplate } = api();
    const prompt = promptTemplate("{value}");
    for (const value of ["", 0, -2.5, true, false, NaN, Infinity]) {
      expect(prompt.format({ value })).toBe(String(value));
    }
    for (const value of [null, undefined, {}, [], 1n, Symbol("x"), () => "x"]) {
      expect(() => prompt.format({ value })).toThrow(/value/);
    }
    let called = false;
    expect(() => prompt.format({ value: { toString() { called = true; return "bad"; } } })).toThrow();
    expect(called).toBe(false);
  });

  it("preserves unicode and multiline text", () => {
    const { promptTemplate } = api();
    expect(promptTemplate("こんにちは {name}\nمرحبا — {name}").format({ name: "世界" }))
      .toBe("こんにちは 世界\nمرحبا — 世界");
  });

  it("ignores inherited values including prototype-sensitive names", () => {
    const { promptTemplate } = api();
    for (const name of ["value", "toString", "constructor", "__proto__"]) {
      const prompt = promptTemplate(`{${name}}`);
      expect(() => prompt.format(inherited({ [name]: "inherited" }))).toThrow(name);
      expect(prompt.format({ [name]: "own" })).toBe("own");
      expect(prompt.partial(inherited({ [name]: "inherited" })).inputVariables).toEqual([name]);
    }
    const key = "prompt_template_polluted_value";
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, key);
    try {
      Object.defineProperty(Object.prototype, key, { value: "polluted", configurable: true });
      expect(() => promptTemplate(`{${key}}`).format({})).toThrow(key);
      expect(promptTemplate(`{${key}}`).partial({}).inputVariables).toEqual([key]);
    } finally {
      if (previous) Object.defineProperty(Object.prototype, key, previous);
      else Reflect.deleteProperty(Object.prototype, key);
    }
  });

  it("does not invoke own or inherited value accessors", () => {
    const { promptTemplate } = api();
    let calls = 0;
    const getter = { get value() { calls++; return "unsafe"; } };
    const prompt = promptTemplate("{value}");
    expect(() => prompt.format(getter)).toThrow(/value/);
    expect(() => prompt.partial(getter)).toThrow(/value/);
    expect(() => prompt.format(inherited(getter))).toThrow(/value/);
    expect(calls).toBe(0);
  });

  it("partials are immutable snapshots that reduce required variables", () => {
    const { promptTemplate } = api();
    const original = promptTemplate("{first} {last} {first}");
    const values = { first: "Ada" };
    const partial = original.partial(values);
    values.first = "changed";
    expect(original.inputVariables).toEqual(["first", "last"]);
    expect(partial.inputVariables).toEqual(["last"]);
    expect(partial.format({ last: "Lovelace" })).toBe("Ada Lovelace Ada");
    const complete = partial.partial({ last: "L", first: "A", ignored: {} });
    expect(complete.inputVariables).toEqual([]);
    expect(complete.format({})).toBe("A L A");
    expect(partial.format({ last: "L" })).toBe("Ada L Ada");
    expect(Object.isFrozen(partial)).toBe(true);
    expect(Object.isFrozen(partial.inputVariables)).toBe(true);
  });

  it("explicit runtime values override partials even when invalid", () => {
    const { promptTemplate } = api();
    const prompt = promptTemplate("{value}").partial({ value: "default" });
    expect(prompt.format({ value: false })).toBe("false");
    expect(prompt.format(inherited({ value: "inherited" }))).toBe("default");
    expect(() => prompt.format({ value: undefined })).toThrow(/value/);
    expect(() => prompt.partial({ value: {} })).toThrow(/value/);
  });
});

describe("chatPromptTemplate", () => {
  it("formats tuple roles in order with shared text variables", () => {
    const { chatPromptTemplate } = api();
    const prompt = chatPromptTemplate([["system", "Be {style}"], ["user", "{question}"], ["assistant", "{{answer}} {style}"]]);
    expect(prompt.inputVariables).toEqual(["style", "question"]);
    expect(prompt.formatMessages({ style: "brief", question: "Why?" })).toEqual([
      { role: "system", content: "Be brief" }, { role: "user", content: "Why?" }, { role: "assistant", content: "{answer} brief" }
    ]);
    expect(chatPromptTemplate([]).formatMessages({})).toEqual([]);
  });

  it("splices required placeholders and names missing values", () => {
    const { chatPromptTemplate, messagesPlaceholder } = api();
    const prompt = chatPromptTemplate([["system", "Start"], messagesPlaceholder("history"), ["user", "{question}"]]);
    expect(prompt.inputVariables).toEqual(["history", "question"]);
    expect(() => prompt.formatMessages({ question: "Next" })).toThrow(/history/);
    expect(prompt.formatMessages({ history: [{ role: "assistant", content: "Earlier" }], question: "Next" })).toEqual([
      { role: "system", content: "Start" }, { role: "assistant", content: "Earlier" }, { role: "user", content: "Next" }
    ]);
    expect(prompt.formatMessages({ history: [], question: "Next" })).toHaveLength(2);
  });

  it("omits absent optional placeholders but rejects invalid provided values", () => {
    const { chatPromptTemplate, messagesPlaceholder } = api();
    const prompt = chatPromptTemplate([messagesPlaceholder("history", { optional: true })]);
    expect(prompt.inputVariables).toEqual([]);
    expect(prompt.formatMessages({})).toEqual([]);
    expect(prompt.formatMessages(inherited({ history: [] }))).toEqual([]);
    for (const history of [undefined, null, "text", {}, false, [{ role: "user" }]]) {
      expect(() => prompt.formatMessages({ history })).toThrow(/history/);
    }
    expect(prompt.formatMessages({ history: [{ role: "developer", content: "Rules" }] })).toEqual([{ role: "developer", content: "Rules" }]);
  });

  it("validates placeholder names and own boolean options without invoking accessors", () => {
    const { messagesPlaceholder, chatPromptTemplate } = api();
    for (const name of ["", "a.b", "a[0]", "x y", "1a", "é", "x\n"]) expect(() => messagesPlaceholder(name)).toThrow();
    let calls = 0;
    const options = { get optional() { calls++; return true; } };
    expect(() => messagesPlaceholder("history", options)).toThrow();
    const placeholder = messagesPlaceholder("history", Object.create(options) as { optional?: boolean });
    expect(() => chatPromptTemplate([placeholder]).formatMessages({})).toThrow(/history/);
    expect(calls).toBe(0);
    expect(Object.isFrozen(placeholder)).toBe(true);
    expect(() => messagesPlaceholder("history", { optional: "yes" } as unknown as { optional?: boolean })).toThrow();
  });

  it("deduplicates required variables across tuples and placeholders", () => {
    const { chatPromptTemplate, messagesPlaceholder } = api();
    const prompt = chatPromptTemplate([messagesPlaceholder("history", { optional: true }), ["user", "{question}"], messagesPlaceholder("history"), ["assistant", "{question}"]]);
    expect(prompt.inputVariables).toEqual(["history", "question"]);
    expect(Object.isFrozen(prompt.inputVariables)).toBe(true);
  });

  it("supports the full Message shape including tool calls and all content modalities", () => {
    const { chatPromptTemplate, messagesPlaceholder } = api();
    const history: Message[] = [
      { role: "developer", content: "Policy", id: "m0", createdAt: "2026-01-01", metadata: { nested: [true, null, 2] } },
      { role: "user", content: [
        { type: "text", text: "Look", mimeType: "text/plain", metadata: { source: "test" } },
        { type: "image", url: "https://example.invalid/image", imageDetail: "original" },
        { type: "audio", data: "YQ==", mimeType: "audio/wav" },
        { type: "video", url: "https://example.invalid/video" },
        { type: "file", data: "Yg==", filename: "a.txt" },
        { type: "event", name: "observed", payload: { ok: true } }
      ] },
      { role: "assistant", content: [], toolCalls: [{ id: "c1", name: "lookup", arguments: { query: "q" }, argumentsError: "parse warning", providerMetadata: { signature: "opaque" } }] },
      { role: "tool", name: "lookup", toolCallId: "c1", content: "result" }
    ];
    const result = chatPromptTemplate([messagesPlaceholder("history")]).formatMessages({ history });
    expect(result).toEqual(history);
    expect(result).not.toBe(history);
    expect(result[1]).not.toBe(history[1]);
  });

  it("rejects malformed message roles content and optional fields", () => {
    const { chatPromptTemplate, messagesPlaceholder } = api();
    const prompt = chatPromptTemplate([messagesPlaceholder("history")]);
    for (const message of [null, "text", {}, { role: "unknown", content: "x" }, { role: "user", content: null }, { role: "user", content: {} }, { role: "user", content: "x", id: 1 }, { role: "tool", content: "x", toolCallId: false }, { role: "user", content: "x", metadata: [] }]) {
      expect(() => prompt.formatMessages({ history: [message] })).toThrow(/history/);
    }
  });

  it("rejects malformed structured content and tool call payloads", () => {
    const { chatPromptTemplate, messagesPlaceholder } = api();
    const prompt = chatPromptTemplate([messagesPlaceholder("history")]);
    for (const content of [[{ type: "text" }], [{ type: "text", text: 1 }], [{ type: "unknown" }], [{ type: "image", url: 1 }], [{ type: "image", imageDetail: "bad" }], [{ type: "event", name: "x", payload: [] }]]) {
      expect(() => prompt.formatMessages({ history: [{ role: "user", content }] })).toThrow(/history/);
    }
    for (const toolCalls of [{}, [null], [{ id: "c", name: "tool", arguments: [] }], [{ id: "c", name: "tool", arguments: {}, providerMetadata: undefined }]]) {
      expect(() => prompt.formatMessages({ history: [{ role: "assistant", content: "", toolCalls }] })).toThrow(/history/);
    }
  });

  it("ignores inherited message fields and strips inherited optional data", () => {
    const { chatPromptTemplate, messagesPlaceholder } = api();
    const prompt = chatPromptTemplate([messagesPlaceholder("history")]);
    expect(() => prompt.formatMessages(inherited({ history: [] }))).toThrow(/history/);
    expect(() => prompt.formatMessages({ history: [Object.create({ role: "user", content: "x" })] })).toThrow(/history/);
    let calls = 0;
    const base = { get metadata() { calls++; return { bad: true }; }, get toolCalls() { calls++; return []; } };
    const message = Object.assign(Object.create(base) as Record<string, unknown>, { role: "user", content: "x" });
    const [result] = prompt.formatMessages({ history: [message] });
    expect(result).toEqual({ role: "user", content: "x" });
    expect(Object.hasOwn(result!, "metadata")).toBe(false);
    expect(Object.hasOwn(result!, "toolCalls")).toBe(false);
    expect(calls).toBe(0);
    const inheritedPart = Object.assign(inherited({ text: "inherited" }), { type: "text" });
    expect(() => prompt.formatMessages({ history: [{ role: "user", content: [inheritedPart] }] })).toThrow(/history/);
    const inheritedCall = Object.assign(inherited({ arguments: {} }), { id: "c", name: "tool" });
    expect(() => prompt.formatMessages({ history: [{ role: "assistant", content: "", toolCalls: [inheritedCall] }] })).toThrow(/history/);
  });

  it("rejects message and nested accessors without calling them", () => {
    const { chatPromptTemplate, messagesPlaceholder } = api();
    const prompt = chatPromptTemplate([messagesPlaceholder("history")]);
    let calls = 0;
    const getter = { get text() { calls++; return "bad"; } };
    for (const message of [
      { get role() { calls++; return "user"; }, content: "x" },
      { role: "user", content: "x", metadata: { get secret() { calls++; return "bad"; } } }
    ]) expect(() => prompt.formatMessages({ history: [message] })).toThrow();
    const part = Object.defineProperty({ type: "text" }, "text", Object.getOwnPropertyDescriptor(getter, "text")!);
    expect(() => prompt.formatMessages({ history: [{ role: "user", content: [part] }] })).toThrow();
    expect(calls).toBe(0);
  });

  it("validates own array elements instead of inherited slots", () => {
    const { chatPromptTemplate, messagesPlaceholder } = api();
    const prompt = chatPromptTemplate([messagesPlaceholder("history")]);
    const history = new Array<unknown>(1);
    Object.setPrototypeOf(history, { 0: { role: "user", content: "inherited" } });
    expect(() => prompt.formatMessages({ history })).toThrow(/history/);
    expect(() => prompt.formatMessages({ history: [{ role: "user", content: new Array(1) }] })).toThrow(/history/);
  });

  it("validates JSON recursively and copies own prototype-sensitive keys safely", () => {
    const { chatPromptTemplate, messagesPlaceholder } = api();
    const prompt = chatPromptTemplate([messagesPlaceholder("history")]);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const metadata of [cyclic, { x: undefined }, { x: NaN }, { x: () => 1 }]) {
      expect(() => prompt.formatMessages({ history: [{ role: "user", content: "", metadata }] })).toThrow(/history/);
    }
    const metadata = Object.assign(inherited({ ignored: true }), { nested: [1] });
    // Define the key explicitly to avoid Object.assign's legacy __proto__ setter semantics.
    Object.defineProperty(metadata, "__proto__", { value: { safe: true }, enumerable: true });
    const [result] = prompt.formatMessages({ history: [{ role: "user", content: "", metadata }] });
    expect(result?.metadata).toEqual({ ["__proto__"]: { safe: true }, nested: [1] });
    expect(Object.hasOwn(result!.metadata!, "__proto__")).toBe(true);
  });

  it("rejects non-JSON built-ins directly and nested without silently losing their data", () => {
    const { chatPromptTemplate, messagesPlaceholder } = api();
    const prompt = chatPromptTemplate([messagesPlaceholder("history")]);
    for (const value of [new Date("2026-01-01"), new Map([["query", "q"]]), new Set(["q"]),
      /query/, new Error("query"), Object(1), new Uint8Array([1]), new ArrayBuffer(1),
      new WeakMap(), new WeakSet(), Promise.resolve("q"), runInNewContext("new Map([['query', 'q']])") as unknown]) {
      for (const metadata of [value, { nested: [value] }]) {
        expect(() => prompt.formatMessages({ history: [{ role: "user", content: "", metadata }] })).toThrow(/history/);
      }
      expect(() => prompt.formatMessages({ history: [{ role: "assistant", content: "", toolCalls: [
        { id: "c", name: "lookup", arguments: value }
      ] }] })).toThrow(/arguments/);
      expect(() => prompt.formatMessages({ history: [{ role: "user", content: [
        { type: "event", name: "observed", payload: value }
      ] }] })).toThrow(/payload/);
    }
  });

  it("keeps custom-prototype and cross-realm JSON records without reading prototype accessors", () => {
    const { chatPromptTemplate, messagesPlaceholder } = api();
    const prompt = chatPromptTemplate([messagesPlaceholder("history")]);
    let calls = 0;
    const base = { get constructor() { calls++; throw new Error("prototype constructor"); },
      get [Symbol.toStringTag]() { calls++; throw new Error("prototype tag"); } };
    const metadata = Object.assign(Object.create(base) as object, { nested: { ok: true } });
    expect(prompt.formatMessages({ history: [{ role: "user", content: "", metadata }] })[0]?.metadata).toEqual({ nested: { ok: true } });
    const crossRealm = runInNewContext("({ nested: { ok: true } })") as unknown;
    expect(prompt.formatMessages({ history: [{ role: "user", content: "", metadata: crossRealm }] })[0]?.metadata).toEqual({ nested: { ok: true } });
    const foreignDate = runInNewContext("new Date(0)") as unknown;
    expect(() => prompt.formatMessages({ history: [{ role: "user", content: "", metadata: foreignDate }] })).toThrow(/history/);
    expect(calls).toBe(0);
  });

  it("copies 32-level shared object and array graphs once without input aliases", () => {
    const { chatPromptTemplate, messagesPlaceholder } = api();
    const prompt = chatPromptTemplate([messagesPlaceholder("history")]);
    for (const arrays of [false, true]) {
      let visits = 0;
      let graph: object = new Proxy({ leaf: true }, {
        ownKeys(target) {
          if (++visits > 128) throw new Error("shared graph copied repeatedly");
          return Reflect.ownKeys(target);
        }
      });
      for (let level = 0; level < 32; level++) graph = arrays ? [graph, graph] : { left: graph, right: graph };
      let input = graph;
      let copy = prompt.formatMessages({ history: [{ role: "user", content: "", metadata: { graph } }] })[0]!.metadata!.graph as object;
      for (let level = 0; level < 32; level++) {
        // Compare booleans so a regression never deep-prints an exponential graph.
        expect(copy === input).toBe(false);
        const children = copy as Record<string, object>;
        const original = input as Record<string, object>;
        const left = arrays ? "0" : "left";
        const right = arrays ? "1" : "right";
        expect(children[left] === children[right]).toBe(true);
        copy = children[left]!;
        input = original[left]!;
      }
      expect(copy === input).toBe(false);
      expect((copy as { leaf: boolean }).leaf).toBe(true);
      expect(visits).toBe(1);
    }
  });

  it("shares JSON copies across fields and placeholders only within each format call", () => {
    const { chatPromptTemplate, messagesPlaceholder } = api();
    const prompt = chatPromptTemplate([messagesPlaceholder("history"), messagesPlaceholder("history")]);
    const shared = { items: [1] };
    const history = [{ role: "assistant", metadata: shared,
      content: [{ type: "event", name: "event", metadata: shared, payload: shared }],
      toolCalls: [{ id: "c", name: "tool", arguments: shared, providerMetadata: shared }] }];
    const first = prompt.formatMessages({ history });
    const part = first[0]!.content[0];
    if (typeof part === "string" || part?.type !== "event") throw new Error("expected event");
    for (const copy of [part.metadata, part.payload, first[0]!.toolCalls![0]!.arguments,
      first[0]!.toolCalls![0]!.providerMetadata, first[1]!.metadata]) {
      expect(copy === first[0]!.metadata).toBe(true);
      expect(copy === shared).toBe(false);
    }
    shared.items.push(2);
    const second = prompt.formatMessages({ history });
    expect(second[0]!.metadata === first[0]!.metadata).toBe(false);
    expect(first[0]!.metadata!.items).toEqual([1]);
    expect(second[0]!.metadata!.items).toEqual([1, 2]);
  });

  it("rejects JSON nesting beyond 512 containers with the validation TypeError", () => {
    const { chatPromptTemplate, messagesPlaceholder } = api();
    const prompt = chatPromptTemplate([messagesPlaceholder("history")]);
    let metadata: object = {};
    for (let depth = 1; depth < 512; depth++) metadata = { child: metadata };
    expect(() => prompt.formatMessages({ history: [{ role: "user", content: "", metadata }] })).not.toThrow();
    metadata = { child: metadata };
    expect(() => prompt.formatMessages({ history: [{ role: "user", content: "", metadata }] }))
      .toThrow(TypeError);
    expect(() => prompt.formatMessages({ history: [{ role: "user", content: "", metadata }] }))
      .toThrow(/Invalid history.*512/);
  });

  it("rejects cycles after completed shared nodes including array cycles", () => {
    const { chatPromptTemplate, messagesPlaceholder } = api();
    const prompt = chatPromptTemplate([messagesPlaceholder("history")]);
    const shared = { ok: true };
    const cycle: unknown[] = [shared, shared];
    cycle.push(cycle);
    expect(() => prompt.formatMessages({ history: [{ role: "user", content: "", metadata: { shared, cycle } }] }))
      .toThrow(/acyclic JSON/);
  });

  it("accepts own JSON data regardless of inherited constructors or class prototypes", () => {
    const { chatPromptTemplate, messagesPlaceholder } = api();
    const prompt = chatPromptTemplate([messagesPlaceholder("history")]);
    class Data { source = "user"; }
    for (const metadata of [Object.assign(inherited({ constructor: Map }), { source: "user" }),
      Object.assign(Object.create(null) as object, { source: "user" }), new Data()]) {
      expect(prompt.formatMessages({ history: [{ role: "user", content: "", metadata }] })[0]!.metadata)
        .toEqual({ source: "user" });
    }
  });

  it("validates tuple construction and snapshots caller parts", () => {
    const { chatPromptTemplate } = api();
    type Parts = Parameters<typeof chatPromptTemplate>[0];
    for (const parts of [[["tool", "x"]], [["developer", "x"]], [["user", "x", "extra"]], [["user", "{bad.name}"]], [null], [{}], [["user", 1]]]) {
      expect(() => chatPromptTemplate(parts as unknown as Parts)).toThrow();
    }
    const parts: ["user", string][] = [["user", "{name}"]];
    const prompt = chatPromptTemplate(parts);
    parts[0]![1] = "changed";
    parts.push(["user", "extra"]);
    expect(prompt.formatMessages({ name: "Ada" })).toEqual([{ role: "user", content: "Ada" }]);
  });
});

describe("chatPromptTemplate partial", () => {
  it("binds text variables into a new template and leaves the original unchanged", () => {
    const { chatPromptTemplate } = api();
    const base = chatPromptTemplate([["system", "Be {style}"], ["user", "{question}"]]);
    const bound = base.partial({ style: "brief", unused: "ignored" });
    expect(bound.inputVariables).toEqual(["question"]);
    expect(bound.formatMessages({ question: "Why?" })).toEqual([
      { role: "system", content: "Be brief" },
      { role: "user", content: "Why?" }
    ]);
    expect(base.inputVariables).toEqual(["style", "question"]);
    expect(() => base.formatMessages({ question: "Why?" })).toThrow(/Missing variable "style"/);
  });

  it("lets a value passed to formatMessages override a bound value, and chains", () => {
    const { chatPromptTemplate } = api();
    const bound = chatPromptTemplate([["user", "{a} {b} {c}"]]).partial({ a: "1" }).partial({ b: 2 });
    expect(bound.inputVariables).toEqual(["c"]);
    expect(bound.formatMessages({ c: "3" })[0]!.content).toBe("1 2 3");
    expect(bound.formatMessages({ a: "x", c: "3" })[0]!.content).toBe("x 2 3");
  });

  it("snapshots bound values and rejects values it cannot render", () => {
    const { chatPromptTemplate } = api();
    const values: Record<string, unknown> = { a: "one" };
    const bound = chatPromptTemplate([["user", "{a}"]]).partial(values);
    values.a = "two";
    expect(bound.formatMessages({})[0]!.content).toBe("one");
    expect(() => chatPromptTemplate([["user", "{a}"]]).partial({ a: { nested: true } })).toThrow(TypeError);
    expect(() => chatPromptTemplate([["user", "{a}"]]).partial(null as never)).toThrow(TypeError);
    const accessor = Object.defineProperty({}, "a", { get: () => "x", enumerable: true });
    expect(() => chatPromptTemplate([["user", "{a}"]]).partial(accessor)).toThrow(TypeError);
  });

  it("binds a message array to a placeholder and copies it on every format", () => {
    const { chatPromptTemplate, messagesPlaceholder } = api();
    const history: Message[] = [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }];
    const bound = chatPromptTemplate([messagesPlaceholder("history"), ["user", "{question}"]]).partial({ history });
    expect(bound.inputVariables).toEqual(["question"]);
    history.push({ role: "user", content: "late" });
    const first = bound.formatMessages({ question: "Next?" });
    expect(first.map((entry) => entry.content)).toEqual(["hi", "hello", "Next?"]);
    expect(first[0]).not.toBe(history[0]);
    first[0]!.content = "changed";
    const second = bound.formatMessages({ question: "Again?" });
    expect(second.map((entry) => entry.content)).toEqual(["hi", "hello", "Again?"]);
    expect(second[0]).not.toBe(first[0]);
    const override = bound.formatMessages({ history: [{ role: "user", content: "other" }], question: "Q" });
    expect(override.map((entry) => entry.content)).toEqual(["other", "Q"]);
    expect(() => chatPromptTemplate([messagesPlaceholder("history")]).partial({ history: [{ role: "robot", content: "x" }] }))
      .toThrow(/Invalid history/);
  });
});

describe("chatPromptTemplate role aliases", () => {
  it("maps human to user and ai to assistant", () => {
    const { chatPromptTemplate } = api();
    type Parts = Parameters<typeof chatPromptTemplate>[0];
    const prompt = chatPromptTemplate([["system", "s"], ["human", "{q}"], ["ai", "{a}"]] as Parts);
    expect(prompt.formatMessages({ q: "Q", a: "A" })).toEqual([
      { role: "system", content: "s" },
      { role: "user", content: "Q" },
      { role: "assistant", content: "A" }
    ]);
  });

  it("reads [placeholder, {name}] as an optional messages placeholder", () => {
    const { chatPromptTemplate } = api();
    type Parts = Parameters<typeof chatPromptTemplate>[0];
    const prompt = chatPromptTemplate([["system", "s"], ["placeholder", "{history}"], ["human", "{q}"]] as Parts);
    expect(prompt.inputVariables).toEqual(["q"]);
    expect(prompt.formatMessages({ q: "Q" }).map((entry) => entry.content)).toEqual(["s", "Q"]);
    expect(prompt.formatMessages({ q: "Q", history: [{ role: "user", content: "earlier" }] }).map((entry) => entry.content))
      .toEqual(["s", "earlier", "Q"]);
  });

  it("refuses a placeholder shorthand that is not one variable, and unknown roles", () => {
    const { chatPromptTemplate } = api();
    type Parts = Parameters<typeof chatPromptTemplate>[0];
    for (const parts of [[["placeholder", "history"]], [["placeholder", "{a}{b}"]], [["placeholder", "x {a}"]], [["placeholder", ""]],
      [["function", "x"]], [["tool", "x"]], [["developer", "x"]], [["Human", "x"]]]) {
      expect(() => chatPromptTemplate(parts as unknown as Parts), JSON.stringify(parts)).toThrow(TypeError);
    }
  });
});

describe("chatPromptTemplate content parts", () => {
  const visionParts = () => [["human", [
    { type: "text", text: "What is in {subject}?" },
    { type: "image", url: "{imageUrl}", mimeType: "image/png", imageDetail: "low", metadata: { source: "fixture" } }
  ]]] as unknown as Parameters<ReturnType<typeof api>["chatPromptTemplate"]>[0];

  it("renders text and url fields of each part into the message content", () => {
    const { chatPromptTemplate } = api();
    const prompt = chatPromptTemplate(visionParts());
    expect(prompt.inputVariables).toEqual(["subject", "imageUrl"]);
    expect(prompt.formatMessages({ subject: "this photo", imageUrl: "https://example.test/a.png" })).toEqual([{
      role: "user",
      content: [
        { type: "text", text: "What is in this photo?" },
        { type: "image", url: "https://example.test/a.png", mimeType: "image/png", imageDetail: "low", metadata: { source: "fixture" } }
      ]
    }]);
  });

  it("renders data and filename fields and passes event parts through", () => {
    const { chatPromptTemplate } = api();
    type Parts = Parameters<typeof chatPromptTemplate>[0];
    const prompt = chatPromptTemplate([["user", [
      { type: "file", data: "{payload}", filename: "{name}.pdf", mimeType: "application/pdf" },
      { type: "event", name: "note", payload: { kind: "{not_a_variable}" } }
    ]]] as unknown as Parts);
    expect(prompt.inputVariables).toEqual(["payload", "name"]);
    expect(prompt.formatMessages({ payload: "QUJD", name: "report" })[0]!.content).toEqual([
      { type: "file", data: "QUJD", filename: "report.pdf", mimeType: "application/pdf" },
      { type: "event", name: "note", payload: { kind: "{not_a_variable}" } }
    ]);
  });

  it("supports partial() over content parts", () => {
    const { chatPromptTemplate } = api();
    const bound = chatPromptTemplate(visionParts()).partial({ imageUrl: "https://example.test/b.png" });
    expect(bound.inputVariables).toEqual(["subject"]);
    const content = bound.formatMessages({ subject: "it" })[0]!.content as Array<Record<string, unknown>>;
    expect(content[0]).toEqual({ type: "text", text: "What is in it?" });
    expect(content[1]!.url).toBe("https://example.test/b.png");
  });

  it("snapshots the caller's parts and does not alias metadata between formats", () => {
    const { chatPromptTemplate } = api();
    const parts = visionParts();
    const prompt = chatPromptTemplate(parts);
    ((parts[0] as unknown as [string, Array<Record<string, unknown>>])[1][0]!).text = "changed {other}";
    const values = { subject: "s", imageUrl: "u" };
    const first = prompt.formatMessages(values)[0]!.content as Array<{ metadata?: { source: string } }>;
    const second = prompt.formatMessages(values)[0]!.content as Array<{ metadata?: { source: string } }>;
    expect((first[0] as unknown as { text: string }).text).toBe("What is in s?");
    expect(first[1]!.metadata).toEqual({ source: "fixture" });
    expect(first[1]!.metadata).not.toBe(second[1]!.metadata);
  });

  it("refuses a malformed part list at construction", () => {
    const { chatPromptTemplate } = api();
    type Parts = Parameters<typeof chatPromptTemplate>[0];
    const bad: unknown[] = [
      [["user", [{ type: "hologram" }]]],
      [["user", [{ type: "text" }]]],
      [["user", [{ type: "text", text: 5 }]]],
      [["user", [{ type: "image", url: 5 }]]],
      [["user", [{ type: "text", text: "{bad.name}" }]]],
      [["user", [null]]],
      [["user", [{ type: "image", url: "{u}", imageDetail: "extreme" }]]],
      [["user", {}]]
    ];
    for (const parts of bad) expect(() => chatPromptTemplate(parts as Parts), JSON.stringify(parts)).toThrow(TypeError);
  });

  it("requires every variable in a content part, with the name in the error", () => {
    const { chatPromptTemplate } = api();
    expect(() => chatPromptTemplate(visionParts()).formatMessages({ subject: "x" })).toThrow(/Missing variable "imageUrl"/);
  });

  it("builds the vision prompt the docs show: a bound style, a placeholder and a templated image", async () => {
    const { chatPromptTemplate } = api();
    const template = chatPromptTemplate([
      ["system", "Answer in a {style} way."],
      ["placeholder", "{history}"],
      ["human", [
        { type: "text", text: "What is in {subject}?" },
        { type: "image", url: "{imageUrl}", mimeType: "image/png" }
      ]]
    ]).partial({ style: "brief" });

    expect(template.inputVariables).toEqual(["subject", "imageUrl"]);
    const messages = template.formatMessages({ subject: "this photo", imageUrl: "https://example.test/a.png" });
    expect(messages).toEqual([
      { role: "system", content: "Answer in a brief way." },
      { role: "user", content: [
        { type: "text", text: "What is in this photo?" },
        { type: "image", url: "https://example.test/a.png", mimeType: "image/png" }
      ] }
    ]);
  });
});
