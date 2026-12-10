import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { RuntimeMiddleware, RuntimeMiddlewareContext } from "./runtime-middleware.js";
import type { AgentSpec, JsonObject, JsonValue, ModelProvider, ModelRequest, ModelResponse, ToolCall } from "./index.js";

type Boundary = "input" | "toolResult" | "output" | "toolArguments";
type Strategy = "redact" | "mask" | "hash" | "block";
interface Options {
  applyTo?: readonly Boundary[];
  strategy?: Strategy | Readonly<Record<string, Strategy>>;
  customDetectors?: Readonly<Record<string, RegExp>>;
  detectors?: readonly string[];
  structuredToolResults?: unknown;
}

const context = {} as RuntimeMiddlewareContext; // These stateless hooks do not use runtime context.
const EMAIL = "person@example.com";
const BLOCKED = "PII email blocked at toolArguments; this call was not run.";
const call = (args: JsonObject): ToolCall => ({ id: "c1", name: "send", arguments: args });
async function factory(options: Options = {}): Promise<RuntimeMiddleware> {
  // Resolve at test time so the RED parent fails assertions, not collection.
  const module = await import("./prebuilt-middleware.js");
  return (module.piiRedactionMiddleware as (options: Options) => RuntimeMiddleware)(options);
}
async function edit(middleware: RuntimeMiddleware, args: JsonObject): Promise<unknown> {
  return middleware.beforeTool?.(call(args), context);
}
const argsOf = (edited: unknown): unknown => (edited as { arguments?: unknown } | undefined)?.arguments;
const mask = (text: string): string => "*".repeat(Math.max(0, text.length - 4)) + text.slice(-4);

function scripted(responses: readonly ModelResponse[]): ModelProvider & { readonly seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    id: "pii-model",
    supports: ["text"],
    seen,
    async generate(request: ModelRequest) {
      seen.push(request);
      return responses[Math.min(seen.length - 1, responses.length - 1)]!;
    }
  };
}
const agent: AgentSpec = {
  id: "pii", name: "PII", instructions: "Send.", model: "pii-model", tools: ["send"], sandbox: { mode: "none" }
};
async function runWith(middleware: RuntimeMiddleware, args: JsonObject) {
  const ran: JsonObject[] = [];
  const send = defineTool({
    name: "send",
    description: "Send a message.",
    inputSchema: { type: "object", properties: { to: { type: "string" } } },
    async execute(input: JsonObject) {
      const { callId: _callId, ...rest } = input;
      ran.push(rest);
      return { sent: true };
    }
  });
  const provider = scripted([{ content: "", toolCalls: [call(args)] }, { content: "Done." }]);
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry().register(send),
    trace,
    middleware: [middleware]
  });
  const output = await runtime.run(agent, { input: "Send it." });
  return { ran, output, provider, trace };
}

describe("PII handling on tool-call arguments (deterministic middleware fixtures)", () => {
  it("toolArguments is not in the default applyTo, so tool-call arguments are unchanged by default", async () => {
    const middleware = await factory();
    expect(await edit(middleware, { to: EMAIL })).toBeUndefined();
    const { ran } = await runWith(middleware, { to: EMAIL });
    expect(ran).toEqual([{ to: EMAIL }]);
  });

  it("with applyTo toolArguments, an email in a string argument is redacted before the tool runs", async () => {
    const middleware = await factory({ applyTo: ["toolArguments"] });
    expect(argsOf(await edit(middleware, { to: `mail ${EMAIL} now` }))).toEqual({ to: "mail [REDACTED_EMAIL] now" });
  });

  it("nested string leaves of object and array arguments are redacted; keys, numbers and booleans stay", async () => {
    const middleware = await factory({ applyTo: ["toolArguments"] });
    const edited = argsOf(await edit(middleware, {
      [EMAIL]: { list: [EMAIL, 7, true, null, { inner: EMAIL }], n: 1.5, flag: false },
      plain: "hello"
    }));
    expect(edited).toEqual({
      [EMAIL]: { list: ["[REDACTED_EMAIL]", 7, true, null, { inner: "[REDACTED_EMAIL]" }], n: 1.5, flag: false },
      plain: "hello"
    });
  });

  it("mask and hash strategies apply to tool-call arguments as on other boundaries", async () => {
    const masked = await factory({ applyTo: ["toolArguments"], strategy: "mask" });
    expect(argsOf(await edit(masked, { to: EMAIL }))).toEqual({ to: mask(EMAIL) });
    const hashed = await factory({ applyTo: ["toolArguments"], strategy: "hash" });
    const digest = createHash("sha256").update(EMAIL).digest("hex").slice(0, 12);
    expect(argsOf(await edit(hashed, { to: EMAIL }))).toEqual({ to: `email:${digest}` });
  });

  it("block refuses the call with only the kind and the toolArguments boundary, and the run continues with a failed tool result", async () => {
    const middleware = await factory({ applyTo: ["toolArguments"], strategy: "block" });
    const refused = await edit(middleware, { secretName: EMAIL });
    expect(refused).toEqual({ limit: "refuse", message: BLOCKED });
    const { ran, output, provider, trace } = await runWith(middleware, { secretName: EMAIL });
    expect(ran).toEqual([]);
    expect(output.toolResults[0]?.ok).toBe(false);
    expect(output.toolResults[0]?.error).toBe(BLOCKED);
    expect(provider.seen).toHaveLength(2);
    const toolMessages = provider.seen[1]?.messages.filter((message) => message.role === "tool");
    expect(JSON.stringify(toolMessages)).toContain(BLOCKED);
    const text = JSON.stringify(output.toolResults) + JSON.stringify(toolMessages);
    expect(text).not.toContain("Tool call limit reached");
    expect(text).not.toContain(EMAIL);
    expect(text).not.toContain("secretName");
    // The model's own response may be traced with its tool calls; the refusal's tool.finished event carries neither.
    const finished = trace.events.filter((event) => event.kind === "tool.finished");
    expect(finished.length).toBeGreaterThan(0);
    expect(JSON.stringify(finished)).not.toContain(EMAIL);
    expect(JSON.stringify(finished)).not.toContain("secretName");
  });

  it("a block refusal writes no argument name or value to the console", async () => {
    const middleware = await factory({ applyTo: ["toolArguments"], strategy: "block" });
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const spies = methods.map((name) => vi.spyOn(console, name).mockImplementation(() => {}));
    const asText = (value: unknown): string => {
      if (typeof value === "string") return value;
      try { return JSON.stringify(value) ?? String(value); } catch { return String(value); }
    };
    try {
      await runWith(middleware, { secretName: EMAIL });
      const printed = spies.flatMap((spy) => spy.mock.calls).map((args) => args.map(asText).join(" ")).join("\n");
      expect(printed).not.toContain(EMAIL);
      expect(printed).not.toContain("secretName");
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it("a beforeTool refusal message becomes the error of the failed tool result; without a valid one the call-limit text stays", async () => {
    const LIMIT_TEXT = "Tool call limit reached; this call was not run.";
    const refuser = (result: unknown): RuntimeMiddleware => ({
      name: "refuser",
      beforeTool: () => result as { readonly limit: "refuse"; readonly message?: string }
    });
    const custom = await runWith(refuser({ limit: "refuse", message: "Refused: outside business hours." }), { to: "x" });
    expect(custom.ran).toEqual([]);
    expect(custom.output.toolResults[0]?.error).toBe("Refused: outside business hours.");
    for (const result of [
      { limit: "refuse" },
      { limit: "refuse", message: 42 },
      { limit: "refuse", message: "" },
      { limit: "refuse", message: "x".repeat(201) }
    ]) {
      const { ran, output } = await runWith(refuser(result), { to: "x" });
      expect(ran).toEqual([]);
      expect(output.toolResults[0]?.error).toBe(LIMIT_TEXT);
    }
  });

  it("structuredToolResults takes true or false, and any other value is rejected without echoing it", async () => {
    await expect(factory({ structuredToolResults: true })).resolves.toBeDefined();
    await expect(factory({ structuredToolResults: false })).resolves.toBeDefined();
    await expect(factory({})).resolves.toBeDefined();
    for (const value of ["no", 1, null]) {
      await expect(factory({ structuredToolResults: value })).rejects.toThrow(
        new TypeError("piiRedactionMiddleware: structuredToolResults must be true or false.")
      );
    }
  });

  it("a custom detector and a per-kind strategy map apply to tool-call arguments", async () => {
    const middleware = await factory({
      applyTo: ["toolArguments"],
      customDetectors: { ticket: /TCK-\d{4}/ },
      strategy: { email: "mask", ticket: "hash" }
    });
    const digest = createHash("sha256").update("TCK-1234").digest("hex").slice(0, 12);
    expect(argsOf(await edit(middleware, { note: `see TCK-1234 and ${EMAIL}` })))
      .toEqual({ note: `see ticket:${digest} and ${mask(EMAIL)}` });
  });

  it("arguments with no PII are passed through without an edit", async () => {
    const middleware = await factory({ applyTo: ["toolArguments"] });
    expect(await edit(middleware, { to: "nobody", n: 3, nested: { a: ["x"] } })).toBeUndefined();
  });

  it("the tool receives the redacted arguments: its execute sees the replacement, not the original value", async () => {
    const middleware = await factory({ applyTo: ["toolArguments"] });
    const { ran, output } = await runWith(middleware, { to: EMAIL });
    expect(ran).toEqual([{ to: "[REDACTED_EMAIL]" }]);
    expect(output.toolResults[0]?.ok).toBe(true);
  });

  it("an argument nested deeper than the limit is left unchanged and does not throw", async () => {
    const middleware = await factory({ applyTo: ["toolArguments"] });
    let deep: JsonValue = EMAIL;
    for (let i = 0; i < 70; i += 1) deep = { next: deep };
    const args: JsonObject = { deep, shallow: EMAIL };
    const edited = argsOf(await edit(middleware, args)) as JsonObject;
    expect(edited["shallow"]).toBe("[REDACTED_EMAIL]");
    expect(JSON.stringify(edited["deep"])).toBe(JSON.stringify(deep));
  });

  it("existing input, toolResult and output handling are unchanged when toolArguments is added", async () => {
    const middleware = await factory({ applyTo: ["input", "toolResult", "output", "toolArguments"] });
    const agentSpec = agent;
    const request: ModelRequest = { agent: agentSpec, messages: [{ role: "user", content: `hi ${EMAIL}` }], tools: [], modalities: ["text"] };
    const input = (await middleware.beforeModel?.(request, context)) ?? request;
    expect(input.messages[0]?.content).toBe("hi [REDACTED_EMAIL]");
    const result = { id: "c1", name: "send", ok: true, content: { a: EMAIL, b: 2 } };
    const afterTool = (await middleware.afterTool?.(result, {} as never)) ?? result;
    expect(afterTool.content).toEqual({ a: "[REDACTED_EMAIL]", b: 2 });
    const output = (await middleware.afterModel?.({ content: `to ${EMAIL}` }, context)) ?? { content: "" };
    expect(output.content).toBe("to [REDACTED_EMAIL]");
  });
});
