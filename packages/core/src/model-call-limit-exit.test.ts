import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL } from "./adversarial-verify.js";
import { OmegaRuntime, type OmegaRuntimeOptions } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry, defineTool } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { OmegaRunLimitExceededError } from "./runtime-middleware.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import type { AgentSpec, Message, ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// Deterministic fixtures only. Structural option typing keeps BASE collectable: every test
// fails on a behavior assertion, not an import or a missing export.
type LimitOptions = OmegaRuntimeOptions & { readonly onModelCallLimit?: "throw" | "finish" };
const reader: AgentSpec = {
  id: "reader", name: "Reader", model: "limit-fixture", instructions: "Read steps.",
  tools: ["read_step"], sandbox: { mode: "none" }
};
function toolReply(call: number): ModelResponse {
  return { content: `Draft ${call}`, toolCalls: [{ id: `read-${call}`, name: "read_step", arguments: { step: call } }] };
}
function fixture(
  extra: LimitOptions = {},
  reply: (request: ModelRequest, call: number) => ModelResponse = (request, call) =>
    request.toolChoice === "none" ? { content: "Final answer." } : toolReply(call),
  toolOutput = "Read."
) {
  const requests: ModelRequest[] = [];
  const executed: number[] = [];
  const trace = new InMemoryTraceSink();
  const provider: ModelProvider = {
    id: reader.model, supports: ["text"],
    async generate(request) {
      requests.push({ ...request, messages: [...request.messages] });
      if (requests.length > 8) throw new Error("Fixture request ceiling exceeded");
      return reply(request, requests.length);
    }
  };
  const tool = defineTool({
    name: "read_step", description: "Read a step.",
    inputSchema: { type: "object", properties: { step: { type: "number" } }, required: ["step"] },
    execute(input) { executed.push(Number(input.step)); return toolOutput; }
  });
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider), tools: new ToolRegistry().register(tool),
    trace, maxTurns: 5, ...extra
  });
  const run = () => runtime.run(reader, { input: "Read indefinitely." });
  return { runtime, run, requests, executed, trace };
}

describe("model-call limit exit policy", () => {
  it.each(["default", "throw"] as const)("keeps %s throwing, while finish retains the last draft", async (policy) => {
    const throwing = fixture({ maxModelCalls: 2, ...(policy === "throw" ? { onModelCallLimit: policy } : {}) });
    const error: unknown = await throwing.run().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(OmegaRunLimitExceededError);
    expect(error).toMatchObject({ code: "OMEGA_MODEL_CALL_LIMIT", limit: 2, attempted: 3, turn: 2 });
    expect(throwing.requests).toHaveLength(2);
    expect(throwing.executed).toEqual([1, 2]);
    const finishing = fixture({ maxModelCalls: 2, onModelCallLimit: "finish" });
    await expect(finishing.run()).resolves.toMatchObject({ content: "Draft 2", stopReason: "model_call_limit" });
    expect(finishing.requests).toHaveLength(2);
    expect(finishing.executed).toEqual([1]);
  });

  it("stops before last-turn tools, hooks and approvals, retains the transcript and traces the limit", async () => {
    const beforeTools: string[] = [];
    const approvals: string[] = [];
    const f = fixture({
      maxModelCalls: 2, onModelCallLimit: "finish", toolConcurrency: 4,
      middleware: [{ name: "observe", beforeTool: (call) => { beforeTools.push(call.id); } }],
      approvalRequired: () => "Check every call",
      approveTool: (request) => { approvals.push(request.toolName); return { approved: true }; }
    }, (_request, call) => call === 1 ? toolReply(1) : {
      content: "Last assistant draft", toolCalls: [...toolReply(2).toolCalls!, ...toolReply(3).toolCalls!]
    });
    await expect(f.run()).resolves.toMatchObject({ content: "Last assistant draft", stopReason: "model_call_limit" });
    expect(f.requests).toHaveLength(2);
    expect(f.executed).toEqual([1]);
    expect(beforeTools).toEqual(["read-1"]);
    expect(approvals).toEqual(["read_step"]);
    const events = await f.trace.list();
    expect(events.filter((event) => event.kind === "run.model_call_limit")).toMatchObject([
      { data: { limit: 2, modelCalls: 2, turn: 1, behavior: "finish" } }
    ]);
    expect(events.some((event) => event.kind === "run.failed")).toBe(false);
  });

  it("keeps a natural answer under budget unlabelled and labels an answer at the boundary", async () => {
    const under = fixture({ maxModelCalls: 2, onModelCallLimit: "finish" }, () => ({ content: "Answer." }));
    const result = await under.run();
    expect(result.content).toBe("Answer.");
    expect(result).not.toHaveProperty("stopReason");
    const exact = fixture({ maxModelCalls: 1, onModelCallLimit: "finish" }, () => ({ content: "Answer." }));
    await expect(exact.run()).resolves.toMatchObject({ content: "Answer.", stopReason: "model_call_limit" });
    expect(exact.requests).toHaveLength(1);
  });

  it("does not request empty-response recovery after the last allowed call", async () => {
    const f = fixture({ maxModelCalls: 1, onModelCallLimit: "finish" }, () => ({ content: "" }));
    await expect(f.run()).resolves.toMatchObject({ content: "", stopReason: "model_call_limit" });
    expect(f.requests).toHaveLength(1);
  });

  it.each(["finalize", "error"] as const)("preserves onTurnLimit %s unless the model cap ends the run first", async (onTurnLimit) => {
    const turns = fixture({ maxTurns: 1, maxModelCalls: 4, onTurnLimit, onModelCallLimit: "finish" });
    if (onTurnLimit === "error") {
      await expect(turns.run()).rejects.toMatchObject({ code: "OMEGA_TURN_LIMIT" });
      expect(turns.requests).toHaveLength(1);
    } else {
      await expect(turns.run()).resolves.toMatchObject({ content: "Final answer.", stopReason: "turn_limit" });
      expect(turns.requests).toHaveLength(2);
    }
    expect(turns.executed).toEqual([1]);
    const calls = fixture({ maxTurns: 1, maxModelCalls: 1, onTurnLimit, onModelCallLimit: "finish" });
    await expect(calls.run()).resolves.toMatchObject({ content: "Draft 1", stopReason: "model_call_limit" });
    expect(calls.requests).toHaveLength(1);
    expect(calls.executed).toEqual([]);
  });

  it("enforces the call cap with unbounded turns and resets the counter for each run", async () => {
    const f = fixture({ maxTurns: 1, unboundedTurns: true, maxModelCalls: 1, onModelCallLimit: "finish" });
    await expect(f.run()).resolves.toMatchObject({ content: "Draft 1", stopReason: "model_call_limit" });
    await expect(f.run()).resolves.toMatchObject({ content: "Draft 2", stopReason: "model_call_limit" });
    expect(f.requests).toHaveLength(2);
    expect(f.executed).toEqual([]);
  });

  it.each([null, "", "end", "error", 0, false, {}, []])("rejects invalid onModelCallLimit %j at construction", (value) => {
    expect(() => fixture({ onModelCallLimit: value } as unknown as LimitOptions)).toThrow(/onModelCallLimit/);
  });

  it("ignores an inherited policy without reading its getter, but honors an own policy", async () => {
    let reads = 0;
    const inherited = Object.create({ get onModelCallLimit() { reads += 1; return "finish"; } }) as LimitOptions;
    Object.assign(inherited, { maxModelCalls: 1 });
    // Direct construction ensures the caller's prototype is not discarded by fixture spreading.
    const base = fixture();
    Object.assign(inherited, { providers: base.runtime.providers, tools: base.runtime.tools, trace: base.trace });
    const runtime = new OmegaRuntime(inherited);
    await expect(runtime.run(reader, { input: "Read." })).rejects.toMatchObject({ code: "OMEGA_MODEL_CALL_LIMIT" });
    expect(reads).toBe(0);
    const own = fixture({ maxModelCalls: 1, onModelCallLimit: "finish" });
    await expect(own.run()).resolves.toMatchObject({ stopReason: "model_call_limit" });
  });

  it.each([1, 2])("counts dual-process escalation with a cap of %i without losing the last physical output", async (maxModelCalls) => {
    let fast = 0;
    let slow = 0;
    const seen: string[] = [];
    const f = fixture({ maxModelCalls, onModelCallLimit: "finish", dualProcess: {
      fast: () => { fast += 1; return { ...toolReply(1), content: "Fast draft", usage: { inputTokens: 3, outputTokens: 2 } }; },
      slow: () => { slow += 1; return { ...toolReply(2), content: "Slow draft", usage: { inputTokens: 5, outputTokens: 4 } }; },
      verify: () => false,
      deriveSignal: () => ({ novelty: 0, confidence: 1, risk: "low", metacognitiveCheckAvailable: true })
    } });
    const pending = f.runtime.run(reader, { input: "Read." }, { onModelResponse: (response) => { seen.push(String(response.content)); } });
    await expect(pending).resolves.toMatchObject({ content: maxModelCalls === 1 ? "Fast draft" : "Slow draft", stopReason: "model_call_limit" });
    const result = await pending;
    expect(result.messages.filter((message) => message.role === "assistant").at(-1)?.content).toBe(result.content);
    expect(result.usage).toMatchObject(maxModelCalls === 1 ? { inputTokens: 3, outputTokens: 2 } : { inputTokens: 8, outputTokens: 6 });
    expect({ fast, slow }).toEqual({ fast: 1, slow: maxModelCalls - 1 });
    expect(seen).toEqual(maxModelCalls === 1 ? ["Fast draft"] : ["Fast draft", "Slow draft"]);
    expect(f.requests).toEqual([]);
    expect(f.executed).toEqual([]);
  });

  it("counts a directly routed slow request and does not execute its final tool plan", async () => {
    let slow = 0;
    const f = fixture({ maxModelCalls: 1, onModelCallLimit: "finish", dualProcess: {
      fast: () => { throw new Error("Unexpected fast call"); },
      slow: () => { slow += 1; return toolReply(1); },
      deriveSignal: () => ({ novelty: 1, confidence: 0, risk: "high" })
    } });
    await expect(f.run()).resolves.toMatchObject({ content: "Draft 1", stopReason: "model_call_limit" });
    expect(slow).toBe(1);
    expect(f.executed).toEqual([]);
  });

  it.each([false, true])("checkpoints only guarded terminal output (tool plan: %s)", async (withTools) => {
    const checkpoints: (readonly Message[])[] = [];
    const order: string[] = [];
    const f = fixture({
      maxModelCalls: 1, onModelCallLimit: "finish",
      guardrailChecks: [{ id: "mask", stages: ["output"], check: () => {
        order.push("guard");
        return { action: "redact", text: "Safe answer" };
      } }]
    }, () => ({ ...(withTools ? toolReply(1) : {}), content: "private answer" }));
    const result = await f.runtime.run({
      ...reader, guardrails: [{ id: "mask", description: "Mask private output", severity: "block" }]
    }, { input: "Read." }, {
      onTurnCommitted: (checkpoint) => {
        order.push("checkpoint");
        checkpoints.push(checkpoint.messages);
      }
    });
    expect(order).toEqual(["guard", "checkpoint"]);
    expect(checkpoints).toHaveLength(1);
    expect(JSON.stringify(checkpoints)).not.toContain("private answer");
    expect(checkpoints[0]).toEqual(result.messages);
    expect(result.content).toBe("Safe answer");
    expect(f.requests).toHaveLength(1);
  });

  it.each([false, true])("records unverified terminal claims without consulting the verifier (tool plan: %s)", async (withTools) => {
    let checks = 0;
    const f = fixture({
      maxModelCalls: 1, onModelCallLimit: "finish",
      adversarialVerify: { verifier: { verify: async () => {
        checks += 1;
        return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
      } } }
    }, () => withTools ? toolReply(1) : { content: "Done." });
    const result = await f.run();
    expect(result.metadata.adversarialVerification).toMatchObject({
      status: "abstained", mode: "injected", capability: "verifier_judgement", policy: "abstain",
      claim: expect.stringMatching(/UNVERIFIED.*model-call limit/)
    });
    expect(result.metadata.adversarialVerification).not.toHaveProperty("retries");
    expect(checks).toBe(0);
    expect(f.requests).toHaveLength(1);
    expect((await f.trace.list()).some((event) => event.kind === "model.adversarial_verify.accepted")).toBe(false);
  });

  it("keeps the declined verifier receipt for a provider decline at the cap", async () => {
    const decline = { kind: "classifier_refusal", providerReason: "refusal" } as const;
    const f = fixture({ maxModelCalls: 1, onModelCallLimit: "finish", adversarialVerify: {
      verifier: { verify: async () => { throw new Error("A decline must not be verified"); } }
    } }, () => ({ content: "I cannot help.", decline }));
    const result = await f.run();
    expect(result.metadata.adversarialVerification).toEqual({ status: "declined", mode: "injected", decline });
    expect(f.requests).toHaveLength(1);
  });

  it("evaluates claimed files at the limit without requesting a completion continuation", async () => {
    mkdirSync(new URL("../../../.omega/model-call-limit-exit/", import.meta.url), { recursive: true });
    const root = mkdtempSync(new URL("../../../.omega/model-call-limit-exit/completion-", import.meta.url));
    try {
      const f = fixture({ maxModelCalls: 1, onModelCallLimit: "finish" }, () => ({
        content: "Wrote `missing-report.md`."
      }));
      const result = await f.runtime.run({ ...reader, sandbox: { mode: "local", root } }, { input: "Write a report." }, {
        completionContract: { checkClaimedFiles: true, maxContinuations: 2 }
      });
      expect(result.metadata.completionContract).toMatchObject({
        status: "unmet", continuations: 0, missingOutputs: [], missingClaimedFiles: ["missing-report.md"]
      });
      expect(f.requests).toHaveLength(1);
      expect(result.messages.some((message) => message.metadata?.runtimeContinuation === "completion_contract")).toBe(false);
      expect((await f.trace.list()).some((event) => event.kind === "model.completion_contract.unmet")).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("appends all hook messages after sibling not-run results and ignores finalize at the cap", async () => {
    const seen: string[] = [];
    const f = fixture({ maxModelCalls: 1, onModelCallLimit: "finish" }, () => ({
      content: "Partial answer", toolCalls: [1, 2, 3].flatMap((n) => toolReply(n).toolCalls!)
    }));
    const result = await f.runtime.run(reader, { input: "Read." }, {
      onToolResult: (result) => {
        seen.push(result.id);
        const message: Message = { role: "system", content: `Host note ${result.id}` };
        return result.id === "read-1" ? message : result.id === "read-2" ? [message] : { action: "finalize", messages: [message] };
      }
    });
    const terminal = result.messages.findIndex((message) => message.role === "assistant");
    expect(result.messages.slice(terminal).map((message) => message.role)).toEqual([
      "assistant", "tool", "tool", "tool", "system", "system", "system"
    ]);
    expect(result.messages.slice(-3).map((message) => message.content)).toEqual(seen.map((id) => `Host note ${id}`));
    expect(seen).toEqual(["read-1", "read-2", "read-3"]);
    expect(result.toolResults).toHaveLength(3);
    expect(f.executed).toEqual([]);
    expect(f.requests).toHaveLength(1);
  });

  it.each([false, true])("retains provider output truncation on the terminal assistant message (tool plan: %s)", async (withTools) => {
    const f = fixture({ maxModelCalls: 1, onModelCallLimit: "finish" }, () => ({
      ...(withTools ? toolReply(1) : { content: "Cut answer" }), raw: { finishReason: "MAX_TOKENS" }
    }));
    const result = await f.run();
    expect(result.messages.find((message) => message.role === "assistant")?.metadata).toMatchObject({
      outputTruncated: true, outputTruncation: { reason: "output_limit", providerStopReason: "MAX_TOKENS" }
    });
    expect(f.requests).toHaveLength(1);
    expect(f.executed).toEqual([]);
  });

  it.each([1, 2])("captures response learning signals once with a call cap of %i", async (maxModelCalls) => {
    const f = fixture({ maxModelCalls, onModelCallLimit: "finish" }, () => ({
      content: "Learned.", learningSignals: [{ kind: "fact", content: "Keep verified evidence.", confidence: 0.9 }]
    }));
    const result = await f.runtime.run({ ...reader, learning: { mode: "automatic" } }, { input: "Read." });
    expect(result.learningItems).toHaveLength(1);
    expect(result.learningItems[0]?.content).toBe("Keep verified evidence.");
    expect((await f.trace.list()).filter((event) => event.kind === "learning.captured")).toHaveLength(1);
    expect(f.requests).toHaveLength(1);
  });

  it("blocks context-overflow refit at admission and retains the previous assistant output", async () => {
    const reply = (_request: ModelRequest, call: number): ModelResponse => {
      if (call <= 2) return toolReply(call);
      throw new ModelProviderHttpError("The input (8000 tokens) is longer than the model's context length (6000 tokens).", 400);
    };
    // The guard protects the newest tool turn; two completed turns make the first removable.
    const throwing = fixture({ maxModelCalls: 3 }, reply, "document ".repeat(1500));
    await expect(throwing.run()).rejects.toMatchObject({ code: "OMEGA_MODEL_CALL_LIMIT", attempted: 4 });
    expect(throwing.requests).toHaveLength(3);
    const f = fixture({ maxModelCalls: 3, onModelCallLimit: "finish" }, reply, "document ".repeat(1500));
    await expect(f.run()).resolves.toMatchObject({ content: "Draft 2", stopReason: "model_call_limit" });
    expect(f.requests).toHaveLength(3);
    expect(f.executed).toEqual([1, 2]);
    expect((await f.trace.list()).filter((event) => event.kind === "run.model_call_limit")).toHaveLength(1);
  });

  it("checkpoints the guarded retained output when a context-overflow refit is refused at the limit", async () => {
    const checkpoints: (readonly Message[])[] = [];
    const reply = (_request: ModelRequest, call: number): ModelResponse => {
      if (call === 1) return toolReply(1);
      if (call === 2) return { ...toolReply(2), content: "private draft" };
      throw new ModelProviderHttpError("The input (8000 tokens) is longer than the model's context length (6000 tokens).", 400);
    };
    const f = fixture({
      maxModelCalls: 3, onModelCallLimit: "finish",
      guardrailChecks: [{ id: "mask", stages: ["output"], check: () => ({ action: "redact", text: "Safe answer" }) }]
    }, reply, "document ".repeat(1500));
    const result = await f.runtime.run({
      ...reader, guardrails: [{ id: "mask", description: "Mask private output", severity: "block" }]
    }, { input: "Read." }, { onTurnCommitted: (checkpoint) => { checkpoints.push(checkpoint.messages); } });
    expect(result).toMatchObject({ content: "Safe answer", stopReason: "model_call_limit" });
    expect(f.requests).toHaveLength(3);
    // The durable terminal checkpoint is the guarded transcript, not the earlier unguarded turn snapshot.
    expect(checkpoints.at(-1)).toEqual(result.messages);
    expect(JSON.stringify(checkpoints.at(-1))).not.toContain("private draft");
  });
});
