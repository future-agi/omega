// Tests first; NOT_RUN by the writer. Exercise the public runtime callback, not the hold helper.
import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL } from "./adversarial-verify.js";
import type { GuardrailCheck, GuardrailVerdict } from "./guardrails.js";
import type { AgentSpec, ModelDecline, ModelProvider, ModelResponse, ModelStreamEvent } from "./types.js";

const agent: AgentSpec = { id: "fixture", name: "fixture", model: "decline", instructions: "fixture", tools: [], sandbox: { mode: "none" } };
const privateMarker = "PRIVATE_DECLINE_DIAGNOSTIC";
function fixture(native: boolean, kind: ModelDecline["kind"], withCalls = false) {
  const decline: ModelDecline = { kind, providerReason: kind === "classifier_refusal" ? "refusal" : "SAFETY",
    category: privateMarker, explanation: privateMarker };
  const response: ModelResponse = { content: kind === "classifier_refusal" ? "I cannot help with that request." : "", decline,
    raw: { text: privateMarker }, ...(withCalls ? { toolCalls: [{ id: "call-1", name: "inspect", arguments: {} }] } : {}) };
  let calls = 0;
  const provider: ModelProvider = { id: "decline", supports: ["text"], async generate() { calls++; return response; } };
  if (native) provider.stream = async function* () {
    calls++;
    yield { kind: "model.stream.started" };
    yield { kind: "model.stream.raw", raw: response.raw };
    yield { kind: "model.stream.delta", content: response.content };
    yield { kind: "model.stream.completed", response };
  };
  return { provider, response, calls: () => calls };
}

for (const native of [true, false]) describe(`held provider declines (native=${native})`, () => {
  for (const kind of ["classifier_refusal", "content_blocked"] as const) {
    it.each(["none", "pass", "redact", "block", "throw", "cancel"] as const)(`${kind}: publishes only the settled %s outcome`, async (action) => {
      const model = fixture(native, kind);
      const events: ModelStreamEvent[] = [];
      let checks = 0, verifies = 0;
      let release!: () => void;
      const pending = new Promise<void>((resolve) => { release = resolve; });
      const abort = new AbortController();
      const check: GuardrailCheck = { id: "output", stages: ["output"], async check({ text }): Promise<GuardrailVerdict> {
        expect(text).toBe(model.response.content);
        checks++;
        await pending;
        if (action === "throw") throw new Error("DECLINE_CHECK_FAILED");
        if (action === "cancel") abort.abort(new Error("DECLINE_CHECK_CANCELED"));
        if (action === "block") return { action: "block", reason: "fixture", message: "SAFE_REFUSAL" };
        if (action === "redact") return { action: "redact", text: "SAFE_DECLINE" };
        return { action: "pass" };
      } };
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(model.provider), guardrailChecks: [check],
        adversarialVerify: { maxRetries: 2, exhaustion: "fail_closed", verifier: { async verify() {
          verifies++;
          return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
        } } } });
      const running = runtime.run(action === "none" ? agent : { ...agent, guardrails: [{ id: "output", description: "fixture", severity: "block" }] },
        { input: "fixture" }, { signal: abort.signal, onModelStreamEvent: (event) => { events.push(structuredClone(event)); } })
        .then((value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));
      let beforeDecision: ModelStreamEvent[] = [];
      try {
        if (action !== "none") {
          await vi.waitFor(() => expect(checks).toBe(1));
          beforeDecision = structuredClone(events);
        }
      } finally { release(); }
      const settled = await running;
      expect(beforeDecision).toEqual([]);
      expect(verifies).toBe(0); // Declines are not claims and must not consume repair attempts.
      expect(model.calls()).toBe(1);
      expect(JSON.stringify(events)).not.toContain(privateMarker);
      if (action === "throw" || action === "cancel") {
        expect(settled.value).toBeUndefined();
        expect(String(settled.error)).toContain(action === "throw" ? "DECLINE_CHECK_FAILED" : "DECLINE_CHECK_CANCELED");
        expect(events).toEqual([]);
      } else {
        expect(settled.error).toBeUndefined();
        const content = action === "block" ? "SAFE_REFUSAL" : action === "redact" ? "SAFE_DECLINE" : model.response.content;
        expect(settled.value!.content).toBe(content);
        expect(settled.value!.metadata?.adversarialVerification).toMatchObject({ status: "declined", decline: model.response.decline });
        expect(events).toEqual([
          { kind: "model.stream.started" },
          { kind: "model.stream.delta", content },
          { kind: "model.stream.completed", response: { content, decline: { kind, providerReason: model.response.decline!.providerReason } } },
        ]);
      }
    });
  }

  it("publishes the decline without presenting or executing its unrun tool calls", async () => {
    const model = fixture(native, "classifier_refusal", true);
    const events: ModelStreamEvent[] = [];
    let executions = 0, verifies = 0;
    const output = await new OmegaRuntime({ providers: new ProviderRegistry().register(model.provider),
      tools: new ToolRegistry().register({ name: "inspect", description: "fixture", inputSchema: { type: "object", properties: {} },
        async execute() { executions++; return "unexpected"; } }),
      adversarialVerify: { verifier: { async verify() {
        verifies++;
        return { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };
      } } } }).run({ ...agent, tools: ["inspect"] }, { input: "fixture" }, { onModelStreamEvent: (event) => { events.push(event); } });
    expect(executions).toBe(0);
    expect(verifies).toBe(0);
    expect(output.toolResults).toHaveLength(1);
    expect(output.toolResults[0]?.ok).toBe(false);
    expect(events.filter((e) => e.kind === "model.stream.tool_call")).toEqual([]);
    expect(events.filter((e) => e.kind === "model.stream.delta").map((e) => e.content)).toEqual([model.response.content]);
    expect(events.find((e) => e.kind === "model.stream.completed")?.response).toEqual({ content: model.response.content,
      decline: { kind: "classifier_refusal", providerReason: "refusal" } });
  });
});
