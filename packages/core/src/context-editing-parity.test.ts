import { describe, expect, it } from "vitest";
import { estimateMessageTokens } from "./context-budget.js";
import type { RuntimeMiddleware, RuntimeMiddlewareContext } from "./runtime-middleware.js";
import type { AgentSpec, Message, ModelRequest } from "./types.js";

type Options = {
  triggerTokens: number;
  keepLastResults?: number;
  excludeTools?: readonly string[];
  placeholder?: string;
  clearAtLeastTokens?: number;
  clearToolInputs?: boolean;
};
type Factory = (options: Options) => RuntimeMiddleware;

// Resolve inside each test so a missing module fails each named assertion, not collection.
async function factory(): Promise<Factory> {
  const path = "./context-editing-middleware.js";
  const loaded = await import(path).catch(() => ({})) as { clearToolResultsMiddleware?: Factory };
  expect(loaded.clearToolResultsMiddleware).toBeTypeOf("function");
  return loaded.clearToolResultsMiddleware!;
}

const placeholder = "[cleared: tool result removed to save context]";
const agent: AgentSpec = {
  id: "context-edit-parity", name: "Context edit parity", model: "context-edit-model",
  instructions: "Help the caller.", tools: [], sandbox: { mode: "none" }
};
const context: RuntimeMiddlewareContext = {
  runId: "run", traceId: "trace", sessionId: "session", agent, turn: 0, state: new Map()
};
function history(): Message[] {
  return [
    { role: "system", content: "Keep these instructions." },
    { role: "user", content: "Find the answer." },
    { role: "assistant", content: "Looking up results.", toolCalls: [
      { id: "a", name: "lookup", arguments: { query: { term: "alpha" } }, providerMetadata: { signature: "sig-a" } },
      { id: "b", name: "protected", arguments: { query: "beta" } },
      { id: "c", name: "lookup", arguments: { query: "gamma" } },
      { id: "d", name: "lookup", arguments: { query: "delta" } },
      { id: "e", name: "lookup", arguments: { query: "epsilon" } }
    ] },
    { role: "tool", id: "message-a", toolCallId: "a", name: "lookup", content: "alpha ".repeat(200), metadata: { source: "fixture" } },
    { role: "user", content: "An intervening instruction is not a result." },
    { role: "tool", toolCallId: "b", content: "beta ".repeat(200) },
    { role: "tool", toolCallId: "c", name: "lookup", content: "gamma ".repeat(200) },
    { role: "tool", toolCallId: "d", name: "lookup", content: "delta ".repeat(200) },
    { role: "tool", toolCallId: "e", name: "lookup", content: "epsilon ".repeat(200) },
    { role: "assistant", content: "The results are ready." }
  ];
}
function request(messages = history()): ModelRequest {
  return { agent, messages, tools: [], modalities: ["text"], temperature: 0, toolChoice: "none" };
}
async function apply(middleware: RuntimeMiddleware, input: ModelRequest): Promise<ModelRequest> {
  expect(middleware.beforeModel).toBeTypeOf("function");
  return await middleware.beforeModel!(input, context) ?? input;
}
const results = (input: ModelRequest) => input.messages.filter((message) => message.role === "tool");
const contents = (input: ModelRequest) => results(input).map((message) => message.content);
const argumentsOf = (input: ModelRequest) => (input.messages[2]!.toolCalls ?? []).map((call) => call.arguments);
/** Estimated tokens reclaimed by replacing one result body with the placeholder. */
function reclaim(message: Message): number {
  return estimateMessageTokens(message) - estimateMessageTokens({ ...message, content: placeholder });
}
const original = history();
const body = (id: string) => original.find((message) => message.toolCallId === id)!.content;
const resultOf = (id: string) => original.find((message) => message.toolCallId === id)!;
/** Estimated tokens saved by emptying call "a"'s arguments on the original assistant message. */
function argumentSavingsOfA(): number {
  const assistant = original[2]!;
  const emptied: Message = { ...assistant, toolCalls: assistant.toolCalls!.map((call) => call.id === "a" ? { ...call, arguments: {} } : call) };
  return estimateMessageTokens(assistant) - estimateMessageTokens(emptied);
}

describe("clearToolResultsMiddleware context-editing parity", () => {
  it("clearAtLeastTokens stops clearing once enough tokens are reclaimed, oldest first", async () => {
    const make = await factory();
    const output = await apply(make({ triggerTokens: 0, keepLastResults: 0, clearAtLeastTokens: reclaim(resultOf("a")) + 1 }), request());
    // Before this option existed every older result was cleared; now clearing stops after the second.
    expect(contents(output)).toEqual([placeholder, placeholder, body("c"), body("d"), body("e")]);
  });

  it("clearAtLeastTokens reached exactly by one result stops after that result", async () => {
    const make = await factory();
    const input = request();
    const output = await apply(make({ triggerTokens: 0, keepLastResults: 0, clearAtLeastTokens: reclaim(resultOf("a")) }), input);
    expect(contents(output)).toEqual([placeholder, body("b"), body("c"), body("d"), body("e")]);
    input.messages.forEach((message, index) => {
      if (message.toolCallId !== "a") expect(output.messages[index]).toBe(message);
    });
  });

  it("clearAtLeastTokens still honours keepLastResults and excludeTools, and clears what is allowed when short", async () => {
    const make = await factory();
    const options = { triggerTokens: 0, keepLastResults: 1, excludeTools: ["protected"] };
    const enough = reclaim(resultOf("a")) + 1;
    const output = await apply(make({ ...options, clearAtLeastTokens: enough }), request());
    // The excluded result reclaims nothing, so the next eligible one is cleared; "d" is left intact.
    expect(contents(output)).toEqual([placeholder, body("b"), placeholder, body("d"), body("e")]);
    const short = await apply(make({ ...options, clearAtLeastTokens: 1_000_000 }), request());
    expect(contents(short)).toEqual([placeholder, body("b"), placeholder, placeholder, body("e")]);
  });

  it("unset or zero clearAtLeastTokens and false clearToolInputs behave exactly as before", async () => {
    // Control: this case describes today's behaviour and is expected to hold before and after the change.
    const make = await factory();
    const options = { triggerTokens: 0, keepLastResults: 1, excludeTools: ["protected"] };
    const input = request();
    const today = await apply(make(options), input);
    expect(contents(today)).toEqual([placeholder, body("b"), placeholder, placeholder, body("e")]);
    expect(argumentsOf(today)).toEqual(argumentsOf(input));
    expect(today.messages[2]).toBe(input.messages[2]);
    const explicit = await apply(make({ ...options, clearAtLeastTokens: 0, clearToolInputs: false }), input);
    expect(explicit).toEqual(today);
    input.messages.forEach((message, index) => {
      if (message.role !== "tool" || message.toolCallId === "b" || message.toolCallId === "e") {
        expect(explicit.messages[index]).toBe(message);
      }
    });
  });

  it("clearToolInputs empties only the cleared results' call arguments on a new assistant message", async () => {
    const make = await factory();
    const input = request();
    const before = structuredClone(input);
    const output = await apply(make({ triggerTokens: 0, keepLastResults: 1, excludeTools: ["protected"], clearToolInputs: true }), input);
    expect(input).toEqual(before);
    const calls = output.messages[2]!.toolCalls!;
    expect(output.messages[2]).not.toBe(input.messages[2]);
    expect(calls.map((call) => [call.id, call.name])).toEqual(input.messages[2]!.toolCalls!.map((call) => [call.id, call.name]));
    expect(calls.map((call) => call.arguments)).toEqual([{}, { query: "beta" }, {}, {}, { query: "epsilon" }]);
    // Kept and excluded calls are the same objects; provider data on a cleared call is carried over.
    expect(calls[1]).toBe(input.messages[2]!.toolCalls![1]);
    expect(calls[4]).toBe(input.messages[2]!.toolCalls![4]);
    expect(calls[0]!.providerMetadata).toEqual({ signature: "sig-a" });
    expect(output.messages[2]!.content).toBe(input.messages[2]!.content);
    expect({ ...output.messages[2], toolCalls: [] }).toEqual({ ...input.messages[2], toolCalls: [] });
    expect(contents(output)).toEqual([placeholder, body("b"), placeholder, placeholder, body("e")]);
    input.messages.forEach((message, index) => {
      if (index !== 2 && (message.role !== "tool" || message.toolCallId === "b" || message.toolCallId === "e")) {
        expect(output.messages[index]).toBe(message);
      }
    });
    // A legacy result that names its call id resolves the same originating call.
    const legacy = request([
      { role: "assistant", content: "", toolCalls: [
        { id: "x", name: "lookup", arguments: { query: "old" } },
        { id: "y", name: "lookup", arguments: { query: "new" } }
      ] },
      { role: "tool", name: "x", content: "old" },
      { role: "tool", name: "y", content: "new" }
    ]);
    const legacyOut = await apply(make({ triggerTokens: 0, keepLastResults: 1, clearToolInputs: true }), legacy);
    expect(legacyOut.messages[0]!.toolCalls!.map((call) => call.arguments)).toEqual([{}, { query: "new" }]);
  });

  it("clearToolInputs argument savings count toward clearAtLeastTokens", async () => {
    const make = await factory();
    const savings = argumentSavingsOfA();
    expect(savings).toBeGreaterThan(0);
    const target = reclaim(resultOf("a")) + savings;
    const withInputs = await apply(make({ triggerTokens: 0, keepLastResults: 0, clearAtLeastTokens: target, clearToolInputs: true }), request());
    expect(contents(withInputs)).toEqual([placeholder, body("b"), body("c"), body("d"), body("e")]);
    expect(argumentsOf(withInputs)).toEqual([{}, { query: "beta" }, { query: "gamma" }, { query: "delta" }, { query: "epsilon" }]);
    const withoutInputs = await apply(make({ triggerTokens: 0, keepLastResults: 0, clearAtLeastTokens: target }), request());
    expect(contents(withoutInputs)).toEqual([placeholder, placeholder, body("c"), body("d"), body("e")]);
  });

  it("repeated application with the new options is idempotent", async () => {
    const make = await factory();
    const inputs = make({ triggerTokens: 0, keepLastResults: 1, excludeTools: ["protected"], clearToolInputs: true });
    const once = await apply(inputs, request());
    expect(argumentsOf(once)[0]).toEqual({});
    const twice = await apply(inputs, once);
    expect(twice).toEqual(once);
    // Arguments already empty: the rebuilt assistant message is not rebuilt again.
    expect(twice.messages[2]).toBe(once.messages[2]);

    // Still over the trigger after the first pass: a second pass must not clear further results.
    const target = reclaim(resultOf("a")) + argumentSavingsOfA() + 1;
    const stopEarly = make({ triggerTokens: 0, keepLastResults: 0, clearAtLeastTokens: target, clearToolInputs: true });
    const first = await apply(stopEarly, request());
    expect(contents(first)).toEqual([placeholder, placeholder, body("c"), body("d"), body("e")]);
    expect(argumentsOf(first)).toEqual([{}, {}, { query: "gamma" }, { query: "delta" }, { query: "epsilon" }]);
    const second = await apply(stopEarly, first);
    expect(second).toEqual(first);
    first.messages.forEach((message, index) => expect(second.messages[index]).toBe(message));
  });

  it("validates the new options and reads them only as own fields", async () => {
    const make = await factory();
    for (const invalid of [-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => make({ triggerTokens: 0, clearAtLeastTokens: invalid })).toThrow(RangeError);
    }
    for (const invalid of ["yes", 1, null] as unknown as boolean[]) {
      expect(() => make({ triggerTokens: 0, clearToolInputs: invalid })).toThrow(TypeError);
    }
    expect(() => make({ triggerTokens: 0, clearAtLeastTokens: 0, clearToolInputs: true })).not.toThrow();
    // Values only Object.prototype holds are ignored: neither a bad number nor a flag placed there takes effect.
    try {
      Object.defineProperty(Object.prototype, "clearAtLeastTokens", { value: -1, configurable: true, writable: true });
      expect(() => make({ triggerTokens: 0 })).not.toThrow();
      Object.defineProperty(Object.prototype, "clearAtLeastTokens", { value: 1, configurable: true, writable: true });
      Object.defineProperty(Object.prototype, "clearToolInputs", { value: true, configurable: true, writable: true });
      const middleware = make({ triggerTokens: 0, keepLastResults: 0 });
      const input = request();
      const output = await apply(middleware, input);
      expect(output.messages[2]).toBe(input.messages[2]);
      expect(contents(output)).toEqual(Array(5).fill(placeholder));
    } finally {
      delete (Object.prototype as { clearAtLeastTokens?: unknown }).clearAtLeastTokens;
      delete (Object.prototype as { clearToolInputs?: unknown }).clearToolInputs;
    }
  });
});
