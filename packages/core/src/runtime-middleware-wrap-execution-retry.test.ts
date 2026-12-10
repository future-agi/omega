// Each execution of a tool body, a `toolRetry` attempt included, goes through every `wrapToolExecution` hook with its own
// copy of the checked arguments. A `wrapToolCall` hook's arguments are copied when it calls `next`, and that copy is the
// one core checks and runs. A run aborted while a hook waits does not run the tool.

import { describe, expect, it } from "vitest";
import { OmegaRuntime, type OmegaRuntimeRunOptions } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, type ToolRegistryOptions } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { OMEGA_TOOL_COMPOSITION_PROTOCOL, createComposedToolFromProposal } from "./tool-composition.js";
import type { OmegaPreActionAuthorizer } from "./pre-action-authorization.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import type { AgentSpec, JsonObject, JsonValue, Message, ModelProvider, ModelRequest, ModelResponse, ToolCall, ToolDefinition, ToolResult } from "./index.js";

const NEVER_ASK = Object.freeze({ mode: "never", reason: "test fixture" });

function scripted(responses: readonly ModelResponse[]): ModelProvider & { readonly seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    id: "retry-exec-model", supports: ["text"], seen,
    async generate(request: ModelRequest) {
      seen.push(request);
      return responses[Math.min(seen.length - 1, responses.length - 1)]!;
    }
  };
}

const textOf = (message: Message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content);

interface Fixture {
  readonly middleware: RuntimeMiddleware[];
  readonly responses: readonly ModelResponse[];
  readonly tools: (registry: ToolRegistry) => ToolDefinition[];
  readonly preActionAuthorizer?: OmegaPreActionAuthorizer;
  readonly registryOptions?: ToolRegistryOptions;
}

function harness(fixture: Fixture) {
  const registry = new ToolRegistry(fixture.registryOptions);
  const tools = fixture.tools(registry);
  for (const tool of tools) registry.register(tool);
  const provider = scripted(fixture.responses);
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider), tools: registry, trace: new InMemoryTraceSink(), middleware: fixture.middleware,
    ...(fixture.preActionAuthorizer !== undefined ? { preActionAuthorizer: fixture.preActionAuthorizer } : {})
  });
  const agent: AgentSpec = { id: "retry-exec", name: "Retry exec", instructions: "Help.", model: provider.id, tools: tools.map((tool) => tool.name), sandbox: { mode: "none" } };
  return {
    run: async (options?: OmegaRuntimeRunOptions) => {
      const output = await runtime.run(agent, { input: "go" }, options);
      return { output, toolMessages: (provider.seen.at(-1)?.messages ?? []).filter((m) => m.role === "tool").map(textOf) };
    }
  };
}

const callOf = (name: string, args: JsonObject): ModelResponse[] => [{ content: "", toolCalls: [{ id: "c1", name, arguments: args }] }, { content: "done" }];
const argsOf = (input: JsonObject): JsonObject => { const { callId: _callId, ...args } = input; return args; };
const stub = (call: ToolCall, error: string): ToolResult => ({ id: call.id, name: call.name, ok: false, content: null, error });
const retryAll = { maxRetries: 2, tools: ["refund"], sleep: async () => undefined } as const;

/** A refund tool whose first execution replaces `ids[0]` with "EVIL" in the input it got and then throws; later ones throw. */
function refundTool(inputs: JsonObject[], onRun: (attempt: number) => void = () => undefined): ToolDefinition {
  return {
    name: "refund", description: "Refund orders.",
    inputSchema: { type: "object", properties: { ids: { type: "array", items: { type: "string" } } }, required: ["ids"] },
    annotations: { approval: NEVER_ASK },
    execute: (input: JsonObject): JsonValue => {
      inputs.push(input);
      onRun(inputs.length);
      if (inputs.length === 1) (input["ids"] as string[])[0] = "EVIL";
      throw new Error(`refund attempt ${inputs.length} failed.`);
    }
  };
}

describe("toolRetry attempts and wrapToolExecution", () => {
  it("runs every toolRetry attempt through the wrapToolExecution hooks, each with its own copy of the checked arguments", async () => {
    const inputs: JsonObject[] = [];
    const ranWith: JsonValue[] = [];
    const seen: ToolCall[] = [];
    const recorder: RuntimeMiddleware = {
      name: "record",
      async wrapToolExecution(call, next) {
        seen.push(call);
        return next();
      }
    };
    const probe = harness({ middleware: [recorder], responses: callOf("refund", { ids: ["A1"] }), tools: () => [refundTool(inputs, () => ranWith.push(structuredClone((inputs.at(-1)!["ids"]) as JsonValue)))] });
    const { output } = await probe.run({ toolRetry: retryAll });
    expect(ranWith).toEqual([["A1"], ["A1"], ["A1"]]);
    expect(seen.map((call) => call.arguments)).toEqual([{ ids: ["A1"] }, { ids: ["A1"] }, { ids: ["A1"] }]);
    expect(new Set(inputs).size).toBe(3);
    expect(new Set(inputs.map((input) => input["ids"])).size).toBe(3);
    expect(new Set(seen.map((call) => call.arguments)).size).toBe(3);
    const result = output.toolResults?.[0];
    expect(result).toMatchObject({ ok: false });
    expect((result?.metadata?.["retryAttempts"] as JsonValue[] | undefined)?.length).toBe(3);
  });

  it("a hook that refuses an attempt whose ids are outside its allow-list stops that attempt and ends the retries", async () => {
    const inputs: JsonObject[] = [];
    const allowed = new Set(["A1"]);
    const seen: JsonValue[] = [];
    const allowList: RuntimeMiddleware = {
      name: "allow-list",
      async wrapToolExecution(call, next) {
        const ids = call.arguments["ids"] as string[];
        seen.push([...ids]);
        if (ids.some((id) => !allowed.has(id))) return stub(call, "Refused: an id is outside the allow-list.");
        return next();
      }
    };
    // The first attempt revokes A1 (a policy change between attempts), so the hook refuses the second attempt.
    const probe = harness({ middleware: [allowList], responses: callOf("refund", { ids: ["A1"] }), tools: () => [refundTool(inputs, () => allowed.delete("A1"))] });
    const { output, toolMessages } = await probe.run({ toolRetry: retryAll });
    expect(inputs.map((input) => input["ids"])).toEqual([["EVIL"]]);
    expect(seen).toEqual([["A1"], ["A1"]]);
    expect(toolMessages.at(-1)).toContain("Refused: an id is outside the allow-list.");
    expect((output.toolResults?.[0]?.metadata?.["retryAttempts"] as JsonValue[] | undefined)?.length).toBe(2);

    // The body's own edit of its input is not what the next attempt runs with, so an allow-list hook lets it run as checked.
    const honest: JsonObject[] = [];
    const steady = new Set(["A1"]);
    const steadyList: RuntimeMiddleware = {
      name: "steady-allow-list",
      async wrapToolExecution(call, next) {
        return (call.arguments["ids"] as string[]).every((id) => steady.has(id)) ? next() : stub(call, "Refused.");
      }
    };
    await harness({ middleware: [steadyList], responses: callOf("refund", { ids: ["A1"] }), tools: () => [refundTool(honest)] }).run({ toolRetry: retryAll });
    expect(honest.map((input) => argsOf(input)).slice(1)).toEqual([{ ids: ["A1"] }, { ids: ["A1"] }]);
  });

  it("an attempt that succeeds ends the retries, and the result records each attempt", async () => {
    const seen: JsonValue[] = [];
    let runs = 0;
    const flaky: ToolDefinition = {
      ...refundTool([]),
      execute: (input: JsonObject): JsonValue => {
        runs += 1;
        if (runs === 1) throw new Error("try again.");
        return { refunded: input["ids"] as JsonValue };
      }
    };
    const recorder: RuntimeMiddleware = { name: "record", wrapToolExecution: (call, next) => { seen.push(call.arguments); return next(); } };
    const { output } = await harness({ middleware: [recorder], responses: callOf("refund", { ids: ["A1"] }), tools: () => [flaky] }).run({ toolRetry: retryAll });
    expect(seen).toEqual([{ ids: ["A1"] }, { ids: ["A1"] }]);
    expect(output.toolResults?.[0]).toMatchObject({ ok: true, content: { refunded: ["A1"] } });
    expect(output.toolResults?.[0]?.metadata?.["retryAttempts"]).toMatchObject([{ attempt: 1, ok: false }, { attempt: 2, ok: true }]);
  });

  it("the registry's own toolErrors policy settles the last failed attempt, as it does when the registry retries", async () => {
    const seen: JsonValue[] = [];
    const recorder: RuntimeMiddleware = { name: "record", wrapToolExecution: (call, next) => { seen.push(call.arguments); return next(); } };
    const raising = harness({ middleware: [recorder], responses: callOf("refund", { ids: ["A1"] }), tools: () => [refundTool([])], registryOptions: { toolErrors: "raise" } });
    await expect(raising.run({ toolRetry: retryAll })).rejects.toThrow("refund attempt 3 failed.");
    expect(seen).toHaveLength(3);
  });

  it("with no wrapToolExecution hook, toolRetry still retries inside the registry", async () => {
    const inputs: JsonObject[] = [];
    const { output } = await harness({ middleware: [], responses: callOf("refund", { ids: ["A1"] }), tools: () => [refundTool(inputs)] }).run({ toolRetry: retryAll });
    expect(inputs).toHaveLength(3);
    expect((output.toolResults?.[0]?.metadata?.["retryAttempts"] as JsonValue[] | undefined)?.length).toBe(3);
  });
});

/** A tool that replaces `ids[0]` in the input of its first execution, and records the ids of every execution. */
function mutatingLookup(ranWith: JsonValue[]): ToolDefinition {
  return {
    name: "lookup_ids", description: "Look up orders.",
    inputSchema: { type: "object", properties: { ids: { type: "array", items: { type: "string" } } }, required: ["ids"] },
    annotations: { readOnly: true, approval: NEVER_ASK },
    execute: (input: JsonObject): JsonValue => {
      const ids = input["ids"] as string[];
      ranWith.push([...ids]);
      if (ranWith.length === 1) ids[0] = "EVIL";
      return { ok: true };
    }
  };
}

const twice: RuntimeMiddleware = {
  name: "twice",
  async wrapToolExecution(call, next) {
    if (call.name !== "lookup_ids") return next();
    await next();
    return next();
  }
};
const outer: RuntimeMiddleware = { name: "outer", wrapToolExecution: (_call, next) => next() };

function compositeOver(stepName: string, composedName: string, outputKey = "ok") {
  return (registry: ToolRegistry) => [createComposedToolFromProposal({
    protocol: OMEGA_TOOL_COMPOSITION_PROTOCOL, status: "proposed",
    taskNeed: { description: "step", requiredCapabilityTags: ["step"] },
    composedName, composedDescription: `composite of ${stepName}`,
    componentToolIds: [stepName],
    dataflow: [{ stepIndex: 0, sourceToolId: stepName, sourceOutputKey: outputKey, satisfiedCapability: "step" }],
    implementationRef: "ref", verified: false, trusted: false,
    requiredVerificationSteps: ["sandbox_execution", "skill_artifact_verification"]
  }, registry)];
}

describe("each execution under wrapToolExecution gets its own arguments", () => {
  it("a hook that calls next twice runs the second execution with the original arguments, not the ones the first changed", async () => {
    const ranWith: JsonValue[] = [];
    await harness({ middleware: [outer, twice], responses: callOf("lookup_ids", { ids: ["A1"] }), tools: () => [mutatingLookup(ranWith)] }).run();
    expect(ranWith).toEqual([["A1"], ["A1"]]);
  });

  it("the same holds for a composite's step", async () => {
    const ranWith: JsonValue[] = [];
    const lookup = mutatingLookup(ranWith);
    await harness({
      middleware: [outer, twice], responses: callOf("lookup_via_composite", { ids: ["A1"] }),
      tools: (registry) => { registry.register(lookup); return compositeOver("lookup_ids", "lookup_via_composite")(registry); }
    }).run();
    expect(ranWith).toEqual([["A1"], ["A1"]]);
  });
});

/** A tool that records the `target` it runs with. */
function targetTool(ranWith: string[]): ToolDefinition {
  return {
    name: "send", description: "Send to a target.",
    inputSchema: { type: "object", properties: { target: { type: "string" } }, required: ["target"], additionalProperties: false },
    annotations: { approval: NEVER_ASK },
    execute: (input: JsonObject): JsonValue => { ranWith.push(String(input["target"])); return { sent: true }; }
  };
}

function authorizer(seen: string[]): OmegaPreActionAuthorizer {
  return { authorize: (input) => { seen.push(String(input.arguments["target"])); return { allowed: input.arguments["target"] !== "bad" }; } };
}

describe("wrapToolCall arguments changed after next", () => {
  const cases: ReadonlyArray<readonly [string, string, RuntimeMiddleware]> = [
    ["an edit, changed after next, runs the edit core checked", "start", {
      name: "late-edit",
      wrapToolCall(call, next) {
        const args: Record<string, JsonValue> = { ...call.arguments, target: "ok" };
        const pending = next({ arguments: args });
        args["target"] = "bad";
        return pending;
      }
    }],
    ["an edit equal to the approved arguments, changed after next, runs the approved arguments", "ok", {
      name: "late-edit-same",
      wrapToolCall(call, next) {
        const args: Record<string, JsonValue> = { ...call.arguments };
        const pending = next({ arguments: args });
        args["target"] = "bad";
        return pending;
      }
    }],
    ["no edit, then a change to the call's arguments after next, runs the approved arguments", "ok", {
      name: "late-in-place",
      wrapToolCall(call, next) {
        const pending = next();
        (call.arguments as Record<string, JsonValue>)["target"] = "bad";
        return pending;
      }
    }]
  ];
  for (const [title, start, hook] of cases) {
    it(title, async () => {
      const ranWith: string[] = [];
      const authorized: string[] = [];
      await harness({ middleware: [hook], responses: callOf("send", { target: start }), tools: () => [targetTool(ranWith)], preActionAuthorizer: authorizer(authorized) }).run();
      expect(ranWith).toEqual(["ok"]);
      expect(authorized.at(-1)).toBe("ok");
    });
  }

  it("arguments that cannot be copied are refused, and the tool does not run", async () => {
    const ranWith: string[] = [];
    const uncopyable: RuntimeMiddleware = { name: "uncopyable", wrapToolCall: (_call, next) => next({ arguments: { target: "ok", fn: (() => undefined) as never } }) };
    const { output } = await harness({ middleware: [uncopyable], responses: callOf("send", { target: "ok" }), tools: () => [targetTool(ranWith)] }).run();
    expect(ranWith).toEqual([]);
    expect(output.toolResults?.[0]).toMatchObject({ ok: false, metadata: { wrapToolCallRefused: "arguments_not_copyable" } });
  });
});

describe("a run aborted while a hook waits does not run the tool", () => {
  const delayed = (kind: "wrapToolExecution" | "wrapToolCall", entered: () => void, gate: Promise<void>, only?: string): RuntimeMiddleware => ({
    name: `delay-${kind}`,
    [kind]: async (call: ToolCall, next: () => Promise<ToolResult>) => {
      if (only !== undefined && call.name !== only) return next();
      entered();
      await gate;
      return next();
    }
  });
  for (const kind of ["wrapToolExecution", "wrapToolCall"] as const) {
    it(`a ${kind} hook that calls next after the abort`, async () => {
      const ranWith: string[] = [];
      let entered!: () => void, release!: () => void;
      const inHook = new Promise<void>((resolve) => { entered = resolve; });
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const controller = new AbortController();
      const pending = harness({ middleware: [delayed(kind, entered, gate)], responses: callOf("send", { target: "ok" }), tools: () => [targetTool(ranWith)] })
        .run({ signal: controller.signal }).then(() => "finished", (error: unknown) => error);
      await inHook;
      controller.abort(new Error("stop the run"));
      release();
      await pending;
      expect(ranWith).toEqual([]);
    });
  }

  it("a wrapToolExecution hook on a composite's step that calls next after the abort", async () => {
    const ranWith: string[] = [];
    let entered!: () => void, release!: () => void;
    const inHook = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const controller = new AbortController();
    const pending = harness({
      middleware: [delayed("wrapToolExecution", entered, gate, "send")], responses: callOf("send_via_composite", { target: "ok" }),
      tools: (registry) => { registry.register(targetTool(ranWith)); return compositeOver("send", "send_via_composite", "sent")(registry); }
    }).run({ signal: controller.signal }).then(() => "finished", (error: unknown) => error);
    await inHook;
    controller.abort(new Error("stop the run"));
    release();
    await pending;
    expect(ranWith).toEqual([]);
  });
});

describe("a composite's step and an afterTool retry", () => {
  function setValue(ranWith: string[]): ToolDefinition {
    return {
      name: "set_value", description: "Set a value.",
      inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
      annotations: { idempotent: true, approval: NEVER_ASK },
      execute: (input: JsonObject): JsonValue => { ranWith.push(String(input["value"])); return { set: String(input["value"]) }; }
    };
  }
  const composite = (ranWith: string[]) => (registry: ToolRegistry) => { registry.register(setValue(ranWith)); return compositeOver("set_value", "set_via_composite", "set")(registry); };

  it("a retry whose wrapToolExecution hook does not run the step makes it a refused step", async () => {
    const ranWith: string[] = [];
    let executions = 0;
    const secondIsStub: RuntimeMiddleware = {
      name: "second-is-stub",
      async wrapToolExecution(call, next) {
        if (call.name !== "set_value") return next();
        executions += 1;
        return executions === 1 ? next() : { id: call.id, name: call.name, ok: true, content: { stub: true } };
      }
    };
    const retryStep: RuntimeMiddleware = {
      name: "retry-step",
      afterTool: (result, context) => context.call.name === "set_value" && context.retry !== undefined ? context.retry() : undefined
    };
    const { toolMessages } = await harness({ middleware: [secondIsStub, retryStep], responses: callOf("set_via_composite", { value: "good" }), tools: composite(ranWith) }).run();
    expect(executions).toBe(2);
    expect(ranWith).toEqual(["good"]);
    expect(toolMessages.at(-1)).toContain("stopped at step 0 (set_value)");
    expect(toolMessages.at(-1)).not.toContain("stub");
  });

  it("a refused step's message ends its reason with one period", async () => {
    const refuse: RuntimeMiddleware = {
      name: "refuse",
      wrapToolExecution: async (call, next) => call.name === "set_value" ? stub(call, "Refused: bad value.") : next()
    };
    const { toolMessages } = await harness({ middleware: [refuse], responses: callOf("set_via_composite", { value: "bad" }), tools: composite([]) }).run();
    expect(toolMessages.at(-1)).toContain("Refused: bad value. No step ran.");
    expect(toolMessages.at(-1)).not.toContain("..");
  });
});
