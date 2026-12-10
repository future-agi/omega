// Tests first; NOT_RUN by the writer. A checkpoint resumes a turn, not a model call.
import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime, type RuntimePendingToolTurn, type RuntimeStreamingMode } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { createContextRotDetector } from "./context-rot.js";
import { RuntimeContextManager } from "./runtime-context-manager.js";
import { InMemoryTraceSink } from "./tracing.js";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL } from "./adversarial-verify.js";
import type { GuardrailCheck, GuardrailVerdict } from "./guardrails.js";
import type { AgentSpec, ModelProvider, ModelResponse, ModelStreamEvent } from "./types.js";

const marker = "UNCHECKED_RESUMED_PREAMBLE";
const usage = { inputTokens: 3, outputTokens: 5, totalTokens: 8 };
const exits = ["reliability", "rot", "escalation", "mixed-handoff"] as const;
type Exit = typeof exits[number];
function fixture(exit: Exit, native: boolean, check?: GuardrailCheck, verifier = false, streaming: RuntimeStreamingMode = "auto", dualProcess = false) {
  const response: ModelResponse = { content: marker, usage, toolCalls: [
    { id: "inspect-1", name: "inspect", arguments: {}, providerMetadata: { private: marker } },
    ...(exit === "mixed-handoff" ? [{ id: "handoff-1", name: "omega_handoff", arguments: { agent: "worker", reason: "Needs specialist." } }] : []),
  ] };
  const events: ModelStreamEvent[] = [];
  const providerEvents: ModelStreamEvent[] = [
    { kind: "model.stream.started" }, { kind: "model.stream.delta", content: marker },
    ...response.toolCalls!.map((toolCall): ModelStreamEvent => ({ kind: "model.stream.tool_call", toolCall })),
    { kind: "model.stream.completed", response },
  ];
  let calls = 0, runs = 0, verifies = 0;
  const provider: ModelProvider = { id: "resume-model", supports: ["text"], async generate() { calls++; return response; } };
  if (native) provider.stream = async function* () { calls++; yield* providerEvents; };
  const trace = new InMemoryTraceSink();
  const makeRuntime = (resuming: boolean) => new OmegaRuntime({
    providers: new ProviderRegistry().register(provider), streaming, trace,
    approveTool: () => { if (!resuming) throw new Error("WAIT_FOR_APPROVAL"); return { approved: true }; },
    tools: new ToolRegistry().register({ name: "inspect", description: "fixture", inputSchema: { type: "object", properties: {} },
      annotations: { approval: { mode: "always" } }, execute() {
        runs++;
        if (exit === "reliability") throw new Error("expected failure");
        return exit === "rot" ? "" : "ok";
      } }),
    ...(check ? { guardrailChecks: [check] } : {}),
    ...(dualProcess ? { dualProcess: {
      deriveSignal: () => ({ novelty: 0, confidence: 1, risk: "low" as const }),
      fast: async () => { calls++; return response; }, slow: async () => { throw new Error("unexpected slow call"); },
    } } : {}),
    ...(exit === "rot" ? { rotDetector: createContextRotDetector({ interactive: false }) } : {}),
    ...(exit === "escalation" ? { contextManager: new RuntimeContextManager({ windowMax: 200_000,
      thresholds: { compactAtTokenFraction: 0.9, consolidateAtEpisodicPressure: 100, stuckRepeatCount: 1, stallTurns: 100, maxFreshStarts: 0 } }) } : {}),
    ...(verifier ? { adversarialVerify: { maxRetries: 0, exhaustion: "fail_closed" as const, verifier: { async verify() {
      verifies++;
      return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct" as const, accept: true };
    } } } } : {}),
  });
  const spec: AgentSpec = { id: "fixture", name: "fixture", model: provider.id, instructions: "fixture", tools: ["inspect"], sandbox: { mode: "none" },
    ...(exit === "reliability" ? { reliabilityPolicy: { default: "fail_fast" } } : {}),
    ...(exit === "mixed-handoff" ? { handoffs: ["worker"] } : {}),
    ...(check ? { guardrails: [{ id: "output", description: "fixture", severity: "block" }] } : {}),
  };
  const onModelStreamEvent = (event: ModelStreamEvent) => { events.push(structuredClone(event)); };
  async function pause(sink = true) {
    let saved: RuntimePendingToolTurn | undefined;
    await expect(makeRuntime(false).run(spec, { input: "fixture" }, {
      ...(sink ? { onModelStreamEvent } : {}),
      onToolApprovalPending: (pending) => { saved = JSON.parse(JSON.stringify(pending)) as RuntimePendingToolTurn; },
    })).rejects.toThrow("WAIT_FOR_APPROVAL");
    expect(saved).toBeDefined();
    expect(runs).toBe(0);
    return saved!;
  }
  return { pause, resume: (pendingToolTurn: RuntimePendingToolTurn, signal?: AbortSignal, sink = true) =>
    makeRuntime(true).run(spec, { input: "fixture" }, { pendingToolTurn, ...(signal ? { signal } : {}), ...(sink ? { onModelStreamEvent } : {}) }),
    events, response, providerEvents, trace, calls: () => calls, runs: () => runs, verifies: () => verifies };
}

for (const native of [true, false]) describe(`checkpointed held terminal (native=${native})`, () => {
  for (const exit of exits) {
    it.each(["pass", "redact", "block", "throw", "cancel"] as const)(`${exit}: %s publishes only checked text once after resume`, async (action) => {
      let checks = 0;
      let release!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      const abort = new AbortController();
      const check: GuardrailCheck = { id: "output", stages: ["output"], async check({ text }): Promise<GuardrailVerdict> {
        expect(text).toBe(marker);
        checks++;
        await pending;
        if (action === "throw") throw new Error("RESUMED_CHECK_FAILED");
        if (action === "cancel") abort.abort(new Error("RESUMED_CHECK_CANCELED"));
        if (action === "redact") return { action: "redact", text: "SAFE_FINAL" };
        if (action === "block") return { action: "block", reason: "fixture", message: "SAFE_REFUSAL" };
        return { action: "pass" };
      } };
      const f = fixture(exit, native, check);
      const saved = await f.pause();
      const presented = structuredClone(f.events);
      const toolCalls = f.response.toolCalls!.map(({ id, name, arguments: args }) => ({ id, name, arguments: args }));
      expect(presented).toEqual([
        { kind: "model.stream.started" },
        ...toolCalls.map((toolCall) => ({ kind: "model.stream.tool_call", toolCall })),
        { kind: "model.stream.completed", response: { content: "", toolCalls, usage } },
      ]);
      expect(checks).toBe(0);
      const running = f.resume(saved, abort.signal)
        .then((value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));
      try {
        await vi.waitFor(() => expect(checks).toBe(1));
        expect(f.events).toEqual(presented); // No duplicate tool cards or pre-check text on resume.
      } finally { release(); }
      const settled = await running;
      expect(f.calls()).toBe(1);
      expect(f.runs()).toBe(1);
      if (action === "throw" || action === "cancel") {
        expect(settled.value).toBeUndefined();
        expect(String(settled.error)).toContain(action === "throw" ? "RESUMED_CHECK_FAILED" : "RESUMED_CHECK_CANCELED");
        expect(f.events).toEqual(presented);
      } else {
        expect(settled.error).toBeUndefined();
        const content = action === "redact" ? "SAFE_FINAL" : action === "block" ? "SAFE_REFUSAL" : marker;
        expect(settled.value!.content).toBe(content);
        expect(f.events.slice(presented.length)).toEqual([
          { kind: "model.stream.started" }, { kind: "model.stream.delta", content },
          { kind: "model.stream.completed", response: { content } },
        ]);
        if (exit === "reliability") expect(settled.value!.reliabilitySignals?.[0]?.disposition).toBe("fail_fast");
        if (exit === "rot") expect(settled.value!.contextRot?.[0]?.disposition).toBe("halt_needs_review");
        if (exit === "escalation") expect(f.trace.events.some((e) => e.kind === "context.escalated")).toBe(true);
        if (exit === "mixed-handoff") expect(settled.value!.handoff).toEqual(action === "block" ? undefined : { toAgentId: "worker", reason: "Needs specialist." });
      }
      expect(f.events.filter((e) => e.kind === "model.stream.tool_call")).toHaveLength(toolCalls.length);
      expect(f.events.filter((e) => e.kind === "model.stream.completed" && e.response?.usage !== undefined)).toHaveLength(1);
      if (action !== "pass") expect(JSON.stringify(f.events)).not.toContain(marker);
    });

    it(`${exit}: a configured but uncalled verifier still withholds the resumed claim`, async () => {
      let checks = 0;
      const f = fixture(exit, native, { id: "output", stages: ["output"], check() { checks++; return { action: "pass" }; } }, true);
      const saved = await f.pause();
      const before = structuredClone(f.events);
      const result = await f.resume(saved);
      expect(result.content).toBe(marker);
      expect(f.calls()).toBe(1);
      expect(checks).toBe(1);
      expect(f.verifies()).toBe(0);
      expect(f.events).toEqual(before);
      expect(JSON.stringify(f.events)).not.toContain(marker);
    });
  }

  it.each(["off", "no-sink", "no-check", "dual-process"] as const)("keeps %s resume presentation unchanged", async (control) => {
    const f = fixture("reliability", native,
      control === "no-check" ? undefined : { id: "output", stages: ["output"], check: () => ({ action: "pass" }) },
      false, control === "off" ? "off" : "auto", control === "dual-process");
    const saved = await f.pause(control !== "no-sink");
    const before = JSON.stringify(f.events);
    const result = await f.resume(saved, undefined, control !== "no-sink");
    expect(result.content).toBe(marker);
    expect(f.calls()).toBe(1);
    expect(f.runs()).toBe(1);
    expect(JSON.stringify(f.events)).toBe(before);
    if (control !== "no-check") expect(f.events).toEqual([]);
    else if (native) expect(f.events).toStrictEqual([
      { kind: "model.stream.started", metadata: { providerId: "resume-model" } }, ...f.providerEvents,
    ]);
    else expect(f.events.filter((e) => e.kind === "model.stream.delta").map((e) => e.content)).toEqual([marker]);
  });
});
