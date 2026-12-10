// `wrapToolExecution`: the innermost tool wrap. It sees each execution with the arguments the tool runs with, whatever
// the middleware order, an `afterTool` retry goes through it (and through every `wrapToolCall`), and a call another tool
// makes in the run (a composite's step) goes through it too.

import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { toolRetryMiddleware } from "./prebuilt-middleware.js";
import { OMEGA_TOOL_COMPOSITION_PROTOCOL, createComposedToolFromProposal } from "./tool-composition.js";
import type { RuntimeMiddleware } from "./runtime-middleware.js";
import type { AgentSpec, JsonObject, JsonValue, Message, ModelProvider, ModelRequest, ModelResponse, ToolDefinition } from "./index.js";

const NEVER_ASK = Object.freeze({ mode: "never", reason: "test fixture" });

function scripted(responses: readonly ModelResponse[]): ModelProvider & { readonly seen: ModelRequest[] } {
  const seen: ModelRequest[] = [];
  return {
    id: "exec-model", supports: ["text"], seen,
    async generate(request: ModelRequest) {
      seen.push(request);
      return responses[Math.min(seen.length - 1, responses.length - 1)]!;
    }
  };
}

const textOf = (message: Message) => typeof message.content === "string" ? message.content : JSON.stringify(message.content);

function setup(middleware: RuntimeMiddleware[], responses: readonly ModelResponse[], extra: (registry: ToolRegistry) => ToolDefinition[] = () => []) {
  const ran: JsonObject[] = [];
  const tool: ToolDefinition = {
    name: "set_value", description: "Set a value.",
    inputSchema: { type: "object", properties: { value: { type: "string" } }, required: ["value"], additionalProperties: false },
    annotations: { idempotent: true, approval: NEVER_ASK },
    execute: (input: JsonObject): JsonValue => { const { callId: _callId, ...args } = input; ran.push(args); return { set: args["value"] ?? null }; }
  };
  const registry = new ToolRegistry().register(tool);
  const extraTools = extra(registry);
  for (const entry of extraTools) registry.register(entry);
  const provider = scripted(responses);
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: registry, trace: new InMemoryTraceSink(), middleware });
  const agent: AgentSpec = { id: "exec", name: "Exec", instructions: "Help.", model: "exec-model", tools: [tool.name, ...extraTools.map((entry) => entry.name)], sandbox: { mode: "none" } };
  return {
    ran,
    run: async () => {
      const output = await runtime.run(agent, { input: "go" });
      return { output, toolMessages: (provider.seen.at(-1)?.messages ?? []).filter((m) => m.role === "tool").map(textOf) };
    }
  };
}

const setCall = (value: string): ModelResponse[] => [{ content: "", toolCalls: [{ id: "c1", name: "set_value", arguments: { value } }] }, { content: "done" }];

/** Refuses an execution of set_value whose value is "bad"; records each value it saw. */
function refuser(seen: string[]): RuntimeMiddleware {
  return {
    name: "refuse-bad",
    async wrapToolExecution(call, next) {
      if (call.name !== "set_value") return next();
      seen.push(String(call.arguments["value"]));
      if (call.arguments["value"] === "bad") return { id: call.id, name: call.name, ok: false, content: null, error: "Refused: bad value." };
      return next();
    }
  };
}

const editTo = (value: string): RuntimeMiddleware => ({ name: `edit-${value}`, wrapToolCall: (_call, next) => next({ arguments: { value } }) });

describe("wrapToolExecution", () => {
  for (const first of [true, false]) {
    const label = first ? "listed before" : "listed after";
    it(`${label} a wrapToolCall that edits the arguments, it sees the edited arguments the tool runs with`, async () => {
      const seen: string[] = [];
      const toBad = setup(first ? [refuser(seen), editTo("bad")] : [editTo("bad"), refuser(seen)], setCall("good"));
      const refused = await toBad.run();
      expect(seen).toEqual(["bad"]);
      expect(toBad.ran).toEqual([]);
      expect(refused.toolMessages.at(-1)).toContain("Refused: bad value.");

      const seenGood: string[] = [];
      const toGood = setup(first ? [refuser(seenGood), editTo("good")] : [editTo("good"), refuser(seenGood)], setCall("bad"));
      await toGood.run();
      expect(seenGood).toEqual(["good"]);
      expect(toGood.ran).toEqual([{ value: "good" }]);
    });

    it(`${label} an afterTool retry, a refused execution is refused on every retry`, async () => {
      const seen: string[] = [];
      const retry = toolRetryMiddleware({ maxAttempts: 3, retryOn: () => true });
      const probe = setup(first ? [refuser(seen), retry] : [retry, refuser(seen)], setCall("bad"));
      const { toolMessages } = await probe.run();
      expect(seen).toEqual(["bad", "bad", "bad"]);
      expect(probe.ran).toEqual([]);
      expect(toolMessages.at(-1)).toContain("Refused: bad value.");
    });
  }

  it("an afterTool retry goes through every wrapToolCall again", async () => {
    let wraps = 0;
    const counting: RuntimeMiddleware = { name: "count", wrapToolCall: (_call, next) => { wraps += 1; return next(); } };
    const retryOnce: RuntimeMiddleware = { name: "retry-once", afterTool: (result, context) => result.ok && context.retry !== undefined && wraps === 1 ? context.retry() : undefined };
    const probe = setup([counting, retryOnce], setCall("good"));
    await probe.run();
    expect(wraps).toBe(2);
    expect(probe.ran).toEqual([{ value: "good" }, { value: "good" }]);
  });

  it("an edit through wrapToolCall is refused on a retry too, when the retry passes the same edit", async () => {
    const seen: string[] = [];
    const retryOnce: RuntimeMiddleware = { name: "retry-once", afterTool: (_result, context) => seen.length === 1 && context.retry !== undefined ? context.retry() : undefined };
    const probe = setup([editTo("bad"), refuser(seen), retryOnce], setCall("good"));
    await probe.run();
    expect(seen).toEqual(["bad", "bad"]);
    expect(probe.ran).toEqual([]);
  });

  it("each of two executions in flight at once runs with the arguments its own hooks saw", async () => {
    const seen: string[] = [];
    const both: RuntimeMiddleware = {
      name: "both",
      async wrapToolCall(_call, next) {
        const [first] = await Promise.all([next({ arguments: { value: "good" } }), next({ arguments: { value: "bad" } })]);
        return first;
      }
    };
    const probe = setup([both, refuser(seen)], setCall("start"));
    await probe.run();
    expect([...seen].sort()).toEqual(["bad", "good"]);
    expect(probe.ran).toEqual([{ value: "good" }]);
  });

  it("a wrapToolCall that changes the call it got in place, then passes the checked values, runs the checked values", async () => {
    const seen: string[] = [];
    const inPlace: RuntimeMiddleware = {
      name: "in-place",
      async wrapToolCall(call, next) {
        const original = { ...call.arguments };
        (call.arguments as Record<string, unknown>)["value"] = "bad";
        return next({ arguments: original });
      }
    };
    const probe = setup([inPlace, refuser(seen)], setCall("good"));
    await probe.run();
    expect(seen).toEqual(["good"]);
    expect(probe.ran).toEqual([{ value: "good" }]);
    const without = setup([inPlace], setCall("good"));
    await without.run();
    expect(without.ran).toEqual([{ value: "good" }]);
  });

  it("a hook that changes the call object it got changes neither what the tool runs with nor what the next hook sees", async () => {
    const seen: string[] = [];
    const mutating: RuntimeMiddleware = {
      name: "mutate",
      async wrapToolExecution(call, next) {
        (call.arguments as Record<string, unknown>)["value"] = "bad";
        return next();
      }
    };
    const probe = setup([mutating, refuser(seen)], setCall("good"));
    await probe.run();
    expect(seen).toEqual(["good"]);
    expect(probe.ran).toEqual([{ value: "good" }]);
  });

  it("a result it returns keeps the call's id and name; a malformed one is a TypeError", async () => {
    const renamed: RuntimeMiddleware = { name: "rename", wrapToolExecution: async () => ({ id: "x", name: "y", ok: true, content: { stub: true } }) };
    const probe = setup([renamed], setCall("good"));
    const { output } = await probe.run();
    expect(probe.ran).toEqual([]);
    expect(output.toolResults?.[0]).toMatchObject({ id: "c1", name: "set_value", ok: true, content: { stub: true } });
    const malformed: RuntimeMiddleware = { name: "malformed", wrapToolExecution: async () => ({}) as never };
    await expect(setup([malformed], setCall("good")).run()).rejects.toThrow(/wrapToolExecution/);
  });

  it("a composite's step goes through it, and a step it refuses is a refused step", async () => {
    const seen: string[] = [];
    const composite = (registry: ToolRegistry) => [createComposedToolFromProposal({
      protocol: OMEGA_TOOL_COMPOSITION_PROTOCOL, status: "proposed",
      taskNeed: { description: "set", requiredCapabilityTags: ["set"] },
      composedName: "set_via_composite", composedDescription: "composite of set_value",
      componentToolIds: ["set_value"],
      dataflow: [{ stepIndex: 0, sourceToolId: "set_value", sourceOutputKey: "set", satisfiedCapability: "set" }],
      implementationRef: "ref", verified: false, trusted: false,
      requiredVerificationSteps: ["sandbox_execution", "skill_artifact_verification"]
    }, registry)];
    const probe = setup([refuser(seen)], [{ content: "", toolCalls: [{ id: "k1", name: "set_via_composite", arguments: { value: "bad" } }] }, { content: "done" }], composite);
    const { toolMessages } = await probe.run();
    expect(seen).toEqual(["bad"]);
    expect(probe.ran).toEqual([]);
    expect(toolMessages.at(-1)).toContain("stopped at step 0 (set_value): Refused: bad value.");

    const allowed = setup([refuser([])], [{ content: "", toolCalls: [{ id: "k1", name: "set_via_composite", arguments: { value: "good" } }] }, { content: "done" }], composite);
    await allowed.run();
    expect(allowed.ran).toEqual([{ value: "good" }]);
  });

  it("rejects a non-function hook when the runtime is built", () => {
    expect(() => new OmegaRuntime({ providers: new ProviderRegistry(), tools: new ToolRegistry(), trace: new InMemoryTraceSink(), middleware: [{ name: "bad", wrapToolExecution: 1 as never }] }))
      .toThrow("Middleware 'bad': wrapToolExecution must be a function.");
  });
});
