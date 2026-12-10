import { existsSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { estimateContextTokens } from "./context-budget.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import type { RuntimeMiddlewareContext } from "./runtime-middleware.js";
import { ToolRegistry, defineTool } from "./tools.js";
import type { AgentSpec, Message, ModelProvider, ModelRequest, ToolCall } from "./types.js";
import type { TrimMessagesOptions } from "./trim-messages.js";

// Keep RED collectable: absent implementation fails named assertions, not module resolution.
let api: typeof import("./trim-messages.js");
beforeAll(async () => {
  if (existsSync(new URL("./trim-messages.ts", import.meta.url))) {
    const path = "./trim-messages.js";
    api = await import(path) as typeof api;
  } else {
    const missing = (): never => { throw new Error("trimMessages implementation is absent"); };
    api = { trimMessages: missing, trimHistoryMiddleware: missing };
  }
});

const count = (messages: readonly Message[]): number => messages.length;
const user = (content: string): Message => ({ role: "user", content });
const assistant = (content: string): Message => ({ role: "assistant", content });
const call = (id: string): ToolCall => ({ id, name: "lookup", arguments: {} });
const tool = (id: string): Message => ({ role: "tool", toolCallId: id, content: `result ${id}` });
const system: Message = { role: "system", content: "Instructions" };
const history = [user("old"), assistant("old answer"), user("new"), assistant("new answer")];
const trim = (messages: readonly Message[], options: TrimMessagesOptions): Message[] => api.trimMessages(messages, options);

describe("trimMessages", () => {
  it("defaults to the last messages and accepts the exact budget boundary", () => {
    expect(trim(history, { maxTokens: 2, tokenCounter: count })).toEqual(history.slice(-2));
    expect(trim(history, { maxTokens: 4, tokenCounter: count })).toEqual(history);
  });

  it("keeps the first messages with strategy first", () => {
    expect(trim(history, { maxTokens: 2, strategy: "first", tokenCounter: count })).toEqual(history.slice(0, 2));
  });

  it.each(["first", "last"] as const)("pins one leading system inside the %s budget", (strategy) => {
    const input = [system, ...history];
    const body = strategy === "first" ? history.slice(0, 2) : history.slice(-2);
    expect(trim(input, { maxTokens: 3, strategy, tokenCounter: count })).toEqual([system, ...body]);
    expect(trim(input, { maxTokens: 1, strategy, tokenCounter: count })).toEqual([system]);
    expect(trim(input, { maxTokens: 0.5, strategy, tokenCounter: count })).toEqual([]);
  });

  it("treats system messages normally when includeSystem is false, without removing them", () => {
    expect(trim([system, ...history], { maxTokens: 2, includeSystem: false, tokenCounter: count })).toEqual(history.slice(-2));
    expect(trim([system, ...history], { maxTokens: 2, strategy: "first", includeSystem: false, tokenCounter: count })).toEqual([system, history[0]]);
  });

  it("does not pin later system messages or a leading developer message", () => {
    expect(trim([user("old"), system, ...history], { maxTokens: 1, tokenCounter: count })).toEqual(history.slice(-1));
    expect(trim([{ role: "developer", content: "old" }, ...history], { maxTokens: 1, tokenCounter: count })).toEqual(history.slice(-1));
  });

  it.each(["first", "last"] as const)("applies startOn after the pinned system for %s", (strategy) => {
    const input = [system, assistant("intro"), user("question"), assistant("answer"), user("latest")];
    const body = strategy === "first" ? input.slice(2, 4) : input.slice(-1);
    expect(trim(input, { maxTokens: 3, strategy, startOn: "user", tokenCounter: count })).toEqual([system, ...body]);
    expect(trim([system, assistant("only")], { maxTokens: 3, strategy, startOn: "user", tokenCounter: count })).toEqual([system]);
  });

  it("uses the repository estimator by default, including multimodal content and replayed reasoning", () => {
    const input: Message[] = [user("long ".repeat(50)), {
      role: "assistant", content: [{ type: "text", text: "checking" }, { type: "image", url: "https://example.test/image" },
        { type: "event", name: "status", payload: { state: "ready" } }],
      toolCalls: [{ ...call("a"), arguments: { query: "hello" }, providerMetadata: { chatCompletions: { reasoningContent: "reason ".repeat(20) } } }]
    }, tool("a")];
    const budget = estimateContextTokens(input.slice(1));
    expect(trim(input, { maxTokens: budget })).toEqual(input.slice(1));
    expect(trim(input, { maxTokens: budget - 1 })).toEqual([]);
  });

  it("counts replayed OpenRouter reasoning_details like the repository estimator", () => {
    const details = [{ type: "reasoning.encrypted", data: "ENCRYPTED ".repeat(40) }];
    const input: Message[] = [user("long ".repeat(50)), {
      role: "assistant", content: "checking",
      toolCalls: [{ ...call("a"), providerMetadata: { chatCompletions: { reasoningDetails: details } } }]
    }, tool("a")];
    const budget = estimateContextTokens(input.slice(1));
    expect(trim(input, { maxTokens: budget })).toEqual(input.slice(1));
    expect(trim(input, { maxTokens: budget - 1 })).toEqual([]);
  });

  it("counts a replayed `reasoning` string like the repository estimator, and carries it unedited", () => {
    const reasoning = "reason ".repeat(60);
    const input: Message[] = [user("long ".repeat(50)), {
      role: "assistant", content: "checking",
      toolCalls: [{ ...call("a"), providerMetadata: { chatCompletions: { reasoning } } }]
    }, tool("a")];
    const budget = estimateContextTokens(input.slice(1));
    expect(trim(input, { maxTokens: budget })).toEqual(input.slice(1));
    expect(trim(input, { maxTokens: budget - 1 })).toEqual([]);
  });

  it("keeps reasoning_details on the calls it returns, and adds no empty reasoningContent", () => {
    const details = [{ type: "reasoning.text", text: "step", signature: "sig" }];
    const input: Message[] = [user("question"), {
      role: "assistant", content: "",
      toolCalls: [{ ...call("a"), providerMetadata: { chatCompletions: { reasoningDetails: details } } }]
    }, tool("a")];
    const kept = trim(input, { maxTokens: 10_000 });
    expect(kept).toEqual(input);
    expect(JSON.stringify(kept)).not.toContain("reasoningContent");
  });

  it("counts whole candidates rather than assuming an additive token counter", () => {
    const counter = (messages: readonly Message[]): number => messages.length === 3 ? 2 : messages.length;
    expect(trim(history, { maxTokens: 2, tokenCounter: counter })).toEqual(history.slice(-3));
  });

  it.each(["first", "last"] as const)("checks full %s candidates before an oversized pinned-system fallback", (strategy) => {
    const input = [system, user("question")];
    const counter = (messages: readonly Message[]): number => messages.length === 0 ? 0 : messages.length === 1 ? 10 : 4;
    expect(trim(input, { maxTokens: 5, strategy, tokenCounter: counter })).toEqual(input);
    expect(trim([system], { maxTokens: 5, strategy, tokenCounter: counter })).toEqual([]);
  });

  it("does not skip an oversized edge message to fill the budget with interior messages", () => {
    const input = [user("large"), user("x"), user("large")];
    const counter = (messages: readonly Message[]): number => messages.reduce((sum, message) => sum + String(message.content).length, 0);
    for (const strategy of ["first", "last"] as const) {
      expect(trim(input, { maxTokens: 2, strategy, tokenCounter: counter })).toEqual([]);
    }
  });

  it("returns a fresh array without changing frozen messages, parts, or calls", () => {
    const pair: Message[] = [Object.freeze({ role: "assistant", content: "", toolCalls: Object.freeze([Object.freeze(call("a"))]) as unknown as ToolCall[] }), Object.freeze(tool("a"))];
    const input = Object.freeze([Object.freeze(system), ...pair]);
    const result = trim(input, { maxTokens: 100, tokenCounter: count });
    expect(result).toEqual(input);
    expect(result).not.toBe(input);
    expect(result[1]).toBe(input[1]);
    result.pop();
    expect(input).toHaveLength(3);
    const empty = Object.freeze([]) as readonly Message[];
    expect(trim(empty, { maxTokens: 1 })).toEqual([]);
    expect(trim(empty, { maxTokens: 1 })).not.toBe(empty);
  });

  const group: Message[] = [
    { role: "assistant", content: "", toolCalls: [call("a"), call("b")] },
    tool("a"), user("intervening"), { role: "tool", name: "b", content: "legacy result id" }, tool("a")
  ];
  it.each(["first", "last"] as const)("keeps or drops ALL nonadjacent multi-call results as a %s unit", (strategy) => {
    const input = [user("before"), ...group, user("after")];
    const edge = strategy === "first" ? input.slice(0, 1) : input.slice(-1);
    expect(trim(input, { maxTokens: 5, strategy, tokenCounter: count })).toEqual(edge);
    expect(trim(input, { maxTokens: 6, strategy, tokenCounter: count })).toEqual(strategy === "first" ? input.slice(0, 6) : input.slice(1));
  });

  it("never starts inside a tool span to satisfy startOn", () => {
    expect(trim([...group, user("after")], { maxTokens: 10, startOn: "user", tokenCounter: count })).toEqual([user("after")]);
    expect(trim(group, { maxTokens: 10, startOn: "tool", tokenCounter: count })).toEqual([]);
  });

  it.each(["first", "last"] as const)("merges overlapping tool spans for %s", (strategy) => {
    const input: Message[] = [{ role: "assistant", content: "", toolCalls: [call("a")] },
      { role: "assistant", content: "", toolCalls: [call("b")] }, tool("a"), tool("b")];
    expect(trim(input, { maxTokens: 3, strategy, tokenCounter: count })).toEqual([]);
    expect(trim(input, { maxTokens: 4, strategy, tokenCounter: count })).toEqual(input);
  });

  it("drops orphan results and incomplete groups even under budget", () => {
    const input: Message[] = [tool("orphan"), user("before"),
      { role: "assistant", content: "", toolCalls: [call("a"), call("missing")] }, tool("a"), user("after")];
    expect(trim(input, { maxTokens: 100, tokenCounter: count })).toEqual([user("before"), user("after")]);
  });

  it("drops overlapping unresolved duplicate call ids and results before their call", () => {
    const input: Message[] = [tool("early"), { role: "assistant", content: "", toolCalls: [call("early")] },
      { role: "assistant", content: "", toolCalls: [call("duplicate")] },
      { role: "assistant", content: "", toolCalls: [call("duplicate")] }, tool("duplicate"), user("safe")];
    expect(trim(input, { maxTokens: 100, tokenCounter: count })).toEqual([user("safe")]);
  });

  describe.each(["first", "last"] as const)("reused call ids with strategy %s", (strategy) => {
    it.each([1, 2, 3, 4, 5])("keeps completed exchanges independent at budget %s", (maxTokens) => {
      const input: Message[] = [
        { role: "assistant", content: "first call", toolCalls: [call("a")] },
        { role: "tool", toolCallId: "a", content: "first result" },
        user("next"),
        { role: "assistant", content: "second call", toolCalls: [call("a")] },
        { role: "tool", toolCallId: "a", content: "second result" }
      ];
      const expected = maxTokens === 5 ? input : maxTokens === 1 ? []
        : strategy === "first" ? input.slice(0, maxTokens === 2 ? 2 : 3)
          : input.slice(maxTokens === 2 ? 3 : 2);
      expect(trim(input, { maxTokens, strategy, tokenCounter: count })).toEqual(expected);
    });

    it("drops duplicate ids declared by the same assistant", () => {
      const input: Message[] = [user("before"),
        { role: "assistant", content: "", toolCalls: [call("a"), call("a")] },
        tool("a"), user("after")];
      expect(trim(input, { maxTokens: 100, strategy, tokenCounter: count })).toEqual([input[0], input[3]]);
    });

    it("drops reuse of an unresolved id in an earlier multi-call exchange", () => {
      const input: Message[] = [user("before"),
        { role: "assistant", content: "", toolCalls: [call("a"), call("b")] },
        { role: "assistant", content: "", toolCalls: [call("a")] },
        tool("a"), tool("b"), user("after")];
      expect(trim(input, { maxTokens: 100, strategy, tokenCounter: count })).toEqual([input[0], input[5]]);
    });

    it("allows reuse of a resolved id while a sibling call remains unresolved, merging overlapping spans", () => {
      const input: Message[] = [
        { role: "assistant", content: "", toolCalls: [call("a"), call("b")] },
        tool("a"), { role: "assistant", content: "", toolCalls: [call("a")] }, tool("a"), tool("b")
      ];
      expect(trim(input, { maxTokens: 5, strategy, tokenCounter: count })).toEqual(input);
      expect(trim(input, { maxTokens: 4, strategy, tokenCounter: count })).toEqual([]);
    });
  });

  it("uses toolCallId before legacy name, never the tool's callable name", () => {
    const input: Message[] = [{ role: "assistant", content: "", toolCalls: [call("a")] },
      { role: "tool", toolCallId: "wrong", name: "a", content: "not a's result" }, user("safe")];
    expect(trim(input, { maxTokens: 100, tokenCounter: count })).toEqual([user("safe")]);
  });

  it.each([0, -1, NaN, Infinity, -Infinity, "10", undefined, null])("rejects invalid maxTokens %s", (maxTokens) => {
    expect(() => trim([], { maxTokens } as TrimMessagesOptions)).toThrow(/maxTokens/);
    expect(() => api.trimHistoryMiddleware({ maxTokens } as TrimMessagesOptions)).toThrow(/maxTokens/);
  });

  it.each([{ strategy: "middle" }, { strategy: null }, { includeSystem: "yes" }, { startOn: "human" }, { tokenCounter: 42 }])("rejects invalid option %j", (invalid) => {
    expect(() => trim(history, { maxTokens: 2, ...invalid } as TrimMessagesOptions)).toThrow();
  });

  it.each(["role", "content"] as const)("rejects inherited required message %s without invoking it", (key) => {
    const message = user("x".repeat(40000));
    Reflect.deleteProperty(message, key);
    Object.setPrototypeOf(message, Object.defineProperty({}, key, {
      get() { throw new Error("inherited getter must not run"); }
    }));
    expect(() => trim([message], { maxTokens: 4 })).toThrow(/own role and content/);
  });

  describe.each([false, true])("sparse arrays with inherited getters: %s", (getter) => {
    function withInheritedIndex<T>(array: T[], value: T, check: () => void): void {
      const prototype = Object.getPrototypeOf(array);
      const inherited = Object.create(prototype) as object;
      Object.defineProperty(inherited, "0", getter
        ? { get() { throw new Error("inherited index must not be read"); } }
        : { value });
      try {
        Object.setPrototypeOf(array, inherited);
        check();
      } finally {
        Object.setPrototypeOf(array, prototype);
      }
    }

    it.each(["first", "last"] as const)("rejects sparse messages for %s", (strategy) => {
      const messages = new Array<Message>(2);
      messages[1] = user("real");
      withInheritedIndex(messages, user("injected"), () => {
        expect(() => trim(messages, { maxTokens: 2, strategy, tokenCounter: count })).toThrow(TypeError);
      });
    });

    it("rejects sparse toolCalls", () => {
      const calls = new Array<ToolCall>(1);
      withInheritedIndex(calls, call("a"), () => {
        const messages: Message[] = [{ role: "assistant", content: "", toolCalls: calls }, tool("a")];
        expect(() => trim(messages, { maxTokens: 2, tokenCounter: count })).toThrow(TypeError);
      });
    });

    it.each([undefined, count])("rejects sparse content parts with counter %s", (tokenCounter) => {
      const parts = new Array<{ type: "text"; text: string }>(1);
      withInheritedIndex(parts, { type: "text", text: "injected" }, () => {
        expect(() => trim([{ role: "user", content: parts }], { maxTokens: 100, tokenCounter })).toThrow(TypeError);
      });
    });
  });

  it("does not accept an inherited required maxTokens budget", () => {
    const options = Object.create({ maxTokens: 2 }) as TrimMessagesOptions;
    expect(() => trim(history, options)).toThrow(/maxTokens/);
    expect(() => api.trimHistoryMiddleware(options)).toThrow(/maxTokens/);
  });

  it("ignores an inherited strategy and keeps the default suffix", () => {
    const options = Object.assign(Object.create({ strategy: "first" }), { maxTokens: 2, tokenCounter: count }) as TrimMessagesOptions;
    expect(trim(history, options)).toEqual(history.slice(-2));
  });

  it("ignores inherited includeSystem and still pins the leading system", () => {
    const options = Object.assign(Object.create({ includeSystem: false }), { maxTokens: 2, tokenCounter: count }) as TrimMessagesOptions;
    expect(trim([system, ...history], options)).toEqual([system, history.at(-1)]);
  });

  it("ignores an inherited tokenCounter and uses the default estimator", () => {
    const input = [user("old ".repeat(100)), user("new")];
    const options = Object.assign(Object.create({ tokenCounter: () => 0 }), {
      maxTokens: estimateContextTokens(input.slice(-1))
    }) as TrimMessagesOptions;
    expect(trim(input, options)).toEqual(input.slice(-1));
  });

  it("ignores inherited startOn when choosing the retained body", () => {
    const options = Object.assign(Object.create({ startOn: "user" }), { maxTokens: 1, tokenCounter: count }) as TrimMessagesOptions;
    expect(trim(history, options)).toEqual(history.slice(-1));
  });

  it("does not accept Object.prototype.maxTokens as a required budget", () => {
    const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, "maxTokens");
    try {
      Object.defineProperty(Object.prototype, "maxTokens", { configurable: true, value: 100 });
      const options = { tokenCounter: count } as TrimMessagesOptions;
      expect(() => trim(history, options)).toThrow(/maxTokens/);
      expect(() => api.trimHistoryMiddleware(options)).toThrow(/maxTokens/);
    } finally {
      if (descriptor) Object.defineProperty(Object.prototype, "maxTokens", descriptor);
      else Reflect.deleteProperty(Object.prototype, "maxTokens");
    }
  });

  it.each([-1, NaN, Infinity])("rejects invalid counter result %s", (value) => {
    expect(() => trim(history, { maxTokens: 2, tokenCounter: () => value })).toThrow(/tokenCounter/);
  });

  it("ignores Object.prototype option, message, part, call, and reasoning fields", () => {
    const keys = ["strategy", "includeSystem", "startOn", "tokenCounter", "toolCalls", "toolCallId", "name", "url", "providerMetadata", "chatCompletions", "reasoningContent", "reasoningDetails", "toJSON"];
    const descriptors = keys.map((key) => Object.getOwnPropertyDescriptor(Object.prototype, key));
    const input: Message[] = [user("old ".repeat(100)), { role: "assistant", content: [{ type: "image" }], toolCalls: [call("a")] }, tool("a")];
    const budget = estimateContextTokens(input.slice(1));
    let result: Message[] = [];
    let plain: Message[] = [];
    try {
      for (const key of keys) Object.defineProperty(Object.prototype, key, { configurable: true, get() { throw new Error(`inherited ${key}`); } });
      result = trim(input, { maxTokens: budget });
      plain = trim(history, { maxTokens: 2, tokenCounter: count });
    } finally {
      keys.forEach((key, index) => {
        const descriptor = descriptors[index];
        if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
        else Reflect.deleteProperty(Object.prototype, key);
      });
    }
    expect(result).toEqual(input.slice(1));
    expect(plain).toEqual(history.slice(-2));
  });
});

describe("trimHistoryMiddleware", () => {
  it.each([true, false])("preserves own history getters, enumerable: %s", async (enumerable) => {
    let reads = 0;
    const request = {
      agent: { id: "trim-agent", name: "Trim agent", instructions: "Help.", model: "trim-model" },
      tools: [], modalities: ["text"]
    } as unknown as ModelRequest;
    Object.defineProperty(request, "messages", { enumerable, get() { reads++; return history; } });
    const middleware = api.trimHistoryMiddleware({ maxTokens: 100, tokenCounter: count });
    const copy = await middleware.beforeModel!(request, {} as RuntimeMiddlewareContext) as ModelRequest;
    expect(copy.messages).toEqual(history);
    expect(copy.messages).not.toBe(history);
    expect(reads).toBe(1);
  });

  it.each([true, false])("copies only own request fields with own messages present: %s", async (hasOwnMessages) => {
    const inherited = { messages: history, temperature: 99, maxOutputTokens: 999, inheritedRequestMarker: "ignore" };
    const own = {
      agent: { id: "trim-agent", name: "Trim agent", instructions: "Help.", model: "trim-model" },
      tools: [], modalities: ["text"], metadata: { fixture: "own" }
    };
    const request = Object.assign(Object.create(inherited), own, hasOwnMessages ? { messages: history } : {}) as ModelRequest;
    const middleware = api.trimHistoryMiddleware({ maxTokens: 2, tokenCounter: count });
    const result = await middleware.beforeModel!(request, {} as RuntimeMiddlewareContext);
    expect(result).toBeDefined();
    const copy = result as ModelRequest;
    expect(copy).not.toBe(request);
    expect(copy).toEqual({ ...own, messages: hasOwnMessages ? history.slice(-2) : [] });
    expect(copy.agent).toBe(request.agent);
    expect(copy.tools).toBe(request.tools);
    expect(copy.metadata).toBe(request.metadata);
    for (const key of ["temperature", "maxOutputTokens", "inheritedRequestMarker"]) {
      expect(Object.hasOwn(copy, key)).toBe(false);
      expect(key in copy).toBe(false);
      expect(Reflect.get(copy, key)).toBeUndefined();
    }
    expect(request.messages).toBe(history);
  });

  it("does not expose Object.prototype request fields through its returned copy", async () => {
    const request: ModelRequest = {
      agent: { id: "trim-agent", name: "Trim agent", instructions: "Help.", model: "trim-model" },
      messages: history, tools: [], modalities: ["text"]
    };
    const middleware = api.trimHistoryMiddleware({ maxTokens: 2, tokenCounter: count });
    const keys = ["temperature", "maxOutputTokens", "inheritedRequestMarker"];
    const descriptors = keys.map((key) => Object.getOwnPropertyDescriptor(Object.prototype, key));
    let result: ModelRequest | undefined;
    let observed: { own: boolean; present: boolean; value: unknown }[] = [];
    try {
      for (const key of keys) Object.defineProperty(Object.prototype, key, { configurable: true, value: 999 });
      result = await middleware.beforeModel!(request, {} as RuntimeMiddlewareContext) as ModelRequest;
      observed = keys.map((key) => ({ own: Object.hasOwn(result!, key), present: key in result!, value: Reflect.get(result!, key) }));
    } finally {
      keys.forEach((key, index) => {
        const descriptor = descriptors[index];
        if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
        else Reflect.deleteProperty(Object.prototype, key);
      });
    }
    expect(result).not.toBe(request);
    expect(result).toEqual({ ...request, messages: history.slice(-2) });
    expect(observed).toEqual(keys.map(() => ({ own: false, present: false, value: undefined })));
  });

  it("trims each scripted runtime request, not history or the stored tool-loop transcript", async () => {
    const seen: ModelRequest[] = [];
    const before: ModelRequest[] = [];
    const provider: ModelProvider = {
      id: "trim-model", supports: ["text"],
      async generate(request) {
        seen.push(structuredClone(request));
        return seen.length === 1 ? { content: "", toolCalls: [call("runtime-call")] } : { content: "Done." };
      }
    };
    const agent: AgentSpec = { id: "trim-agent", name: "Trim agent", instructions: "Help.", model: "trim-model", tools: ["lookup"], sandbox: { mode: "none" } };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider),
      tools: new ToolRegistry().register(defineTool({ name: "lookup", description: "Fixture", inputSchema: { type: "object", properties: {} }, async execute() { return "fixture"; } })),
      middleware: [{ name: "record", beforeModel(request) { before.push(structuredClone(request)); } },
        api.trimHistoryMiddleware({ maxTokens: 3, tokenCounter: count })]
    });
    const saved = structuredClone(history);
    const output = await runtime.run(agent, { input: "Latest.", history });
    expect(seen).toHaveLength(2);
    expect(seen[0]!.messages).toEqual([before[0]!.messages[0], ...before[0]!.messages.slice(-2)]);
    expect(seen[1]!.messages).toEqual([before[1]!.messages[0], ...before[1]!.messages.slice(-2)]);
    for (let index = 0; index < seen.length; index++) {
      expect(seen[index]).toEqual({ ...before[index], messages: seen[index]!.messages });
      expect(count(seen[index]!.messages)).toBeLessThanOrEqual(3);
    }
    expect(history).toEqual(saved);
    expect(output.messages.slice(1, 5)).toEqual(saved);
    expect(output.messages.some((message) => message.role === "tool" && message.toolCallId === "runtime-call")).toBe(true);
    expect(output.messages.at(-1)!.content).toBe("Done.");
  });
});

describe("trimMessages endOn", () => {
  const convo = [user("q1"), assistant("a1"), user("q2"), assistant("a2")];

  it("last: ignores every message after the last matching role before fitting the budget", () => {
    expect(trim(convo, { maxTokens: 2, endOn: "user", tokenCounter: count })).toEqual([convo[1], convo[2]]);
    expect(trim(convo, { maxTokens: 3, endOn: "user", tokenCounter: count })).toEqual(convo.slice(0, 3));
    expect(trim(convo, { maxTokens: 10, endOn: "user", tokenCounter: count })).toEqual(convo.slice(0, 3));
    expect(trim(convo, { maxTokens: 2, endOn: "assistant", tokenCounter: count })).toEqual(convo.slice(2));
  });

  it("first: keeps the longest fitting prefix that ends on a matching role", () => {
    expect(trim(convo, { maxTokens: 3, strategy: "first", endOn: "user", tokenCounter: count })).toEqual(convo.slice(0, 3));
    expect(trim(convo, { maxTokens: 2, strategy: "first", endOn: "user", tokenCounter: count })).toEqual(convo.slice(0, 1));
    expect(trim(convo, { maxTokens: 2, strategy: "first", endOn: "assistant", tokenCounter: count })).toEqual(convo.slice(0, 2));
    expect(trim(convo, { maxTokens: 10, strategy: "first", endOn: "user", tokenCounter: count })).toEqual(convo.slice(0, 3));
  });

  it.each(["first", "last"] as const)("accepts a role list for %s", (strategy) => {
    const input = [user("q1"), assistant("a1"), { role: "developer", content: "note" } as Message, user("q2")];
    expect(trim(input, { maxTokens: 10, strategy, endOn: ["assistant", "developer"], tokenCounter: count })).toEqual(input.slice(0, 3));
    expect(trim(input, { maxTokens: 10, strategy, endOn: ["assistant", "user"], tokenCounter: count })).toEqual(input);
  });

  it.each(["first", "last"] as const)("returns no body when no message ends on the role (%s)", (strategy) => {
    expect(trim([user("q"), user("r")], { maxTokens: 10, strategy, endOn: "assistant", tokenCounter: count })).toEqual([]);
    expect(trim([system, user("q")], { maxTokens: 10, strategy, endOn: "assistant", tokenCounter: count })).toEqual([system]);
    expect(trim([system, user("q")], { maxTokens: 0.5, strategy, endOn: "assistant", tokenCounter: count })).toEqual([]);
  });

  it.each(["first", "last"] as const)("exempts a pinned system from endOn for %s", (strategy) => {
    const input = [system, user("q"), assistant("a")];
    expect(trim(input, { maxTokens: 3, strategy, endOn: "assistant", tokenCounter: count })).toEqual(input);
    expect(trim(input, { maxTokens: 3, strategy, endOn: "user", tokenCounter: count })).toEqual([system, user("q")]);
  });

  it("combines with startOn", () => {
    const input = [assistant("intro"), user("q1"), assistant("a1"), user("q2"), assistant("a2")];
    expect(trim(input, { maxTokens: 10, startOn: "user", endOn: "assistant", tokenCounter: count })).toEqual(input.slice(1));
    expect(trim(input, { maxTokens: 3, startOn: "user", endOn: "user", tokenCounter: count })).toEqual(input.slice(1, 4));
    expect(trim(input, { maxTokens: 2, strategy: "first", startOn: "user", endOn: "assistant", tokenCounter: count })).toEqual(input.slice(1, 3));
  });

  it("treats a tool unit as ending on its last result, never inside it", () => {
    const withCall: Message = { role: "assistant", content: "", toolCalls: [call("c1")] };
    const input = [user("q1"), withCall, tool("c1"), user("q2")];
    expect(trim(input, { maxTokens: 10, endOn: "tool", tokenCounter: count })).toEqual(input.slice(0, 3));
    expect(trim(input, { maxTokens: 2, endOn: "tool", tokenCounter: count })).toEqual(input.slice(1, 3));
    expect(trim(input, { maxTokens: 1, endOn: "tool", tokenCounter: count })).toEqual([]);
    expect(trim(input, { maxTokens: 10, endOn: "assistant", tokenCounter: count })).toEqual([]);
    expect(trim(input, { maxTokens: 10, strategy: "first", endOn: "tool", tokenCounter: count })).toEqual(input.slice(0, 3));
    expect(trim(input, { maxTokens: 2, strategy: "first", endOn: "tool", tokenCounter: count })).toEqual([]);
  });

  it("still drops orphan results and incomplete calls before applying endOn", () => {
    const orphan = tool("missing");
    expect(trim([user("q"), orphan], { maxTokens: 10, endOn: "tool", tokenCounter: count })).toEqual([]);
  });

  it("rejects an invalid endOn with a TypeError that names the option", () => {
    for (const endOn of ["admin", 1, null, [], ["user", "admin"], [1], "User"]) {
      expect(() => trim(convo, { maxTokens: 2, endOn } as never)).toThrow(TypeError);
      expect(() => trim(convo, { maxTokens: 2, endOn } as never)).toThrow(/endOn/);
    }
  });

  it("does not read an inherited endOn", () => {
    const options = Object.create({ endOn: "user" }) as { maxTokens: number; tokenCounter: typeof count };
    Object.assign(options, { maxTokens: 2, tokenCounter: count });
    expect(trim(convo, options)).toEqual(convo.slice(-2));
  });

  it("applies in trimHistoryMiddleware and validates at construction", async () => {
    expect(() => api.trimHistoryMiddleware({ maxTokens: 2, endOn: "admin" } as never)).toThrow(/endOn/);
    const request = {
      agent: { id: "trim-agent", name: "Trim agent", instructions: "Help.", model: "trim-model" },
      tools: [], modalities: ["text"], messages: convo
    } as unknown as ModelRequest;
    const middleware = api.trimHistoryMiddleware({ maxTokens: 2, endOn: "user", tokenCounter: count });
    const copy = await middleware.beforeModel!(request, {} as RuntimeMiddlewareContext) as ModelRequest;
    expect(copy.messages).toEqual([convo[1], convo[2]]);
  });
});

describe("trimMessages allowPartial", () => {
  const chars = (messages: readonly Message[]): number => messages.reduce((sum, message) => sum + (typeof message.content === "string"
    ? message.content.length
    : message.content.reduce((inner, part) => inner + (part.type === "text" ? part.text.length : 0), 0)), 0);
  const lines = "l1\nl2\nl3\nl4";

  it("last: keeps the tail of a message that does not fit, split on lines by default", () => {
    expect(trim([user(lines)], { maxTokens: 5, allowPartial: true, tokenCounter: chars })).toEqual([user("l3\nl4")]);
    expect(trim([user(lines)], { maxTokens: 4, allowPartial: true, tokenCounter: chars })).toEqual([user("l4")]);
    expect(trim([user(lines)], { maxTokens: 8, allowPartial: true, tokenCounter: chars })).toEqual([user("l2\nl3\nl4")]);
    expect(trim([user(lines)], { maxTokens: 11, allowPartial: true, tokenCounter: chars })).toEqual([user(lines)]);
  });

  it("first: keeps the head of a message that does not fit", () => {
    expect(trim([user(lines)], { maxTokens: 6, strategy: "first", allowPartial: true, tokenCounter: chars })).toEqual([user("l1\nl2\n")]);
    expect(trim([user(lines)], { maxTokens: 3, strategy: "first", allowPartial: true, tokenCounter: chars })).toEqual([user("l1\n")]);
    expect(trim([user(lines)], { maxTokens: 11, strategy: "first", allowPartial: true, tokenCounter: chars })).toEqual([user(lines)]);
  });

  it("without allowPartial a message that does not fit is dropped, as before", () => {
    expect(trim([user(lines)], { maxTokens: 5, tokenCounter: chars })).toEqual([]);
    expect(trim([user(lines)], { maxTokens: 5, allowPartial: false, tokenCounter: chars })).toEqual([]);
  });

  it("last: fills the rest of the budget from the message just before the kept window", () => {
    const input = [user("l1\nl2"), assistant("xy"), user("small")];
    expect(trim(input, { maxTokens: 9, allowPartial: true, tokenCounter: chars })).toEqual([user("l2"), assistant("xy"), user("small")]);
    expect(trim(input, { maxTokens: 7, allowPartial: true, tokenCounter: chars })).toEqual([assistant("xy"), user("small")]);
  });

  it("first: fills the rest of the budget from the message just after the kept prefix", () => {
    const input = [user("small"), assistant("xy"), user("l1\nl2")];
    expect(trim(input, { maxTokens: 10, strategy: "first", allowPartial: true, tokenCounter: chars })).toEqual([user("small"), assistant("xy"), user("l1\n")]);
    expect(trim(input, { maxTokens: 9, strategy: "first", allowPartial: true, tokenCounter: chars })).toEqual([user("small"), assistant("xy")]);
  });

  it("stops at the first message that does not fit, rather than skipping to an earlier one", () => {
    const input = [user("a"), assistant("b"), user("l1\nl2\nl3")];
    expect(trim(input, { maxTokens: 7, allowPartial: true, tokenCounter: chars })).toEqual([user("l2\nl3")]);
  });

  it("uses a custom textSplitter, joining the chunks with no separator", () => {
    const seen: string[] = [];
    const textSplitter = (text: string): string[] => { seen.push(text); return [...text]; };
    expect(trim([user("abcdefgh")], { maxTokens: 4, allowPartial: true, textSplitter, tokenCounter: chars })).toEqual([user("efgh")]);
    expect(trim([user("abcdefgh")], { maxTokens: 3, strategy: "first", allowPartial: true, textSplitter, tokenCounter: chars })).toEqual([user("abc")]);
    expect(seen).toEqual(["abcdefgh", "abcdefgh"]);
    expect(trim([user("abcdefgh")], { maxTokens: 4, allowPartial: true, textSplitter: (text) => text.split(/(?<=\. )/u), tokenCounter: chars })).toEqual([]);
  });

  it("returns the whole-sentence tail with a sentence splitter", () => {
    const textSplitter = (text: string): string[] => text.split(/(?<=\. )/u);
    const input = [user("One two. Three four. Five six.")];
    expect(trim(input, { maxTokens: 12, allowPartial: true, textSplitter, tokenCounter: chars })).toEqual([user("Five six.")]);
    expect(trim(input, { maxTokens: 22, allowPartial: true, textSplitter, tokenCounter: chars })).toEqual([user("Three four. Five six.")]);
  });

  it("drops a message that cannot be split into at least two pieces", () => {
    expect(trim([user("no newline here")], { maxTokens: 5, allowPartial: true, tokenCounter: chars })).toEqual([]);
    expect(trim([user("one\ntwo")], { maxTokens: 2, allowPartial: true, tokenCounter: chars })).toEqual([]);
  });

  it("keeps the other fields of the split message and leaves the input untouched", () => {
    const original: Message = Object.freeze({ role: "user", id: "m1", name: "alice", content: lines });
    const input = Object.freeze([original]);
    const result = trim(input, { maxTokens: 5, allowPartial: true, tokenCounter: chars });
    expect(result).toEqual([{ role: "user", id: "m1", name: "alice", content: "l3\nl4" }]);
    expect(result[0]).not.toBe(original);
    expect(original.content).toBe(lines);
  });

  it("never splits a tool exchange or an assistant message that issued calls", () => {
    const issuing: Message = { role: "assistant", content: lines, toolCalls: [call("c1")] };
    const unit = [issuing, { role: "tool", toolCallId: "c1", content: lines } as Message];
    expect(trim(unit, { maxTokens: 10, allowPartial: true, tokenCounter: chars })).toEqual([]);
    expect(trim(unit, { maxTokens: 10, strategy: "first", allowPartial: true, tokenCounter: chars })).toEqual([]);
    expect(trim([user("q"), ...unit], { maxTokens: 30, allowPartial: true, tokenCounter: chars })).toEqual([user("q"), ...unit]);
  });

  it("only splits a message whose role can start (last) or end (first) the window", () => {
    expect(trim([assistant(lines)], { maxTokens: 5, startOn: "user", allowPartial: true, tokenCounter: chars })).toEqual([]);
    expect(trim([user(lines)], { maxTokens: 5, startOn: "user", allowPartial: true, tokenCounter: chars })).toEqual([user("l3\nl4")]);
    expect(trim([assistant(lines)], { maxTokens: 5, strategy: "first", endOn: "user", allowPartial: true, tokenCounter: chars })).toEqual([]);
    expect(trim([user(lines)], { maxTokens: 6, strategy: "first", endOn: "user", allowPartial: true, tokenCounter: chars })).toEqual([user("l1\nl2\n")]);
    expect(trim([user("q"), assistant(lines)], { maxTokens: 6, endOn: "assistant", allowPartial: true, tokenCounter: chars })).toEqual([assistant("l3\nl4")]);
  });

  it("keeps a pinned system and charges it to the budget", () => {
    expect(trim([system, user(lines)], { maxTokens: 17, allowPartial: true, tokenCounter: chars })).toEqual([system, user("l3\nl4")]);
    expect(trim([system, user(lines)], { maxTokens: 12, allowPartial: true, tokenCounter: chars })).toEqual([system]);
  });

  it("content parts: keeps whole parts from the edge, then splits a single text part", () => {
    const parts = (...texts: string[]): Message => ({ role: "user", content: texts.map((text) => ({ type: "text" as const, text })) });
    expect(trim([parts("one", "two", "three")], { maxTokens: 8, allowPartial: true, tokenCounter: chars })).toEqual([parts("two", "three")]);
    expect(trim([parts("one", "two", "three")], { maxTokens: 8, strategy: "first", allowPartial: true, tokenCounter: chars })).toEqual([parts("one", "two")]);
    expect(trim([parts(lines)], { maxTokens: 5, allowPartial: true, tokenCounter: chars })).toEqual([parts("l3\nl4")]);
    expect(trim([parts("l1\nl2", "l3\nl4")], { maxTokens: 5, allowPartial: true, tokenCounter: chars })).toEqual([parts("l3\nl4")]);
    expect(trim([parts("l1\nl2", "l3\nl4")], { maxTokens: 4, allowPartial: true, tokenCounter: chars })).toEqual([parts("l4")]);
    const image: Message = { role: "user", content: [{ type: "image", url: "https://example.test/a.png" }, { type: "text", text: "caption" }] };
    const weighted = (messages: readonly Message[]): number => chars(messages) + 10 * messages.flatMap((m) => typeof m.content === "string" ? [] : m.content).filter((part) => part.type === "image").length;
    expect(weighted([image])).toBe(17);
    expect(trim([image], { maxTokens: 9, allowPartial: true, tokenCounter: weighted })).toEqual([{ role: "user", content: [{ type: "text", text: "caption" }] }]);
    expect(trim([image], { maxTokens: 3, allowPartial: true, tokenCounter: weighted })).toEqual([]);
  });

  it("returns a result that fits the budget for the default estimator", () => {
    const long = Array.from({ length: 40 }, (_, i) => `line ${i} of a long message`).join("\n");
    const result = trim([user(long)], { maxTokens: 60, allowPartial: true });
    expect(result).toHaveLength(1);
    expect(estimateContextTokens(result)).toBeLessThanOrEqual(60);
    expect(long.endsWith(result[0]!.content as string)).toBe(true);
    expect((result[0]!.content as string).length).toBeGreaterThan(0);
    const head = trim([user(long)], { maxTokens: 60, strategy: "first", allowPartial: true });
    expect(head).toHaveLength(1);
    expect(estimateContextTokens(head)).toBeLessThanOrEqual(60);
    expect(long.startsWith(head[0]!.content as string)).toBe(true);
    expect((head[0]!.content as string).length).toBeGreaterThan(0);
    expect((head[0]!.content as string).length).toBeLessThan(long.length);
  });

  it("always returns a partial that fits, even when the counter is not monotone", () => {
    const wobble = (messages: readonly Message[]): number => messages.reduce((sum, m) => sum + (m.content as string).length % 7 + (m.content as string).length / 100, 0);
    const long = Array.from({ length: 50 }, (_, i) => `row${i}`).join("\n");
    const maxTokens = 4;
    expect(wobble([user(long)])).toBeGreaterThan(maxTokens);
    const result = trim([user(long)], { maxTokens, allowPartial: true, tokenCounter: wobble });
    expect(result).toHaveLength(1);
    const content = result[0]!.content as string;
    expect(content.length).toBeGreaterThan(0);
    expect(content.length).toBeLessThan(long.length);
    expect(long.endsWith(content)).toBe(true);
    expect(wobble(result)).toBeLessThanOrEqual(maxTokens);
  });

  it("last with startOn: cuts the nearest earlier message that can start the window, not only the adjacent one", () => {
    const long = user("l1\nl2\nl3\nl4\n");
    expect(trim([long, assistant("ok")], { maxTokens: 8, startOn: "user", allowPartial: true, tokenCounter: chars })).toEqual([user("l3\nl4\n"), assistant("ok")]);
    expect(trim([long, assistant("ok"), user("zz")], { maxTokens: 8, startOn: "user", allowPartial: true, tokenCounter: chars })).toEqual([user("l4\n"), assistant("ok"), user("zz")]);
    expect(trim([long, assistant("ok")], { maxTokens: 8, allowPartial: true, tokenCounter: chars })).toEqual([user("l3\nl4\n"), assistant("ok")]);
    expect(trim([long, assistant("ok")], { maxTokens: 2, startOn: "user", allowPartial: true, tokenCounter: chars })).toEqual([]);
  });

  it("first with endOn and allowPartial falls back to the longest prefix that ends on the role", () => {
    const input = [user("q1"), assistant("a1"), assistant("a2")];
    expect(trim(input, { maxTokens: 2, strategy: "first", endOn: "user", allowPartial: true, tokenCounter: count })).toEqual([input[0]]);
    expect(trim(input, { maxTokens: 4, strategy: "first", endOn: "user", allowPartial: true, tokenCounter: chars })).toEqual([input[0]]);
  });

  it("first keeps the pinned system when it adds the partial piece", () => {
    expect(trim([system, user(lines)], { maxTokens: 18, strategy: "first", allowPartial: true, tokenCounter: chars })).toEqual([system, user("l1\nl2\n")]);
    expect(trim([system, user("ab"), user(lines)], { maxTokens: 18, strategy: "first", allowPartial: true, tokenCounter: chars })).toEqual([system, user("ab"), user("l1\n")]);
  });

  it("first cuts the head text part of a multi-part message", () => {
    const parts = (...texts: string[]): Message => ({ role: "user", content: texts.map((text) => ({ type: "text" as const, text })) });
    expect(trim([parts("l1\nl2", "l3\nl4")], { maxTokens: 3, strategy: "first", allowPartial: true, tokenCounter: chars })).toEqual([parts("l1\n")]);
  });

  it("skips empty pieces from a splitter", () => {
    expect(trim([user("x abc ")], { maxTokens: 4, allowPartial: true, textSplitter: () => ["x", "abc", ""], tokenCounter: chars })).toEqual([user("abc")]);
    expect(trim([user("x abc ")], { maxTokens: 4, strategy: "first", allowPartial: true, textSplitter: () => ["", "abc", "x"], tokenCounter: chars })).toEqual([user("abc")]);
  });

  it("validates allowPartial and textSplitter with TypeErrors that name the option", () => {
    for (const allowPartial of ["yes", 1, null]) {
      expect(() => trim([user("q")], { maxTokens: 5, allowPartial } as never)).toThrow(/allowPartial/);
    }
    for (const textSplitter of ["lines", 1, null, {}]) {
      expect(() => trim([user("q")], { maxTokens: 5, allowPartial: true, textSplitter } as never)).toThrow(/textSplitter/);
    }
    for (const bad of [undefined, "abc", [1], [["a"]], null]) {
      expect(() => trim([user(lines)], { maxTokens: 5, allowPartial: true, textSplitter: () => bad as never, tokenCounter: chars })).toThrow(/textSplitter/);
    }
    expect(() => trim([user(lines)], { maxTokens: 5, allowPartial: true, textSplitter: () => { throw new Error("splitter failed"); }, tokenCounter: chars })).toThrow("splitter failed");
  });

  it("ignores a textSplitter when allowPartial is off, and does not read inherited options", () => {
    let calls = 0;
    const textSplitter = (text: string): string[] => { calls++; return [text]; };
    expect(trim([user(lines)], { maxTokens: 5, textSplitter, tokenCounter: chars })).toEqual([]);
    expect(calls).toBe(0);
    const inherited = Object.assign(Object.create({ allowPartial: true }) as object, { maxTokens: 5, tokenCounter: chars }) as TrimMessagesOptions;
    expect(trim([user(lines)], inherited)).toEqual([]);
  });

  it("applies in trimHistoryMiddleware and validates at construction", async () => {
    expect(() => api.trimHistoryMiddleware({ maxTokens: 2, allowPartial: "yes" } as never)).toThrow(/allowPartial/);
    const request = {
      agent: { id: "trim-agent", name: "Trim agent", instructions: "Help.", model: "trim-model" },
      tools: [], modalities: ["text"], messages: [user(lines)]
    } as unknown as ModelRequest;
    const middleware = api.trimHistoryMiddleware({ maxTokens: 5, allowPartial: true, tokenCounter: chars });
    const copy = await middleware.beforeModel!(request, {} as RuntimeMiddlewareContext) as ModelRequest;
    expect(copy.messages).toEqual([user("l3\nl4")]);
  });
});
