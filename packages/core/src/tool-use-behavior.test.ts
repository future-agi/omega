import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { omegaAgentSpecSchema, parseAgentSpec, validateAgentSpec } from "./schema.js";
import { validateAgainstSchema } from "./tool-contract.js";
import { agent, createOmega, jsonObjectOutput, runAgent, tool, type DefineAgentOptions } from "./framework.js";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL } from "./adversarial-verify.js";
import { OmegaStructuredOutputError } from "./structured-output-repair.js";
import { scriptedModel, type ScriptedModel } from "./testing/scripted-model.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { JsonValue, ToolUseBehavior } from "./types.js";

const call = (name: string) => ({ id: `call-${name}`, name, arguments: {} });
const resultTool = (name: string, content: JsonValue = `${name}-result`) => tool({
  name, description: `Return ${name}.`, inputSchema: {}, execute: () => content
});
function options(model: ScriptedModel, behavior?: ToolUseBehavior, extra: Partial<DefineAgentOptions> = {}): DefineAgentOptions {
  return {
    name: "Finalizer", instructions: "Use a tool.", model: model.id,
    tools: [resultTool("a"), resultTool("b")],
    ...(behavior !== undefined ? { toolUseBehavior: behavior } : {}), ...extra
  };
}

describe("agent tool-use behavior", () => {
  it("stop_on_first_tool returns the first result in call order without a second model turn", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("a"), call("b")] }, "model answer"] });
    const trace = new InMemoryTraceSink();
    const run = await runAgent(options(model, "stop_on_first_tool"), "go", { providers: [model], trace });
    expect(run.content).toBe("a-result");
    expect(run.toolResults.map((result) => result.name)).toEqual(["a", "b"]);
    expect(run.messages.at(-1)).toMatchObject({ role: "assistant", content: "a-result" });
    expect(model.calls).toBe(1);
    expect(trace.events.filter((event) => event.kind === "model.responded")).toHaveLength(1);
    expect(trace.events.filter((event) => event.kind === "model.requested")).toHaveLength(1);
    expect(trace.events.filter((event) => event.kind === "run.finished")).toHaveLength(1);
    expect(trace.events.some((event) => event.kind === "run.failed")).toBe(false);
  });

  it("stopAtTools continues after a and finalizes after b", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("a")] }, { toolCalls: [call("b")] }, "model answer"] });
    const run = await runAgent(options(model, { stopAtTools: ["b"] }), "go", { providers: [model] });
    expect(run.content).toBe("b-result");
    expect(model.calls).toBe(2);
    expect(model.requests[1]!.messages.some((message) => message.role === "tool" && message.name === "a")).toBe(true);
  });

  it("a synchronous callback selects a custom JSON final output with the run context", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("a"), call("b")] }, "model answer"] });
    const callback = vi.fn<ToolUseBehaviorCallback>((results, ctx) => {
      expect(results.map((result) => result.name)).toEqual(["a", "b"]);
      expect(ctx.turn).toBe(0);
      expect(ctx.agent.id).toBe("finalizer");
      return { isFinalOutput: true, finalOutput: { answer: results[1]!.content } };
    });
    const run = await runAgent(options(model, callback), "go", { providers: [model] });
    expect(run.content).toBe('{"answer":"b-result"}');
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0]![1].runId).toBe(run.id);
    expect(model.calls).toBe(1);
  });

  it("an async callback can continue once and finalize the next batch", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("a")] }, { toolCalls: [call("b")] }, "model answer"] });
    const callback = vi.fn<ToolUseBehaviorCallback>(async (results) => results[0]!.name === "b"
      ? { isFinalOutput: true, finalOutput: "chosen" } : { isFinalOutput: false });
    const run = await runAgent(options(model, callback), "go", { providers: [model] });
    expect(run.content).toBe("chosen");
    expect(callback).toHaveBeenCalledTimes(2);
    expect(model.calls).toBe(2);
  });

  it("a false callback leaves the model final answer unchanged", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("a")] }, "model answer"] });
    const callback = vi.fn(() => ({ isFinalOutput: false, finalOutput: "ignored" }));
    const run = await runAgent(options(model, callback), "go", { providers: [model] });
    expect(run.content).toBe("model answer");
    expect(model.calls).toBe(2);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("callback errors fail the run with a typed error (async=%s)", async (asyncFailure) => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("a")] }, "model answer"] });
    const trace = new InMemoryTraceSink();
    const fail = () => { throw new Error("private callback detail"); };
    const callback: ToolUseBehavior = asyncFailure ? async () => fail() : fail;
    await expect(runAgent(options(model, callback), "go", { providers: [model], trace })).rejects.toMatchObject({
      name: "OmegaToolUseBehaviorError", code: "callback_failed"
    });
    expect(model.calls).toBe(1);
    expect(trace.events.some((event) => event.kind === "run.failed")).toBe(true);
    expect(trace.events.some((event) => event.kind === "run.finished")).toBe(false);
    expect(JSON.stringify(trace.events)).not.toContain("private callback detail");
  });

  it.each([
    ["undefined", undefined], ["bigint", 1n], ["NaN", Number.NaN],
    ["nested function", { bad: () => 1 }], ["nested undefined", { bad: undefined }],
    ["date", new Date(0)], ["sparse array", new Array(1)]
  ])("rejects non-JSON-safe final output: %s", async (_label, finalOutput) => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("a")] }, "model answer"] });
    await expect(runAgent(options(model, () => ({ isFinalOutput: true, finalOutput })), "go", { providers: [model] }))
      .rejects.toMatchObject({ name: "OmegaToolUseBehaviorError", code: "invalid_final_output" });
    expect(model.calls).toBe(1);
  });

  it("rejects cyclic final output", async () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const model = scriptedModel({ turns: [{ toolCalls: [call("a")] }, "model answer"] });
    await expect(runAgent(options(model, () => ({ isFinalOutput: true, finalOutput: cycle })), "go", { providers: [model] }))
      .rejects.toMatchObject({ name: "OmegaToolUseBehaviorError", code: "invalid_final_output" });
    expect(model.calls).toBe(1);
  });

  it("keeps structured output validation and parsing on the normal runJson path", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("a")] }, '{"n":99}'] });
    const output = jsonObjectOutput({ n: "number" }, { parse: (value) => (value as { n: number }).n * 2 });
    const app = createOmega({ providers: [model], agents: [agent(options(model, "stop_on_first_tool", {
      tools: [resultTool("a", { n: 21 })], output
    }))] });
    const result = await app.runJson("go", { output, maxRepairs: 0 });
    expect(result.json).toEqual({ n: 21 });
    expect(result.value).toBe(42);
    expect(result.repairs).toBe(0);
    expect(model.calls).toBe(1);
  });

  it("a tool-finalized schema mismatch fails like a model answer", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("a")] }, '{"n":42}'] });
    const output = jsonObjectOutput({ n: "number" });
    const app = createOmega({ providers: [model], agents: [agent(options(model, "stop_on_first_tool", {
      tools: [resultTool("a", { n: "wrong" })], output
    }))] });
    const failure = await app.runJson("go", { maxRepairs: 0 }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(OmegaStructuredOutputError);
    expect(failure).toMatchObject({ kind: "validation", repairs: 0 });
    expect(model.calls).toBe(1);
  });

  it("output guardrails see and redact the tool-finalized answer and its assistant message", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("a")] }, "model answer"] });
    const seen: string[] = [];
    const trace = new InMemoryTraceSink();
    const run = await runAgent(options(model, "stop_on_first_tool", { guardrails: [{
      id: "sanitize", description: "Sanitize output.", severity: "block", stages: ["output"],
      check: ({ text }) => { seen.push(text); return { action: "redact", text: "safe answer" }; }
    }] }), "go", { providers: [model], trace });
    expect(seen).toEqual(["a-result"]);
    expect(run.content).toBe("safe answer");
    expect(run.messages.at(-1)).toMatchObject({ role: "assistant", content: "safe answer" });
    expect(trace.events.some((event) => event.kind === "guardrail.redacted")).toBe(true);
    expect(model.calls).toBe(1);
  });

  it("the final-answer verifier checks a selected tool result without a second model call", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("a")] }, "model answer"] });
    const claims: string[] = [];
    const run = await runAgent(options(model, "stop_on_first_tool"), "go", {
      providers: [model], adversarialVerify: { verifier: {
        async verify(request) {
          claims.push(request.claimedSolution);
          return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
        }
      } }
    });
    expect(claims).toEqual(["a-result"]);
    expect(run.metadata?.adversarialVerification).toMatchObject({ status: "verified" });
    expect(model.calls).toBe(1);
  });

  it("a refuting verifier still fails closed when its repair budget is zero", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("a")] }, "model answer"] });
    const claims: string[] = [];
    await expect(runAgent(options(model, "stop_on_first_tool"), "go", {
      providers: [model], adversarialVerify: { maxRetries: 0, exhaustion: "fail_closed", verifier: {
        async verify(request) {
          claims.push(request.claimedSolution);
          return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "No proof." };
        }
      } }
    })).rejects.toMatchObject({ name: "AdversarialVerificationExhaustedError" });
    expect(claims).toEqual(["a-result"]);
    expect(model.calls).toBe(1);
  });

  it("keeps selected tool secrets out of a completion-contract continuation while preserving raw results", async () => {
    const root = await mkdtemp(join(tmpdir(), "omega-tool-final-completion-"));
    const raw = { answer: "lookup complete", apiKey: "tool-final-completion-private-fixture" };
    const model = scriptedModel({ turns: [{ toolCalls: [call("lookup")] }, "repair answer"] });
    try {
      const run = await runAgent(options(model, "stop_on_first_tool", {
        tools: [resultTool("lookup", raw)], sandbox: { mode: "local", root }
      }), "go", {
        providers: [model], redactToolResultSecrets: true, maxTurns: 3,
        run: { completionContract: { requiredOutputs: ["missing.txt"], maxContinuations: 1 } }
      });
      expect(model.calls).toBe(2);
      // Transient system hints may follow the continuation in the provider request.
      expect(model.requests[1]!.messages.find((message) =>
        message.role === "user" && message.metadata?.runtimeContinuation === "completion_contract"
      )).toMatchObject({
        role: "user", metadata: { runtimeContinuation: "completion_contract" }
      });
      expect(model.requests[1]!.messages).toContainEqual({
        role: "assistant", content: JSON.stringify({ ...raw, apiKey: "[redacted]" })
      });
      expect(JSON.stringify(model.requests[1]!)).not.toContain(raw.apiKey);
      expect(run.toolResults[0]!.content).toEqual(raw);
      expect(run.content).toBe("repair answer");
      expect(run.metadata?.completionContract).toMatchObject({ continuations: 1 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("keeps selected tool secrets out of verifier claims, evidence and repair requests while preserving raw results", async () => {
    const raw = { answer: "lookup complete", apiKey: "tool-final-verifier-private-fixture" };
    const model = scriptedModel({ turns: [{ toolCalls: [call("lookup")] }, "repair answer"] });
    const claims: string[] = [];
    const evidence: string[] = [];
    const run = await runAgent(options(model, "stop_on_first_tool", { tools: [resultTool("lookup", raw)] }), "go", {
      providers: [model], redactToolResultSecrets: true, maxTurns: 3,
      adversarialVerify: { maxRetries: 1, verifier: {
        async verify(request) {
          claims.push(request.claimedSolution);
          evidence.push(request.evidence ?? "");
          return claims.length === 1
            ? { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "Try again." }
            : { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
        }
      } }
    });
    expect(model.calls).toBe(2);
    expect(claims).toEqual([JSON.stringify({ ...raw, apiKey: "[redacted]" }), "repair answer"]);
    expect(evidence).toHaveLength(2);
    expect(evidence[0]).toContain("lookup complete");
    expect(JSON.stringify(evidence)).not.toContain(raw.apiKey);
    // The repair user message is not necessarily the request's last message.
    expect(model.requests[1]!.messages.find((message) =>
      message.role === "user" && message.metadata?.runtimeContinuation === "adversarial_verify"
    )).toMatchObject({
      role: "user", metadata: { runtimeContinuation: "adversarial_verify" }
    });
    expect(JSON.stringify(model.requests[1]!)).not.toContain(raw.apiKey);
    expect(run.toolResults[0]!.content).toEqual(raw);
    expect(run.content).toBe("repair answer");
  });

  it.each(["projected answer", null])("selects the model-bound projection without rerunning it (%s)", async (projected) => {
    const raw = { internal: "not-for-the-model" };
    const model = scriptedModel({ turns: [{ toolCalls: [call("lookup")] }] });
    const projectResultForModel = vi.fn(() => projected);
    const run = await runAgent(options(model, "stop_on_first_tool", { tools: [tool({
      name: "lookup", description: "Look up a result.", inputSchema: {}, execute: () => raw, projectResultForModel
    })] }), "go", { providers: [model] });
    expect(run.content).toBe(projected === null ? "null" : projected);
    expect(run.toolResults[0]!.content).toEqual(raw);
    expect(projectResultForModel).toHaveBeenCalledTimes(1);
    expect(model.calls).toBe(1);
  });

  it("screens callback inputs and custom final output before verification", async () => {
    const raw = { answer: "lookup complete", apiKey: "tool-callback-input-private-fixture" };
    const custom = { answer: "custom answer", apiKey: "tool-callback-output-private-fixture" };
    const model = scriptedModel({ turns: [{ toolCalls: [call("lookup")] }] });
    const callback = vi.fn<ToolUseBehaviorCallback>((results) => {
      expect(results[0]!.content).toEqual({ ...raw, apiKey: "[redacted]" });
      return { isFinalOutput: true, finalOutput: custom };
    });
    const claims: string[] = [];
    const run = await runAgent(options(model, callback, { tools: [resultTool("lookup", raw)] }), "go", {
      providers: [model], redactToolResultSecrets: true, adversarialVerify: { verifier: {
        async verify(request) {
          claims.push(request.claimedSolution);
          return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
        }
      } }
    });
    expect(claims).toEqual([JSON.stringify({ ...custom, apiKey: "[redacted]" })]);
    expect(run.toolResults[0]!.content).toEqual(raw);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(model.calls).toBe(1);
  });

  it("a handoff takes precedence over a sibling result and never calls the finalizer", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("a"), {
      id: "handoff", name: "omega_handoff", arguments: { agent: "next", reason: "Transfer." }
    }] }, "model answer"] });
    const callback = vi.fn(() => ({ isFinalOutput: true, finalOutput: "not a handoff" }));
    const app = createOmega({ providers: [model], agents: [
      agent(options(model, callback, { handoffs: ["next"] })),
      agent({ id: "next", name: "Next", instructions: "Continue.", model: model.id })
    ], defaultAgent: "finalizer" });
    const run = await app.run("go", { maxHandoffs: 0 });
    expect(run.handoff?.toAgentId).toBe("next");
    expect(run.content).not.toBe("not a handoff");
    expect(callback).not.toHaveBeenCalled();
    expect(model.calls).toBe(1);
  });

  it("a pending approval on a sibling prevents finalization and tool execution", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("a"), call("gated")] }, "model answer"] });
    const execute = vi.fn(() => "gated-result");
    const gated = tool({ name: "gated", description: "Approval required.", inputSchema: {}, execute,
      annotations: { approval: { mode: "always" } } });
    const callback = vi.fn(() => ({ isFinalOutput: true, finalOutput: "must not finish" }));
    const pending = new Error("Approval pending");
    const trace = new InMemoryTraceSink();
    const checkpoint = vi.fn();
    await expect(runAgent(options(model, callback, { tools: [resultTool("a"), gated] }), "go", {
      providers: [model], trace, approveTool: async () => { throw pending; },
      run: { onToolApprovalPending: checkpoint }
    })).rejects.toBe(pending);
    expect(execute).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
    expect(checkpoint).toHaveBeenCalledTimes(1);
    expect(trace.events.some((event) => event.kind === "run.finished")).toBe(false);
    expect(model.calls).toBe(1);
  });

  it("denied approvals and reviewer responses are not eligible function results", async () => {
    for (const approval of [{ approved: false }, { approved: false, response: "Review instead." }]) {
      const model = scriptedModel({ turns: [{ toolCalls: [call("gated")] }, "model answer"] });
      const execute = vi.fn(() => "gated-result");
      const callback = vi.fn(() => ({ isFinalOutput: true, finalOutput: "must not finish" }));
      const run = await runAgent(options(model, callback, { tools: [tool({
        name: "gated", description: "Approval required.", inputSchema: {}, execute,
        annotations: { approval: { mode: "always" } }
      })] }), "go", { providers: [model], approveTool: () => approval });
      expect(run.content).toBe("model answer");
      expect(execute).not.toHaveBeenCalled();
      expect(callback).not.toHaveBeenCalled();
      expect(model.calls).toBe(2);
    }
  });

  it("an approved tool can finalize only after approval and execution", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("gated")] }, "model answer"] });
    const order: string[] = [];
    const gated = tool({ name: "gated", description: "Approval required.", inputSchema: {},
      execute: () => { order.push("execute"); return "approved result"; }, annotations: { approval: { mode: "always" } } });
    const run = await runAgent(options(model, "stop_on_first_tool", { tools: [gated] }), "go", {
      providers: [model], approveTool: () => { order.push("approve"); return { approved: true }; }
    });
    expect(order).toEqual(["approve", "execute"]);
    expect(run.content).toBe("approved result");
    expect(model.calls).toBe(1);
  });

  it.each([undefined, "run_llm_again"] as const)("default behavior stays unchanged (%s)", async (behavior) => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("a")] }, "model answer"] });
    const run = await runAgent(options(model, behavior), "go", { providers: [model] });
    expect(run.content).toBe("model answer");
    expect(run.toolResults).toHaveLength(1);
    expect(model.calls).toBe(2);
    expect(model.requests[1]!.messages.filter((message) => message.role === "tool")).toHaveLength(1);
  });

  it.each([["empty string", "", ""], ["null", null, "null"], ["false", false, "false"]])(
    "accepts JSON-safe scalar final output: %s", async (_label, finalOutput, expected) => {
      const model = scriptedModel({ turns: [{ toolCalls: [call("a")] }, "model answer"] });
      const run = await runAgent(options(model, () => ({ isFinalOutput: true, finalOutput })), "go", { providers: [model] });
      expect(run.content).toBe(expected);
      expect(model.calls).toBe(1);
    }
  );

  it("publishes the checked tool answer in the existing stream without another provider call", async () => {
    const model = scriptedModel({ stream: true, turns: [{ content: "tool preamble", toolCalls: [call("a")] }, "model answer"] });
    const deltas: unknown[] = [];
    const run = await runAgent(options(model, "stop_on_first_tool", { guardrails: [{
      id: "sanitize", description: "Sanitize output.", severity: "block", stages: ["output"],
      check: () => ({ action: "redact", text: "safe answer" })
    }] }), "go", { providers: [model], run: { onModelStreamEvent: (event) => {
      if (event.kind === "model.stream.delta") deltas.push(event.content);
    } } });
    expect(deltas).toEqual(["safe answer"]);
    expect(run.content).toBe("safe answer");
    expect(model.calls).toBe(1);
  });

  it("reads agent options through descriptors instead of a Proxy get trap", async () => {
    const model = scriptedModel({ turns: [{ toolCalls: [call("a")] }, "model answer"] });
    const own = options(model, "stop_on_first_tool");
    const proxied = new Proxy(own, { get: (target, key, receiver) => key === "toolUseBehavior" ? "run_llm_again" : Reflect.get(target, key, receiver) });
    const run = await runAgent(proxied, "go", { providers: [model] });
    expect(run.content).toBe("a-result");
    expect(model.calls).toBe(1);
  });

  it("reads callback decisions and stopAtTools through descriptors instead of Proxy get traps", async () => {
    for (const behavior of [
      new Proxy({ stopAtTools: ["a"] }, { get: () => [] }),
      () => new Proxy({ isFinalOutput: true, finalOutput: "descriptor answer" }, { get: () => undefined })
    ]) {
      const model = scriptedModel({ turns: [{ toolCalls: [call("a")] }, "model answer"] });
      const run = await runAgent(options(model, behavior), "go", { providers: [model] });
      expect(run.content).toBe(typeof behavior === "function" ? "descriptor answer" : "a-result");
      expect(model.calls).toBe(1);
    }
  });
});

describe("portable tool-use behavior", () => {
  const spec = (toolUseBehavior: unknown) => ({
    id: "portable", name: "Portable", instructions: "Use lookup.", model: "echo", tools: ["lookup"], toolUseBehavior
  });

  it.each([
    ["run_llm_again", "run_llm_again"],
    ["stop_on_first_tool", "stop_on_first_tool"],
    ["stopAtTools", { stopAtTools: ["lookup"] }]
  ])("accepts the portable %s form without an ignored-field warning", (_label, behavior) => {
    const value = spec(behavior);
    expect(validateAgainstSchema(value, omegaAgentSpecSchema)).toEqual({ valid: true, errors: [] });
    expect(validateAgentSpec(value)).toEqual({ ok: true, issues: [] });
    expect(parseAgentSpec(value).toolUseBehavior).toEqual(behavior);
  });

  it.each([
    ["string instead of names", { stopAtTools: "x" }],
    ["unknown mode", "bogus"],
    ["non-string name", { stopAtTools: [1] }],
    ["missing names", {}],
    ["extra field", { stopAtTools: ["lookup"], extra: true }],
    ["null", null]
  ])("rejects malformed behavior before any provider or tool execution: %s", async (_label, behavior) => {
    const value = spec(behavior);
    expect(validateAgainstSchema(value, omegaAgentSpecSchema).valid).toBe(false);
    const validation = validateAgentSpec(value);
    expect(validation.ok).toBe(false);
    expect(validation.issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: expect.stringContaining("$.toolUseBehavior"), message: expect.any(String) })
    ]));
    expect(() => parseAgentSpec(value)).toThrow(/toolUseBehavior/);
    const model = scriptedModel({ turns: [{ toolCalls: [call("lookup")] }, "model answer"] });
    const execute = vi.fn(() => "lookup result");
    await expect(runAgent(options(model, behavior as ToolUseBehavior, { tools: [tool({
      name: "lookup", description: "Look up a result.", inputSchema: {}, execute
    })] }), "go", { providers: [model] })).rejects.toMatchObject({
      name: "OmegaToolUseBehaviorError", code: "invalid_behavior"
    });
    expect(model.calls).toBe(0);
    expect(execute).not.toHaveBeenCalled();
  });

  it("validates in-process callbacks but excludes them from the portable schema", () => {
    const value = spec(() => ({ isFinalOutput: false }));
    expect(validateAgentSpec(value)).toEqual({ ok: true, issues: [] });
    expect(validateAgainstSchema(value, omegaAgentSpecSchema).valid).toBe(false);
  });

  it("validates behavior and name arrays through descriptors rather than Proxy get traps", () => {
    const behavior = new Proxy({ stopAtTools: new Proxy(["lookup"], { get: () => 1 }) }, { get: () => "bogus" });
    const value = new Proxy(spec(behavior), {
      get: (target, key, receiver) => key === "toolUseBehavior" ? "bogus" : Reflect.get(target, key, receiver)
    });
    expect(validateAgentSpec(value)).toEqual({ ok: true, issues: [] });
  });
});

type ToolUseBehaviorCallback = Extract<ToolUseBehavior, (...args: never[]) => unknown>;
