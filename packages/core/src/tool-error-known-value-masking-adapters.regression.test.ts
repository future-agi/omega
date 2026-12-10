import { afterEach, describe, expect, it } from "vitest";
import { makeCompositeTool } from "./agent-toolkit-compose.js";
import { runNestedToolCall } from "./nested-tool-call.js";
import { failedForgedCall, ForgedToolCallError, withForgedCallOutcome } from "./forged-call-outcome.js";
import { compileForgedToolDefinition, makeForgedToolRecord } from "./forged-tool-persistence.js";
import { restoreForgedToolDefinition } from "./forged-tool-restore.js";
import { ToolRegistry } from "./tools.js";
import { OmegaRunLimitExceededError } from "./runtime-middleware.js";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import { AgentWorkflowRunner, type AgentWorkflow, type AgentWorkflowStreamEvent } from "./workflow.js";
import { registerKnownSecretValuesSource, resetKnownSecretValuesSourcesForTests, secretValueSpellingsOf } from "./provider-secret-mask.js";
import type { JsonObject, Sandbox, ToolDefinition, ToolExecutionContext, ToolResult } from "./types.js";

const MARKER = "[redacted]";
const UNRENDERABLE = "Tool failed with an error that could not be rendered.";
const WITHHELD = "Tool failed; error details withheld.";
const TOOL = "temw2_failure";
const CTX = {} as ToolExecutionContext;
const ADAPTERS = ["nested-outcome", "composite-error", "forged-thrown", "forged-returned", "persisted-pure", "persisted-sandbox", "restored-deferred", "restored-forged"] as const;
type Adapter = typeof ADAPTERS[number];
const SPELLINGS = ["raw", "json-1", "json-2", "json-3", "url-upper", "url-lower", "url-mixed", "adjacent-json-values"] as const;
type Spelling = typeof SPELLINGS[number];
const ORIGINS = ["registry-result", "hook-result", "registry-rejection"] as const;
type Origin = typeof ORIGINS[number];
const SINKS = ["trace", "afterToolNode", "steps", "failed-run", "retry"] as const;
type Sink = typeof SINKS[number];

afterEach(() => { resetKnownSecretValuesSourcesForTests(); });

function synthetic(body = 'temw2-"\\+:/?left","right-value'): string {
  const value = ["sk", "agentcc", body].join("-");
  expect(value.length).toBeGreaterThanOrEqual(24);
  return value;
}
function register(value: string): void { registerKnownSecretValuesSource(() => [value]); }
function fold(text: string): string { return text.replace(/%[0-9a-f]{2}/gi, (part) => part.toLowerCase()); }
function safe(sink: unknown, key: string): void {
  const json = JSON.stringify(sink);
  expect(typeof json).toBe("string");
  for (const spelling of secretValueSpellingsOf(key)) {
    expect(json).not.toContain(spelling);
    if (typeof sink === "string") expect(sink).not.toContain(spelling);
  }
  expect(fold(json!)).not.toContain(fold(encodeURIComponent(key)));
  if (typeof sink === "string") expect(fold(sink)).not.toContain(fold(encodeURIComponent(key)));
}
function safeError(error: unknown, key: string, seen = new Set<object>()): void {
  expect(error).toBeInstanceOf(Error);
  const value = error as Error;
  expect(seen.has(value)).toBe(false);
  seen.add(value);
  safe(value, key);
  safe(String(value), key);
  safe(value.message, key);
  safe(value.stack ?? "", key);
  if (value.cause !== undefined) safeError(value.cause, key, seen);
}
function privateError(text: string, key: string): Error {
  const inner = new Error(`private cause <${key}>`);
  const middle = new Error("middle", { cause: inner });
  const outer = new Error(text, { cause: middle });
  for (const value of [inner, middle, outer]) value.stack = `private stack <${key}>`;
  return outer;
}
function fixture(kind: Spelling): { key: string; text: string; expected: string } {
  if (kind === "adjacent-json-values") {
    const left = ["sk", "agentcc", "temw2-left\\fixture"].join("-");
    const right = "temw2-right";
    // The registered value contains both JSON-escaped backslashes and the separator itself.
    const key = synthetic('temw2-left\\\\fixture","' + right);
    const text = JSON.stringify([left, right]);
    expect(key).toContain("\\");
    expect(key).toContain('","');
    expect(text).toContain(key);
    return { key, text, expected: JSON.stringify([MARKER]) };
  }
  const key = synthetic();
  let text = `upstream <${key}> rejected`, expected = `upstream <${MARKER}> rejected`;
  if (kind.startsWith("json-")) {
    for (let level = 0; level < Number(kind.slice(-1)); level++) {
      text = JSON.stringify(text); expected = JSON.stringify(expected);
    }
  } else if (kind.startsWith("url-")) {
    let encoded = encodeURIComponent(key);
    if (kind === "url-lower") encoded = fold(encoded);
    if (kind === "url-mixed") {
      let index = 0;
      encoded = encoded.replace(/%[0-9A-F]{2}/g, (part) => index++ % 2 === 0 ? part.toLowerCase() : part);
    }
    text = `upstream <${encoded}> rejected`;
  }
  return { key, text, expected };
}
function definition(execute: ToolDefinition["execute"]): ToolDefinition {
  return { name: TOOL, description: "Synthetic failure fixture", inputSchema: { type: "object", properties: {}, additionalProperties: true }, execute };
}
async function rejection(action: () => unknown): Promise<Error> {
  try { await action(); } catch (error) { expect(error).toBeInstanceOf(Error); return error as Error; }
  throw new Error("Expected adapter rejection, not successful execution.");
}
function record() {
  return makeForgedToolRecord({ name: TOOL, description: "Synthetic persisted failure", code: "async function temw2_failure(input) { await null; throw new Error(input.message); }" });
}
async function adapter(which: Adapter, text: string, thrown: unknown = new Error(text), asynchronous = false) {
  const fail = () => { if (asynchronous) return Promise.reject(thrown); throw thrown; };
  const errors: Error[] = [];
  let value: unknown;
  if (which === "nested-outcome") {
    value = await runNestedToolCall(undefined, definition(fail), {}, fail);
    expect(value).toMatchObject({ ok: false, refused: false });
  } else if (which === "composite-error") {
    const component = definition(fail);
    const composite = makeCompositeTool({ get: (name) => name === TOOL ? component : undefined }, "temw2_composite", "One failing component", [{ tool: TOOL, argsFrom: "input" }]);
    const error = await rejection(() => composite.execute({}, CTX));
    errors.push(error); value = { error: error.message };
  } else if (which === "forged-thrown" || which === "forged-returned") {
    const notes: string[] = [];
    const tool = withForgedCallOutcome(definition(() => {
      if (which === "forged-thrown") return fail();
      return { ok: false, error: text };
    }), { recordCall: (_name, outcome) => { notes.push(outcome); } })!;
    const error = await rejection(() => tool.execute({}, CTX));
    expect(notes).toEqual(["error"]);
    expect(error).toBeInstanceOf(ForgedToolCallError);
    errors.push(error); value = { error: (error as ForgedToolCallError).failure, adapter: error };
  } else {
    let sandboxCalls = 0;
    const sandbox = { writeFile: async () => {}, run: async () => { sandboxCalls++; throw thrown; } } as unknown as Sandbox;
    const stored = record();
    const tool = which === "persisted-pure" ? compileForgedToolDefinition(stored)
      : which === "persisted-sandbox" ? compileForgedToolDefinition({ ...stored, runtime: "sandbox", language: "python" }, undefined, sandbox)
      : restoreForgedToolDefinition(stored, { annotations: { approval: { mode: "never" } } });
    expect(tool).not.toBeNull();
    if (which === "restored-forged") {
      const wrapped = withForgedCallOutcome(tool, undefined)!;
      const error = await rejection(() => wrapped.execute({ message: text }, CTX));
      errors.push(error); value = { error: (error as ForgedToolCallError).failure, adapter: error };
    } else {
      value = await tool!.execute({ message: text }, CTX);
      expect(value).toMatchObject({ ok: false });
    }
    if (which === "persisted-sandbox") expect(sandboxCalls).toBe(1);
  }
  return { value, text: (value as { error: string }).error, errors };
}
async function workflow(origin: Origin, sink: Sink, text: string, thrown: unknown = new Error(text), noRetry = false) {
  const trace = new InMemoryTraceSink();
  const hooks: ToolResult[] = [], events: AgentWorkflowStreamEvent[] = [];
  const content: JsonObject = { preserved: true }, metadata: JsonObject = { counter: 7 };
  const supplied: ToolResult = Object.freeze({ id: "temw2_call", name: TOOL, ok: false, content, error: text, metadata });
  const tools = new ToolRegistry().register(definition(() => { throw new Error("Registry execution must be replaced"); }));
  let executions = 0;
  tools.execute = async () => { executions++; if (origin === "registry-rejection") throw thrown; return supplied; };
  const runtime = new OmegaRuntime({ tools, trace, autoTracing: false });
  const runner = new AgentWorkflowRunner({ runtime, onEvent: (event) => { events.push(event); }, stepHooks: {
    beforeToolNode: () => origin === "hook-result" ? { result: supplied } : undefined,
    afterToolNode: (_context, result) => { hooks.push(result); }
  } });
  const failOnError = sink === "failed-run" || sink === "retry";
  const graph: AgentWorkflow = { id: "temw2_graph", name: "Adapter error sinks", entryNodeIds: ["failure"], outputNodeId: "failure", nodes: [
    { id: "failure", kind: "tool", config: { tool: TOOL, failOnError, ...(sink === "retry" ? { retry: { maxAttempts: 2, backoffMs: 0 } } : {}) } }
  ], edges: [] };
  const run = await runner.run(graph, { input: {} });
  expect(run.status).toBe(failOnError || origin === "registry-rejection" ? "failed" : "succeeded");
  expect(hooks.length).toBe(sink === "retry" && !noRetry ? 2 : 1);
  expect(executions).toBe(origin === "hook-result" ? 0 : sink === "retry" && !noRetry ? 2 : 1);
  expect(run.steps).toHaveLength(1);
  expect(events.length).toBeGreaterThan(0);
  expect(run.checkpoints.length).toBeGreaterThan(0);
  if (origin !== "registry-rejection") {
    // The boundary changes error only, without mutating even a frozen external result.
    expect(supplied.error).toBe(text);
    for (const result of hooks) {
      expect(result.content).toBe(content); expect(result.metadata).toBe(metadata);
      expect(Object.keys(result)).toEqual(Object.keys(supplied));
      const { error: _originalError, ...originalFields } = supplied;
      const { error: _maskedError, ...maskedFields } = result;
      expect(maskedFields).toEqual(originalFields);
    }
  }
  if (sink === "afterToolNode") return { value: hooks, text: hooks[0]!.error };
  if (sink === "steps") return { value: run.steps, text: origin === "registry-rejection" ? run.steps[0]!.error : run.steps[0]!.toolResult!.error };
  if (sink === "failed-run") return { value: { run, events }, text: (run.output as JsonObject).error };
  const kind = sink === "retry" && !noRetry ? "workflow.step.retrying" : origin === "registry-rejection" ? "workflow.step.failed" : "tool.finished";
  const selected = trace.events.filter((event) => event.kind === kind);
  expect(selected.length).toBeGreaterThan(0);
  return { value: selected, text: selected[0]!.data.error };
}

describe("tool error adapter known-value masking", () => {
  for (const site of ADAPTERS) {
    for (const spelling of SPELLINGS) {
      it(`B3/B5 ${site}: ${spelling}`, async () => {
        const { key, text, expected } = fixture(spelling); register(key);
        const observed = await adapter(site, text, privateError(text, key));
        expect(observed.text).toBe(expected); safe(observed.value, key);
        for (const error of observed.errors) safeError(error, key);
      });
    }
    for (const control of ["ordinary", "unknown-key-shaped"] as const) {
      it(`B6 ${site}: ${control}`, async () => {
        register(synthetic());
        const text = control === "ordinary" ? 'ordinary "detail" \\ next\nline' : `unregistered <${synthetic("different-unknown-value-fixture")}>`;
        const observed = await adapter(site, text);
        expect(observed.text).toBe(text);
      });
    }
  }
  for (const origin of ORIGINS) for (const sink of SINKS) {
    for (const spelling of SPELLINGS) {
      it(`B3/B5 workflow ${origin}/${sink}: ${spelling}`, async () => {
        const { key, text, expected } = fixture(spelling); register(key);
        const observed = await workflow(origin, sink, text, privateError(text, key));
        expect(observed.text).toBe(expected); safe(observed.value, key);
      });
    }
    for (const control of ["ordinary", "unknown-key-shaped"] as const) {
      it(`B6 workflow ${origin}/${sink}: ${control}`, async () => {
        register(synthetic());
        const text = control === "ordinary" ? 'ordinary "detail" \\ next\nline' : `unregistered <${synthetic("different-unknown-value-fixture")}>`;
        expect((await workflow(origin, sink, text)).text).toBe(text);
      });
    }
  }
  for (const site of ["nested-outcome", "composite-error", "forged-thrown", "persisted-sandbox"] as const) {
    for (const shape of ["string", "custom-toString", "subclass", "aggregate", "async-rejection"] as const) {
      it(`B1 ${site}: ${shape}`, async () => {
        const key = synthetic(); register(key); const text = `shape <${key}>`, expected = `shape <${MARKER}>`;
        class Failure extends Error {}
        const thrown = shape === "string" ? text : shape === "custom-toString" ? { toString: () => text }
          : shape === "subclass" ? new Failure(text) : shape === "aggregate" ? new AggregateError([privateError(text, key)], text) : new Error(text);
        // All adapter paths await; persisted-sandbox's run is itself an async rejection.
        const observed = await adapter(site, text, thrown, shape === "async-rejection");
        expect(observed.text).toBe(expected); safe(observed.value, key);
        for (const error of observed.errors) safeError(error, key);
      });
    }
    for (const render of ["message-getter", "non-string-message", "toString"] as const) {
      it(`B1 render ${site}: ${render}`, async () => {
        const key = synthetic(); register(key);
        const thrown = render === "toString" ? { toString() { throw new Error(key); } } : new Error("unused");
        if (render === "message-getter") Object.defineProperty(thrown, "message", { get() { throw new Error(key); } });
        if (render === "non-string-message") Object.defineProperty(thrown, "message", { value: { private: key } });
        const observed = await adapter(site, "unused", thrown);
        expect(observed.text).toBe(UNRENDERABLE); safe(observed.value, key);
        for (const error of observed.errors) safeError(error, key);
      });
    }
    it(`B2 ${site}: private causes and stacks`, async () => {
      const key = synthetic(); register(key);
      const observed = await adapter(site, "clean message", privateError("clean message", key));
      expect(observed.text).toBe("clean message"); safe(observed.value, key);
      for (const error of observed.errors) { safeError(error, key); expect(error.cause).toBeUndefined(); }
    });
    for (const mode of ["incomplete", "source-throws", "refusal"] as const) {
      it(`B1 withhold ${site}: ${mode}`, async () => {
        const key = mode === "refusal" ? synthetic(`temw2-collision-${MARKER}-fixture`) : synthetic();
        if (mode === "refusal") register(key);
        else registerKnownSecretValuesSource(() => { if (mode === "source-throws") throw new Error(key); return { values: [key], complete: false }; });
        const observed = await adapter(site, key, new Error(key));
        expect(observed.text).toBe(mode === "refusal" ? WITHHELD : MARKER); safe(observed.value, key);
        for (const error of observed.errors) safeError(error, key);
      });
    }
  }
  it("B2 forged constructor discards raw cause before returning an Error", () => {
    const key = synthetic(); register(key);
    const error = new ForgedToolCallError(TOOL, "clean message", privateError("clean message", key));
    expect(error.failure).toBe("clean message"); expect(error.cause).toBeUndefined(); safeError(error, key);
  });
  it("B2 already-typed forged failure cannot retain a changed raw stack or cause", () => {
    const key = synthetic(); register(key);
    const original = new ForgedToolCallError(TOOL, "clean message");
    original.stack = `private stack ${key}`;
    Object.defineProperty(original, "cause", { value: privateError("private", key) });
    const notes: string[] = [];
    const result = failedForgedCall(TOOL, original, (outcome) => { notes.push(outcome); });
    expect(notes).toEqual([]); expect(result.failure).toBe("clean message");
    expect(result.cause).toBeUndefined(); safeError(result, key);
  });
});

// Nominal non-retry controls for the rejection boundary; public shapes do not gain limit identity.
describe("tool rejection identity", () => {
  it("B3 known-value rejection keeps nominal run-limit non-retry", async () => {
    const key = synthetic(); register(key);
    const error = new OmegaRunLimitExceededError({ code: "OMEGA_TOOL_CALL_LIMIT", limit: 1, attempted: 2, turn: 0 });
    error.message = `limit <${key}>`;
    const observed = await workflow("registry-rejection", "retry", error.message, error, true);
    expect(observed.text).toBe(`limit <${MARKER}>`); safe(observed.value, key);
  });
  it("B6 clean nominal run-limit error does not retry", async () => {
    register(synthetic());
    const error = new OmegaRunLimitExceededError({ code: "OMEGA_TOOL_CALL_LIMIT", limit: 1, attempted: 2, turn: 0 });
    expect((await workflow("registry-rejection", "retry", error.message, error, true)).text).toBe(error.message);
  });
  it("B6 a public-shaped impostor is still retryable", async () => {
    register(synthetic());
    const genuine = new OmegaRunLimitExceededError({ code: "OMEGA_TOOL_CALL_LIMIT", limit: 1, attempted: 2, turn: 0 });
    const error = Object.assign(new Error("ordinary limit-looking failure"), { name: genuine.name, code: genuine.code });
    expect((await workflow("registry-rejection", "retry", error.message, error)).text).toBe(error.message);
  });
});
