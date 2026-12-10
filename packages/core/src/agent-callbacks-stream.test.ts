import { describe, expect, it, vi } from "vitest";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, type AdversarialVerifyInput } from "./adversarial-verify.js";
import { ProviderRegistry } from "./models.js";
import { createContextRotDetector } from "./context-rot.js";
import { RuntimeContextManager } from "./runtime-context-manager.js";
import { ToolRegistry } from "./tools.js";
import { OmegaRuntime } from "./runtime.js";
import { InMemoryTraceSink } from "./tracing.js";
import type { AgentSpec, ModelProvider, ModelStreamEvent } from "./types.js";

type Verdict = "verified" | "refuted" | "abstained";
type Boundary = "redact" | "output_failure" | "cleanup_failure" | "abort" | "sink_failure" | "finished_failure";
const original = "Original fixture answer.";
const replacement = "Callback fixture answer.";
const usage = { inputTokens: 7, outputTokens: 3, totalTokens: 10 };

async function runFixture(provisional: boolean, first: Verdict, second: Verdict, boundary?: Boundary) {
  const events: { event: ModelStreamEvent; provisional?: boolean }[] = [];
  const abort = new AbortController();
  const trace = new InMemoryTraceSink();
  let modelCalls = 0;
  let beforeReplacement: typeof events = [];
  const provider: ModelProvider = {
    id: "callback-stream-fixture", supports: ["text"],
    async generate() { throw new Error("Expected native stream."); },
    async *stream() {
      modelCalls++;
      yield { kind: "model.stream.delta", content: original } as const;
      yield { kind: "model.stream.completed", response: { content: original, usage } } as const;
    }
  };
  const verify = vi.fn(async ({ claimedSolution }: AdversarialVerifyInput) => {
    const verdict = claimedSolution === original ? first : second;
    if (claimedSolution === replacement) {
      beforeReplacement = [...events];
      if (boundary === "abort") abort.abort(new Error("Fixture interrupted."));
    }
    return {
      protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
      verdict: verdict === "refuted" ? "likely_wrong" as const : "likely_correct" as const,
      accept: verdict !== "refuted",
      ...(verdict === "refuted" ? { refutation: "Fixture refutation." } : {}),
      ...(verdict === "abstained" ? { verificationUnavailable: "verifier_judgement" as const } : {})
    };
  });
  const afterAgent = vi.fn(() => ({ output: replacement }));
  const outputCheck = boundary === "redact" || boundary === "output_failure";
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider), streaming: "required",
    trace: { async record(event) {
      trace.record(event);
      if (boundary === "finished_failure" && event.kind === "run.finished") throw new Error("Fixture finish failed.");
    } },
    adversarialVerify: { maxRetries: 0, exhaustion: "deliver_refuted", verifier: { verify } },
    middleware: [{ name: "replace-answer", afterAgent }],
    ...(outputCheck ? { guardrailChecks: [{
      id: "check", stages: ["output"] as const,
      check() {
        expect(events.some(({ event }) => event.kind === "model.stream.delta" && event.content === replacement)).toBe(false);
        if (boundary === "output_failure") throw new Error("Fixture output failed.");
        return { action: "redact" as const, text: "Sanitized correction." };
      }
    }] } : {}),
    ...(boundary === "cleanup_failure" ? {
      disposeSandboxAfterRun: true,
      sandboxFactory: async () => ({
        mode: "none" as const,
        run: async () => { throw new Error("unused"); },
        readFile: async () => { throw new Error("unused"); },
        writeFile: async () => { throw new Error("unused"); },
        listFiles: async () => { throw new Error("unused"); },
        dispose: async () => { throw new Error("Fixture cleanup failed."); }
      })
    } : {})
  });
  const agent: AgentSpec = {
    id: "fixture", name: "Fixture", model: provider.id, instructions: "Answer the fixture.",
    tools: [], sandbox: { mode: "none" },
    ...(outputCheck ? { guardrails: [{ id: "check", description: "Check output.", severity: "block" as const }] } : {})
  };
  const settled = await runtime.run(agent, { input: "Fixture question." }, {
    signal: abort.signal, streamReadOnlyVerificationTurns: provisional,
    onModelStreamEvent(event, context) {
      events.push({ event: structuredClone(event), ...(context.provisional !== undefined ? { provisional: context.provisional } : {}) });
      if (boundary === "sink_failure" && event.kind === "model.stream.delta" && event.content === replacement) {
        throw new Error("Fixture sink failed.");
      }
    }
  }).then((output) => ({ output, error: undefined }), (error: unknown) => ({ output: undefined, error }));
  expect(verify.mock.calls.map(([input]) => input.claimedSolution)).toEqual([original, replacement]);
  expect(afterAgent).toHaveBeenCalledTimes(1);
  expect(modelCalls).toBe(1);
  return { ...settled, events, beforeReplacement, trace };
}

describe("afterAgent held-stream terminal tool corrections", () => {
  it.each(["reliability", "rot", "handoff", "escalation"] as const)("publishes the verified correction after %s without replaying tool presentation", async (exit) => {
    const events: ModelStreamEvent[] = [];
    let beforeReplacement: ModelStreamEvent[] = [];
    const call = {
      id: "terminal-call", name: exit === "handoff" ? "omega_handoff" : "inspect",
      arguments: exit === "handoff" ? { agent: "worker", reason: "Needs specialist." } : {}
    };
    const response = { content: original, toolCalls: [call], usage };
    const stream = vi.fn(async function* () {
      yield { kind: "model.stream.delta", content: original } as const;
      yield { kind: "model.stream.tool_call", toolCall: call } as const;
      yield { kind: "model.stream.completed", response } as const;
    });
    const provider: ModelProvider = {
      id: "terminal-callback-fixture", supports: ["text"], stream,
      async generate() { throw new Error("Expected native stream."); }
    };
    const verify = vi.fn(async ({ claimedSolution }: AdversarialVerifyInput) => {
      expect(claimedSolution).toBe(replacement);
      beforeReplacement = structuredClone(events);
      return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct" as const, accept: true };
    });
    const afterAgent = vi.fn(() => ({ output: replacement }));
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry().register(provider), streaming: "required", trace,
      tools: new ToolRegistry().register({
        name: "inspect", description: "Fixture inspection.", inputSchema: { type: "object", properties: {} },
        async execute() {
          if (exit === "reliability") throw new Error("Fixture tool failure.");
          return exit === "rot" ? "" : "ok";
        }
      }),
      ...(exit === "rot" ? { rotDetector: createContextRotDetector({ interactive: false }) } : {}),
      ...(exit === "escalation" ? { contextManager: new RuntimeContextManager({ windowMax: 200_000,
        thresholds: { compactAtTokenFraction: 0.9, consolidateAtEpisodicPressure: 100, stuckRepeatCount: 1, stallTurns: 100, maxFreshStarts: 0 }
      }) } : {}),
      adversarialVerify: { maxRetries: 0, exhaustion: "fail_closed", verifier: { verify } },
      middleware: [{ name: "correct-terminal-tool-exit", afterAgent }]
    });
    const output = await runtime.run({
      id: "fixture", name: "Fixture", model: provider.id, instructions: "Answer the fixture.",
      tools: exit === "handoff" ? [] : ["inspect"], sandbox: { mode: "none" },
      ...(exit === "handoff" ? { handoffs: ["worker"] } : {}),
      ...(exit === "reliability" ? { reliabilityPolicy: { default: "fail_fast" } } : {})
    }, { input: "Fixture question." }, {
      onModelStreamEvent(event) { events.push(structuredClone(event)); }
    });
    expect(stream).toHaveBeenCalledTimes(1);
    expect(afterAgent).toHaveBeenCalledTimes(1);
    expect(verify).toHaveBeenCalledTimes(1);
    expect(output.content).toBe(replacement);
    expect(output.metadata?.adversarialVerification).toMatchObject({ status: "verified" });
    expect(output.usage).toMatchObject(usage);
    if (exit === "reliability") expect(output.reliabilitySignals?.[0]?.disposition).toBe("fail_fast");
    if (exit === "rot") expect(output.contextRot?.[0]?.disposition).toBe("halt_needs_review");
    if (exit === "handoff") expect(output.handoff?.toAgentId).toBe("worker");
    if (exit === "escalation") expect(trace.events.some((event) => event.kind === "context.escalated")).toBe(true);
    expect(beforeReplacement).toEqual([
      { kind: "model.stream.started" },
      { kind: "model.stream.tool_call", toolCall: call },
      { kind: "model.stream.completed", response: { content: "", toolCalls: [call], usage } }
    ]);
    expect(events.slice(beforeReplacement.length)).toEqual([
      { kind: "model.stream.started" },
      { kind: "model.stream.delta", content: replacement },
      { kind: "model.stream.completed", response: { content: replacement } }
    ]);
    expect(JSON.stringify(events)).not.toContain(original);
    expect(events.filter((event) => event.kind === "model.stream.tool_call")).toHaveLength(1);
    expect(events.filter((event) => event.kind === "model.stream.completed" && event.response.usage !== undefined)).toHaveLength(1);
  });
});

for (const provisional of [false, true]) describe(`afterAgent stream settlement (provisional=${provisional})`, () => {
  it.each(["refuted", "verified", "abstained"] as const)("settles verified -> %s against the replacement receipt", async (second) => {
    const result = await runFixture(provisional, "verified", second);
    expect(result.error).toBeUndefined();
    expect(result.output?.content).toBe(replacement);
    expect(result.output?.metadata?.adversarialVerification).toMatchObject({ status: second });
    expect(result.output?.usage).toMatchObject(usage);
    const terminal = result.events.slice(result.beforeReplacement.length);
    const shouldPublish = second === "verified" || (provisional && second === "abstained");
    expect(terminal.filter(({ event }) => event.kind === "model.stream.delta").map(({ event }) => event.kind === "model.stream.delta" && event.content))
      .toEqual(shouldPublish ? [replacement] : []);
    expect(terminal.filter(({ event }) => event.kind === "model.stream.retracted")).toHaveLength(provisional || !shouldPublish ? 1 : 0);
    if (!shouldPublish) expect(result.events.at(-1)?.event.kind).toBe("model.stream.retracted");
    expect(terminal.every(({ provisional }) => provisional === undefined)).toBe(true);
  });

  it("publishes a verified correction after the refuted original was discarded", async () => {
    const result = await runFixture(provisional, "refuted", "verified");
    expect(result.error).toBeUndefined();
    expect(result.output?.metadata?.adversarialVerification).toMatchObject({ status: "verified" });
    expect(result.output?.content).toBe(replacement);
    expect(result.output?.usage).toMatchObject(usage);
    expect(result.beforeReplacement.at(-1)?.event.kind).toBe("model.stream.retracted");
    const terminal = result.events.slice(result.beforeReplacement.length);
    expect(terminal.map(({ event }) => event.kind)).toEqual(["model.stream.started", "model.stream.delta", "model.stream.completed"]);
    expect(terminal[1]?.event).toEqual({ kind: "model.stream.delta", content: replacement });
    expect(terminal.every(({ provisional }) => provisional === undefined)).toBe(true);
    const billed = result.events.filter(({ event }) => event.kind === "model.stream.completed" && event.response.usage !== undefined);
    expect(billed).toHaveLength(1);
  });

  it("output guards sanitize a verified correction before publication", async () => {
    const result = await runFixture(provisional, "refuted", "verified", "redact");
    expect(result.error).toBeUndefined();
    expect(result.output?.content).toBe("Sanitized correction.");
    expect(result.events.filter(({ event }) => event.kind === "model.stream.delta").map(({ event }) => event.kind === "model.stream.delta" && event.content))
      .toEqual(["Sanitized correction."]);
  });

  it.each(["output_failure", "cleanup_failure", "abort"] as const)("does not publish a verified correction after %s", async (boundary) => {
    const result = await runFixture(provisional, "refuted", "verified", boundary);
    expect(result.error).toBeDefined();
    expect(result.output).toBeUndefined();
    expect(result.events).toEqual(result.beforeReplacement);
  });

  it.each(["sink_failure", "finished_failure"] as const)("withdraws a verified correction after %s", async (boundary) => {
    const result = await runFixture(provisional, "refuted", "verified", boundary);
    expect(result.error).toBeDefined();
    expect(result.output).toBeUndefined();
    const terminal = result.events.slice(result.beforeReplacement.length);
    expect(terminal.some(({ event }) => event.kind === "model.stream.delta" && event.content === replacement)).toBe(true);
    expect(terminal.at(-1)?.event).toMatchObject({ kind: "model.stream.retracted", metadata: { reason: "run_failed" } });
  });
});
