// Tests first; NOT_RUN by the writer. Terminal tool exits share the post-output publication fence.
import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { createContextRotDetector } from "./context-rot.js";
import { RuntimeContextManager } from "./runtime-context-manager.js";
import { InMemoryTraceSink } from "./tracing.js";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL } from "./adversarial-verify.js";
import type { GuardrailCheck, GuardrailVerdict } from "./guardrails.js";
import type { AgentSpec, ModelProvider, ModelResponse, ModelStreamEvent, ToolCall } from "./types.js";

const marker = "UNCHECKED_TERMINAL_PREAMBLE";
const privateMarker = "PRIVATE_TOOL_REPLAY";
const exits = ["handoff", "reliability", "rot", "escalation"] as const;
type Exit = typeof exits[number];
const agent: AgentSpec = { id: "fixture", name: "fixture", model: "terminal-tools", instructions: "fixture", tools: [], sandbox: { mode: "none" } };
function fixture(exit: Exit, native: boolean, check?: GuardrailCheck, withVerifier = false) {
  const call: ToolCall = { id: "call-1", name: exit === "handoff" ? "omega_handoff" : "inspect",
    arguments: exit === "handoff" ? { agent: "worker", reason: "Needs specialist." } : {},
    providerMetadata: { chatCompletions: { reasoningContent: privateMarker } } };
  const response: ModelResponse = { content: marker, toolCalls: [call], raw: { privateMarker },
    usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 } };
  const providerEvents: ModelStreamEvent[] = [
    { kind: "model.stream.started" }, { kind: "model.stream.raw", raw: response.raw },
    { kind: "model.stream.delta", content: response.content }, { kind: "model.stream.tool_call", toolCall: call },
    { kind: "model.stream.completed", response },
  ];
  let calls = 0, verifies = 0;
  const provider: ModelProvider = { id: "terminal-tools", supports: ["text"], async generate() {
    if (++calls > 1) throw new Error("terminal exit did not terminate");
    return response;
  } };
  if (native) provider.stream = async function* () {
    if (++calls > 1) throw new Error("terminal exit did not terminate");
    yield* providerEvents;
  };
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), trace,
    tools: new ToolRegistry().register({ name: "inspect", description: "fixture", inputSchema: { type: "object", properties: {} },
      async execute() {
        if (exit === "reliability") throw new Error("expected tool failure");
        return exit === "rot" ? "" : "ok";
      } }),
    ...(check ? { guardrailChecks: [check] } : {}),
    ...(exit === "rot" ? { rotDetector: createContextRotDetector({ interactive: false }) } : {}),
    ...(exit === "escalation" ? { contextManager: new RuntimeContextManager({ windowMax: 200_000,
      thresholds: { compactAtTokenFraction: 0.9, consolidateAtEpisodicPressure: 100, stuckRepeatCount: 1, stallTurns: 100, maxFreshStarts: 0 } }) } : {}),
    ...(withVerifier ? { adversarialVerify: { maxRetries: 0, exhaustion: "fail_closed" as const, verifier: { async verify() {
      verifies++;
      return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct" as const, accept: true };
    } } } } : {}),
  });
  const spec: AgentSpec = { ...agent, tools: exit === "handoff" ? [] : ["inspect"],
    ...(exit === "handoff" ? { handoffs: ["worker"] } : {}),
    ...(exit === "reliability" ? { reliabilityPolicy: { default: "fail_fast" } } : {}),
    ...(check ? { guardrails: [{ id: "output", description: "fixture", severity: "block" }] } : {}),
  };
  return { runtime, spec, trace, response, providerEvents, calls: () => calls, verifies: () => verifies };
}

for (const native of [true, false]) describe(`held tool-bearing terminal (native=${native})`, () => {
  for (const exit of exits) {
    it.each(["pass", "redact", "block", "throw", "cancel"] as const)(`${exit}: publishes %s output exactly once after the check`, async (action) => {
      const events: ModelStreamEvent[] = [];
      let checks = 0;
      let release!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      const abort = new AbortController();
      const check: GuardrailCheck = { id: "output", stages: ["output"], async check({ text }): Promise<GuardrailVerdict> {
        expect(text).toBe(marker);
        checks++;
        await pending;
        if (action === "throw") throw new Error("TERMINAL_CHECK_FAILED");
        if (action === "cancel") abort.abort(new Error("TERMINAL_CHECK_CANCELED"));
        if (action === "block") return { action: "block", reason: "fixture", message: "SAFE_REFUSAL" };
        if (action === "redact") return { action: "redact", text: "SAFE_TERMINAL" };
        return { action: "pass" };
      } };
      const f = fixture(exit, native, check);
      const running = f.runtime.run(f.spec, { input: "fixture" }, { signal: abort.signal,
        onModelStreamEvent: (event) => { events.push(structuredClone(event)); } })
        .then((value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));
      let beforeDecision: ModelStreamEvent[] = [];
      try {
        await vi.waitFor(() => expect(checks).toBe(1));
        beforeDecision = structuredClone(events);
      } finally { release(); }
      const settled = await running;
      const { id, name, arguments: args } = f.response.toolCalls![0]!;
      const presentation = { id, name, arguments: args };
      expect(beforeDecision).toEqual([
        { kind: "model.stream.started" },
        { kind: "model.stream.tool_call", toolCall: presentation },
        { kind: "model.stream.completed", response: { content: "", toolCalls: [presentation], usage: f.response.usage } },
      ]);
      expect(f.calls()).toBe(1);
      expect(f.verifies()).toBe(0);
      expect(events.filter((e) => e.kind === "model.stream.completed" && e.response?.usage !== undefined)).toHaveLength(1);
      expect(JSON.stringify(events)).not.toContain(privateMarker);
      if (action === "throw" || action === "cancel") {
        expect(settled.value).toBeUndefined();
        expect(String(settled.error)).toContain(action === "throw" ? "TERMINAL_CHECK_FAILED" : "TERMINAL_CHECK_CANCELED");
        expect(events).toEqual(beforeDecision);
      } else {
        expect(settled.error).toBeUndefined();
        const content = action === "block" ? "SAFE_REFUSAL" : action === "redact" ? "SAFE_TERMINAL" : marker;
        expect(settled.value!.content).toBe(content);
        expect(events.slice(beforeDecision.length)).toEqual([
          { kind: "model.stream.started" },
          { kind: "model.stream.delta", content },
          { kind: "model.stream.completed", response: { content } },
        ]);
        expect(events.filter((e) => e.kind === "model.stream.tool_call")).toHaveLength(1);
        expect(events.filter((e) => e.kind === "model.stream.delta").map((e) => e.content)).toEqual([content]);
        if (exit === "handoff") expect(settled.value!.handoff).toEqual(action === "block" ? undefined : { toAgentId: "worker", reason: "Needs specialist." });
        if (exit === "reliability") expect(settled.value!.reliabilitySignals?.[0]?.disposition).toBe("fail_fast");
        if (exit === "rot") expect(settled.value!.contextRot?.[0]?.disposition).toBe("halt_needs_review");
        if (exit === "escalation") expect(f.trace.events.some((e) => e.kind === "context.escalated")).toBe(true);
      }
      if (action !== "pass") expect(JSON.stringify(events)).not.toContain(marker);
    });

    it(`${exit}: still withholds claims that a configured verifier has not checked`, async () => {
      const events: ModelStreamEvent[] = [];
      const f = fixture(exit, native, { id: "output", stages: ["output"], check: () => ({ action: "pass" }) }, true);
      const result = await f.runtime.run(f.spec, { input: "fixture" }, { onModelStreamEvent: (event) => { events.push(event); } });
      expect(f.calls()).toBe(1);
      expect(f.verifies()).toBe(0);
      expect(result.content).toBe(marker); // RunOutput is not a substitute for the publication fence.
      expect(JSON.stringify(events)).not.toContain(marker);
      expect(events.filter((e) => e.kind === "model.stream.delta")).toEqual([]);
      expect(events.filter((e) => e.kind === "model.stream.tool_call")).toHaveLength(1);
    });
  }
});

it.each(exits)("keeps ungated native %s events byte-identical", async (exit) => {
  const events: ModelStreamEvent[] = [];
  const f = fixture(exit, true);
  await f.runtime.run(f.spec, { input: "fixture" }, { onModelStreamEvent: (event) => { events.push(structuredClone(event)); } });
  const expected = [{ kind: "model.stream.started", metadata: { providerId: "terminal-tools" } }, ...f.providerEvents];
  expect(events).toStrictEqual(expected);
  expect(JSON.stringify(events)).toBe(JSON.stringify(expected));
});
