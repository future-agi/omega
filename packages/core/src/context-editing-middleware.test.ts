import { describe, expect, it, vi } from "vitest";
import { estimateContextTokens, estimatePromptOverheadTokens } from "./context-budget.js";
import { ProviderRegistry } from "./models.js";
import { OmegaRuntime } from "./runtime.js";
import type { RuntimeMiddleware, RuntimeMiddlewareContext } from "./runtime-middleware.js";
import type { AgentSpec, Message, ModelRequest } from "./types.js";

type Options = {
  triggerTokens: number;
  keepLastResults?: number;
  excludeTools?: readonly string[];
  placeholder?: string;
};
type Factory = (options: Options) => RuntimeMiddleware;

// Resolve inside each test so a missing BASE module fails each named assertion, not collection.
async function factory(): Promise<Factory> {
  const path = "./context-editing-middleware.js";
  const loaded = await import(path).catch(() => ({})) as { clearToolResultsMiddleware?: Factory };
  expect(loaded.clearToolResultsMiddleware).toBeTypeOf("function");
  return loaded.clearToolResultsMiddleware!;
}

const placeholder = "[cleared: tool result removed to save context]";
const agent: AgentSpec = {
  id: "context-edit-test", name: "Context edit test", model: "context-edit-model",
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
      { id: "a", name: "lookup", arguments: { query: { term: "alpha" } } },
      { id: "b", name: "protected", arguments: { query: "beta" } },
      { id: "c", name: "lookup", arguments: { query: "gamma" } },
      { id: "d", name: "lookup", arguments: { query: "delta" } },
      { id: "e", name: "lookup", arguments: { query: "epsilon" } }
    ] },
    { role: "tool", id: "message-a", toolCallId: "a", name: "lookup", content: "alpha ".repeat(200), metadata: { source: "fixture" } },
    { role: "user", content: "An intervening instruction is not a result." },
    // No author name: exclusions must resolve the originating assistant call.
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

describe("clearToolResultsMiddleware", () => {
  it("passes untouched messages through by identity", async () => {
    const make = await factory();
    const input = request();
    const output = await apply(make({ triggerTokens: 1 }), input);
    // Provider secret masking tracks protected parts by object identity; only cleared results are new.
    input.messages.forEach((message, index) => {
      if (message.role !== "tool" || message.toolCallId === "d" || message.toolCallId === "e" || message.toolCallId === "c") {
        expect(output.messages[index]).toBe(message);
      }
    });
  });

  it("clears only eligible old tool-result bodies above trigger", async () => {
    const make = await factory();
    const input = request();
    const output = await apply(make({ triggerTokens: 1 }), input);
    expect(output).not.toBe(input);
    expect(output.messages).not.toBe(input.messages);
    expect(results(output).map((message) => message.content)).toEqual([
      placeholder, placeholder, ...results(input).slice(2).map((message) => message.content)
    ]);
    expect(output.messages.filter((message) => message.role !== "tool"))
      .toEqual(input.messages.filter((message) => message.role !== "tool"));
    expect({ ...output, messages: [] }).toEqual({ ...input, messages: [] });
  });

  it("preserves recent results and excluded tool outputs", async () => {
    const make = await factory();
    const input = request();
    const output = await apply(make({ triggerTokens: 0, keepLastResults: 1, excludeTools: ["protected"] }), input);
    expect(results(output).map((message) => message.content)).toEqual([
      placeholder, results(input)[1]!.content, placeholder, placeholder, results(input)[4]!.content
    ]);
    expect(estimateContextTokens(output.messages)).toBeGreaterThan(0); // This is not a hard cap.
  });

  it("preserves call-result identities and ordering", async () => {
    const make = await factory();
    const input = request();
    const output = await apply(make({ triggerTokens: 0, keepLastResults: 0 }), input);
    expect(output.messages.map(({ content: _content, ...identity }) => identity))
      .toEqual(input.messages.map(({ content: _content, ...identity }) => identity));
    expect(results(output).map((message) => message.content)).toEqual(Array(5).fill(placeholder));
  });

  it("leaves saved transcript and tool arguments unchanged", async () => {
    const make = await factory();
    const saved = history();
    const before = structuredClone(saved);
    const input = request(saved);
    const output = await apply(make({ triggerTokens: 0, keepLastResults: 0 }), input);
    expect(saved).toEqual(before);
    expect(output.messages[2]!.toolCalls).toEqual(saved[2]!.toolCalls);
    // Untouched messages keep identity on purpose (provider masking); only the array is new.
    expect(output.messages[2]).toBe(saved[2]);
    output.messages.pop();
    expect(saved).toEqual(before);
    const seen: ModelRequest[] = [];
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({
        id: "context-edit-model", supports: ["text"],
        async generate(modelRequest) { seen.push(modelRequest); return { content: "Done." }; }
      }),
      middleware: [make({ triggerTokens: 0, keepLastResults: 0 })]
    });
    const run = await runtime.run(agent, { input: "Continue.", history: saved.slice(1) });
    expect(run.messages.filter((message) => message.role === "tool"))
      .toEqual(saved.filter((message) => message.role === "tool"));
    expect(seen).toHaveLength(1);
    expect(results(seen[0]!).every((message) => message.content === placeholder)).toBe(true);
    expect(saved).toEqual(before);
  });

  it("does not call a model to perform clearing", async () => {
    const make = await factory();
    const generate = vi.fn(async (_request: ModelRequest) => ({ content: "Done." }));
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register({ id: "context-edit-model", supports: ["text"], generate }),
      middleware: [make({ triggerTokens: 0, keepLastResults: 0 })]
    });
    await runtime.run(agent, { input: "Continue.", history: history().slice(1) });
    expect(generate).toHaveBeenCalledTimes(1); // Only the requested answer, no summarization call.
    expect(results(generate.mock.calls[0]![0]).every((message) => message.content === placeholder)).toBe(true);
  });

  it("below the trigger the request is unchanged", async () => {
    const make = await factory();
    const input = request();
    const before = structuredClone(input);
    const output = await apply(make({ triggerTokens: 1_000_000, keepLastResults: 0 }), input);
    expect(output).toEqual(before);
    expect(input).toEqual(before);
  });

  it("repeated application is idempotent", async () => {
    const make = await factory();
    const middleware = make({ triggerTokens: 0, keepLastResults: 1, excludeTools: ["protected"] });
    const once = await apply(middleware, request());
    expect(results(once)[0]!.content).toBe(placeholder);
    expect(await apply(middleware, once)).toEqual(once);
  });

  it("collapses multimodal result parts to the placeholder", async () => {
    const make = await factory();
    const input = request([
      { role: "assistant", content: "Inspecting.", toolCalls: [{ id: "media", name: "lookup", arguments: {} }] },
      { role: "tool", toolCallId: "media", content: [
        { type: "text", text: "Large result" },
        { type: "image", mimeType: "image/png", data: "AAAA" },
        { type: "event", name: "details", payload: { value: "kept only in transcript" } }
      ] }
    ]);
    const before = structuredClone(input);
    const middleware = make({ triggerTokens: 0, keepLastResults: 0, placeholder: "[removed]" });
    const output = await apply(middleware, input);
    expect(results(output)[0]!.content).toEqual([{ type: "text", text: "[removed]" }]);
    expect(input).toEqual(before);
    expect(await apply(middleware, output)).toEqual(output);
  });

  it("rejects invalid options", async () => {
    const make = await factory();
    for (const invalid of [-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => make({ triggerTokens: invalid })).toThrow(RangeError);
      expect(() => make({ triggerTokens: 0, keepLastResults: invalid })).toThrow(RangeError);
    }
    expect(() => make({ triggerTokens: 0, keepLastResults: 0 })).not.toThrow();
  });

  it("includes tool schema tokens and leaves the exact threshold unchanged", async () => {
    const make = await factory();
    const base = request();
    const input: ModelRequest = { ...base, tools: [{
      name: "lookup", description: "Schema overhead. ".repeat(1000), inputSchema: { type: "object" }
    }] };
    const messagesOnly = estimateContextTokens(input.messages);
    const total = messagesOnly + estimatePromptOverheadTokens({ tools: input.tools });
    expect(total).toBeGreaterThan(messagesOnly);
    expect(await apply(make({ triggerTokens: total, keepLastResults: 0 }), input)).toEqual(input);
    expect(results(await apply(make({ triggerTokens: messagesOnly, keepLastResults: 0 }), input))[0]!.content).toBe(placeholder);
  });

  it("resolves legacy result ids for exclusions and counts excluded results in the recent tail", async () => {
    const make = await factory();
    const input = request([
      { role: "assistant", content: "", toolCalls: [
        { id: "a", name: "lookup", arguments: {} },
        { id: "b", name: "protected", arguments: {} }
      ] },
      { role: "tool", name: "a", content: "old" },
      { role: "tool", name: "b", content: "recent protected" }
    ]);
    const output = await apply(make({ triggerTokens: 0, keepLastResults: 1, excludeTools: ["protected"] }), input);
    expect(results(output).map((message) => message.content)).toEqual([placeholder, "recent protected"]);
    const allOld = await apply(make({ triggerTokens: 0, keepLastResults: 0, excludeTools: ["protected"] }), input);
    expect(results(allOld).map((message) => message.content)).toEqual([placeholder, "recent protected"]);
  });

  it("handles no results and a retained count larger than the result count", async () => {
    const make = await factory();
    const input = request();
    expect(await apply(make({ triggerTokens: 0, keepLastResults: 99 }), input)).toEqual(input);
    const noResults = request([{ role: "user", content: "Hello." }]);
    expect(await apply(make({ triggerTokens: 0, keepLastResults: 0 }), noResults)).toEqual(noResults);
  });
});
