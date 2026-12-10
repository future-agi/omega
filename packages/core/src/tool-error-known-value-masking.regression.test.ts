import { afterEach, describe, expect, it } from "vitest";
import { ToolRegistry } from "./tools.js";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import {
  AgentWorkflowRunner,
  agentWorkflowStreamEventToJson,
  type AgentWorkflow,
  type AgentWorkflowStreamEvent
} from "./workflow.js";
import {
  maskKnownCredentialValues,
  registerKnownSecretValuesSource,
  resetKnownSecretValuesSourcesForTests,
  secretValueSpellingsOf
} from "./provider-secret-mask.js";
import type { JsonObject, ToolExecutionContext, ToolResult } from "./types.js";

// These fixtures contain no credential literal. Values exist only inside a test and are registered
// through the same lazy source API as the gateway. No environment mutation or provider is needed.
const MARKER = "[redacted]";
const UNRENDERABLE = "Tool failed with an error that could not be rendered.";
const WITHHELD = "Tool failed; error details withheld.";
const MASK_REFUSAL = "Credential masking withheld protected content.";
const FAIL_TOOL = "tem_failure";
const TAKE_TOOL = "tem_receiver";
const SINKS = ["ENVELOPE", "DOWNSTREAM ARGS", "CHILD OUTPUTS", "RUN OUTPUT"] as const;
type Sink = typeof SINKS[number];
const SPELLINGS = ["raw", "json-1", "json-2", "json-3", "url-upper", "url-lower", "url-mixed", "adjacent-json-values"] as const;
type Spelling = typeof SPELLINGS[number];
const SHAPES = ["Error", "Error-subclass", "string", "custom-toString", "AggregateError", "async-rejection"] as const;
const RENDER_FAILURES = ["message-getter-throws", "message-not-string", "toString-throws"] as const;
const INCOMPLETE = ["incomplete-source", "throwing-source"] as const;

function synthetic(body: string): string {
  const value = ["sk", "agentcc", body].join("-");
  expect(value.length).toBeGreaterThanOrEqual(24);
  expect([...body].every((char) => char.charCodeAt(0) >= 0x21 && char.charCodeAt(0) <= 0x7e)).toBe(true);
  return value;
}

function knownValue(): string {
  // A quote and backslash force different raw and JSON-escaped spellings; '+' gives URI hex letters.
  return synthetic('tem-fixture-"\\+:/?known-value');
}

function register(value: string): void {
  registerKnownSecretValuesSource(() => [value]);
}

afterEach(() => {
  resetKnownSecretValuesSourcesForTests();
});

function foldPercentHex(text: string): string {
  // Only percent escapes are folded: ordinary text remains case-sensitive.
  return text.replace(/%[0-9a-f]{2}/gi, (escape) => escape.toLowerCase());
}

function assertNoKnownValue(sink: unknown, values: readonly string[]): void {
  const serialized = JSON.stringify(sink);
  expect(typeof serialized).toBe("string");
  for (const value of values) {
    for (const spelling of secretValueSpellingsOf(value)) {
      expect(serialized).not.toContain(spelling);
    }
    // This comparison detects ANY mixture of upper/lower hex digits without lowercasing the key body.
    expect(foldPercentHex(serialized!)).not.toContain(foldPercentHex(encodeURIComponent(value)));
    if (typeof sink === "string") {
      for (const spelling of secretValueSpellingsOf(value)) expect(sink).not.toContain(spelling);
      expect(foldPercentHex(sink)).not.toContain(foldPercentHex(encodeURIComponent(value)));
    }
  }
}

function masked(sink: unknown, value: string): void {
  assertNoKnownValue(sink, [value]);
  expect(JSON.stringify(sink)).toContain(MARKER);
}

function errorText(value: unknown): string | undefined {
  if (value === null || typeof value !== "object") return undefined;
  const error = (value as { error?: unknown }).error;
  return typeof error === "string" ? error : undefined;
}

function leafWorkflow(failOnError: boolean, downstream = false): AgentWorkflow {
  return {
    id: "tem_leaf", name: "TEM leaf", entryNodeIds: ["failure"],
    outputNodeId: downstream ? "receiver" : "failure",
    nodes: [
      { id: "failure", kind: "tool", config: { tool: FAIL_TOOL, failOnError } },
      ...(downstream ? [{ id: "receiver", kind: "tool" as const, config: { tool: TAKE_TOOL } }] : [])
    ],
    edges: downstream ? [{ id: "failure_to_receiver", source: "failure", target: "receiver" }] : []
  };
}

interface ObserveOptions {
  readonly asyncThrow?: boolean;
  readonly failOnError?: boolean;
  readonly expectedStatus?: "succeeded" | "failed";
  readonly withDownstream?: boolean;
}

async function observe(sink: Sink, makeThrown: () => unknown, options: ObserveOptions = {}) {
  const tools = new ToolRegistry();
  const received: JsonObject[] = [];
  const events: AgentWorkflowStreamEvent[] = [];
  const hookResults: ToolResult[] = [];
  const trace = new InMemoryTraceSink();
  tools.register({
    name: FAIL_TOOL, description: "Throw a synthetic test error.",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
    execute() {
      const thrown = makeThrown();
      if (options.asyncThrow) return Promise.reject(thrown);
      throw thrown;
    }
  });
  tools.register({
    name: TAKE_TOOL, description: "Capture the preceding failed tool's output as arguments.",
    inputSchema: { type: "object", properties: {}, additionalProperties: true },
    execute(input) { received.push(input); return input; }
  });
  if (sink === "ENVELOPE") {
    // As in forged-tool-error-outcome.test.ts, this tool does not use any context services.
    const result = await tools.execute(FAIL_TOOL, { callId: "tem_call" }, {} as ToolExecutionContext);
    expect(result).toMatchObject({ ok: false, content: null });
    return { value: result as unknown, text: errorText(result), diagnostics: { result }, received };
  }
  const runtime = new OmegaRuntime({ tools, trace, autoTracing: false });
  const runner = new AgentWorkflowRunner({
    runtime,
    onEvent(event) { events.push(event); },
    stepHooks: { afterToolNode(_context, result) { hookResults.push(result); } }
  });
  const leaf = leafWorkflow(options.failOnError ?? false, sink === "DOWNSTREAM ARGS" || options.withDownstream === true);
  const graph: AgentWorkflow = sink === "CHILD OUTPUTS" ? {
    id: "tem_parent", name: "TEM parent", entryNodeIds: ["child"], outputNodeId: "child",
    nodes: [{ id: "child", kind: "workflow", config: { workflow: JSON.parse(JSON.stringify(leaf)) as JsonObject } }],
    edges: []
  } : leaf;
  const run = await runner.run(graph, { input: {} });
  expect(run.status).toBe(options.expectedStatus ?? "succeeded");
  expect(trace.events.some((event) => event.kind === "tool.finished")).toBe(true);
  expect(events.length).toBeGreaterThan(0);
  expect(run.checkpoints.length).toBeGreaterThan(0);
  expect(hookResults.some((result) => result.name === FAIL_TOOL && result.ok === false)).toBe(true);
  const diagnostics = { run, events, trace: trace.events, hookResults, received };
  if (sink === "DOWNSTREAM ARGS") {
    expect(received).toHaveLength(1);
    return { value: received[0] as unknown, text: errorText(received[0]), diagnostics, received };
  }
  if (sink === "CHILD OUTPUTS") {
    const step = run.steps.find((candidate) => candidate.nodeId === "child")!;
    expect(step.childRuns).toHaveLength(1);
    expect(step.childRuns![0]!.workflowId).toBe(leaf.id);
    // Child callbacks are not inherited. The common runtime trace records the child as well as the
    // parent; the RUN OUTPUT tests separately exercise the leaf's public callbacks and checkpoints.
    expect(trace.events.some((event) => event.kind === "tool.finished" && event.data.workflowRunId === step.childRuns![0]!.runId)).toBe(true);
    return {
      value: { output: step.output, childRuns: step.childRuns, parentOutput: run.output } as unknown,
      text: errorText(step.output) ?? errorText(run.output), diagnostics, received
    };
  }
  return { value: run as unknown, text: errorText(run.output), diagnostics, received };
}

function spellingFixture(kind: Spelling): { key: string; text: string; expected: string } {
  if (kind === "adjacent-json-values") {
    const left = ["sk", "agentcc", "tem-left-fixture"].join("-");
    const right = "tem-right-fixture";
    const key = synthetic('tem-left-fixture","' + right);
    const text = JSON.stringify([left, right]);
    expect(text).toContain(key); // G4C SEC-005: the known value crosses the adjacent JSON value boundary.
    return { key, text, expected: JSON.stringify([MARKER]) };
  }
  const key = knownValue();
  let text = `upstream <${key}> rejected`;
  let expected = `upstream <${MARKER}> rejected`;
  if (kind.startsWith("json-")) {
    const depth = Number(kind.slice(-1));
    for (let index = 0; index < depth; index += 1) {
      text = JSON.stringify(text);
      expected = JSON.stringify(expected);
    }
    expect(text).not.toContain(key);
  } else if (kind.startsWith("url-")) {
    let encoded = encodeURIComponent(key);
    if (kind === "url-lower") encoded = foldPercentHex(encoded);
    if (kind === "url-mixed") {
      let index = 0;
      encoded = encoded.replace(/%[0-9A-F]{2}/g, (escape) => index++ % 2 === 0 ? escape.toLowerCase() : escape);
    }
    text = `upstream <${encoded}> rejected`;
    expect(text).not.toContain(key);
  }
  return { key, text, expected };
}

function cleanMessageWithPrivateCauses(key: string): Error {
  const deepest = new Error(`private deepest cause <${key}>`);
  const middle = new Error("clean middle cause", { cause: deepest });
  const outer = new Error("ordinary clean message", { cause: middle });
  for (const error of [outer, middle, deepest]) error.stack = `private stack <${key}>`;
  return outer;
}

function eventWith(result: ToolResult): AgentWorkflowStreamEvent {
  return {
    kind: "workflow.step.finished", timestamp: "2026-01-01T00:00:00.000Z",
    workflowId: "tem_serialization", workflowRunId: "tem_run", traceId: "tem_trace",
    step: {
      nodeId: "failure", kind: "tool", status: "succeeded", superstep: 0,
      startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:00:00.000Z",
      input: {}, toolResult: result
    }
  };
}

describe("tool error known-value masking", () => {
  for (const sink of SINKS) {
    for (const spelling of SPELLINGS) {
      it(`B5 ${sink}: ${spelling}`, async () => {
        const { key, text, expected } = spellingFixture(spelling);
        register(key);
        const observed = await observe(sink, () => new Error(text));
        masked(observed.value, key);
        expect(observed.text).toBe(expected);
        assertNoKnownValue(observed.text, [key]);
      });
    }
    for (const shape of SHAPES) {
      it(`B1 ${sink}: ${shape}`, async () => {
        const key = knownValue();
        register(key);
        const text = `failure <${key}> detail`;
        class SpecializedError extends Error {}
        const makeThrown = (): unknown => {
          if (shape === "Error-subclass") return new SpecializedError(text);
          if (shape === "string") return text;
          if (shape === "custom-toString") return { toString: () => text };
          if (shape === "AggregateError") return new AggregateError([new Error(key), { cause: key }], text);
          return new Error(text);
        };
        const observed = await observe(sink, makeThrown, { asyncThrow: shape === "async-rejection" });
        masked(observed.value, key);
        expect(observed.text).toBe(`failure <${MARKER}> detail`);
        assertNoKnownValue(observed.diagnostics, [key]);
      });
    }
    it(`B2 ${sink}: private stack and two-deep causes never escape`, async () => {
      const key = knownValue();
      register(key);
      const observed = await observe(sink, () => cleanMessageWithPrivateCauses(key));
      expect(observed.text).toBe("ordinary clean message");
      assertNoKnownValue(observed.value, [key]);
      assertNoKnownValue(observed.diagnostics, [key]);
      expect(JSON.stringify(observed.diagnostics)).not.toContain(MARKER);
    });
    it(`B6 ${sink}: ordinary error stays byte-identical`, async () => {
      const key = knownValue();
      register(key);
      const text = 'ordinary failure: "bad input" \\ keep\nthese bytes';
      const observed = await observe(sink, () => new Error(text));
      expect(observed.text).toBe(text);
      assertNoKnownValue(observed.value, [key]);
      expect(JSON.stringify(observed.value)).not.toContain(MARKER);
    });
    it(`B6 ${sink}: unknown key-shaped text stays byte-identical`, async () => {
      const key = knownValue();
      register(key);
      const unknown = synthetic("tem-unregistered-shaped-value");
      const text = `ordinary <${unknown}> diagnostic`;
      const observed = await observe(sink, () => new Error(text));
      expect(observed.text).toBe(text);
      expect(JSON.stringify(observed.value)).toContain(unknown);
      expect(JSON.stringify(observed.value)).not.toContain(MARKER);
    });
    it(`B1 ${sink}: plain object uses String without copying private properties`, async () => {
      const key = knownValue();
      register(key);
      const observed = await observe(sink, () => ({ message: key, cause: { secret: key }, stack: key }));
      expect(observed.text).toBe("[object Object]");
      assertNoKnownValue(observed.diagnostics, [key]);
    });
    for (const failure of RENDER_FAILURES) {
      it(`render ${sink}: ${failure}`, async () => {
        const key = knownValue();
        register(key);
        const observed = await observe(sink, () => {
          if (failure === "toString-throws") return { toString() { throw new Error(key); } };
          const error = new Error("unused");
          if (failure === "message-getter-throws") Object.defineProperty(error, "message", { get() { throw new Error(key); } });
          else Object.defineProperty(error, "message", { value: { secret: key } });
          return error;
        });
        expect(observed.text).toBe(UNRENDERABLE);
        assertNoKnownValue(observed.diagnostics, [key]);
      });
    }
    for (const failure of INCOMPLETE) {
      it(`withhold ${sink}: ${failure}`, async () => {
        const key = knownValue();
        register(key);
        registerKnownSecretValuesSource(() => {
          if (failure === "throwing-source") throw new Error(key);
          return { values: [], complete: false };
        });
        const observed = await observe(sink, () => new Error(`entire private detail <${key}>`));
        expect(observed.text).toBe(MARKER);
        masked(observed.value, key);
        assertNoKnownValue(observed.diagnostics, [key]);
      });
    }
  }

  for (const spelling of ["raw", "json-1", "url-mixed", "adjacent-json-values"] as const) {
    it(`B7 failed RUN OUTPUT: ${spelling}`, async () => {
      const { key, text, expected } = spellingFixture(spelling);
      register(key);
      const observed = await observe("RUN OUTPUT", () => new Error(text), { failOnError: true, expectedStatus: "failed" });
      expect(observed.text).toBe(expected);
      masked(observed.value, key);
      assertNoKnownValue(observed.diagnostics, [key]);
    });
  }

  it("serializer: external ToolResult error is masked without ToolRegistry", () => {
    const key = knownValue();
    register(key);
    const result: ToolResult = { id: "tem_call", name: FAIL_TOOL, ok: false, content: null, error: `external <${key}>` };
    const serialized = agentWorkflowStreamEventToJson(eventWith(result));
    expect(serialized).toMatchObject({ step: { toolResult: { error: `external <${MARKER}>` } } });
    masked(serialized, key);
  });

  it("serializer: already-masked error is idempotent across repeated projections", () => {
    const key = knownValue();
    register(key);
    const text = maskKnownCredentialValues(`external <${key}>`);
    expect(text).toBe(`external <${MARKER}>`);
    const result: ToolResult = { id: "tem_call", name: FAIL_TOOL, ok: false, content: null, error: text };
    const first = agentWorkflowStreamEventToJson(eventWith(result));
    const projectedResult = (first.step as JsonObject).toolResult as unknown as ToolResult;
    const second = agentWorkflowStreamEventToJson(eventWith(projectedResult));
    expect(second).toEqual(first);
    expect(second).toMatchObject({ step: { toolResult: { error: text } } });
    masked(second, key);
  });

  it("withhold ENVELOPE: masker refusal never returns the raw message", async () => {
    const key = synthetic(`tem-collision-${MARKER}-fixture`);
    register(key);
    expect(() => maskKnownCredentialValues(key)).toThrow(MASK_REFUSAL);
    const observed = await observe("ENVELOPE", () => new Error(key));
    expect(observed.text).toBe(WITHHELD);
    assertNoKnownValue(observed.diagnostics, [key]);
  });

  for (const sink of ["RUN OUTPUT", "CHILD OUTPUTS"] as const) {
    it(`withhold ${sink}: persistent masker refusal stops before downstream`, async () => {
      const key = synthetic(`tem-collision-${MARKER}-fixture`);
      register(key);
      expect(() => maskKnownCredentialValues(key)).toThrow(MASK_REFUSAL);
      // The origin helper withholds. The second, serializer-level mask still refuses this registered
      // marker collision, so the workflow fails closed rather than continuing with raw text.
      const observed = await observe(sink, () => new Error(key), { expectedStatus: "failed", withDownstream: true });
      expect(observed.received).toHaveLength(0);
      expect(observed.text).toContain(MASK_REFUSAL);
      assertNoKnownValue(observed.value, [key]);
      assertNoKnownValue(observed.diagnostics, [key]);
    });
  }
});
