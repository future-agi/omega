// NOT_RUN by the writer. Red-first regression through the shipped OmegaRuntime; orchestrator qualification pending.
import { describe, expect, it, vi } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, type AdversarialVerifier } from "./adversarial-verify.js";
import type { AgentSpec, ModelProvider, ModelStreamEvent } from "./types.js";

const agent: AgentSpec = { id: "agent", name: "agent", model: "scripted", instructions: "fixture", tools: [], sandbox: { mode: "none" } };
const accept = { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true } as const;
const refute = { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "fixture rejection" } as const;
function fixture(verifier?: AdversarialVerifier, exhaustion: "fail_closed" | "deliver_refuted" = "fail_closed", maxRetries = 1) {
  let calls = 0;
  const provider: ModelProvider = { id: "scripted", supports: ["text"], async generate() { throw new Error("stream must be reached"); },
    async *stream() {
      const content = `candidate-${++calls}`;
      yield { kind: "model.stream.raw", raw: { secretDraft: content } } as ModelStreamEvent;
      yield { kind: "model.stream.reasoning", content } as ModelStreamEvent;
      yield { kind: "model.stream.delta", content } as ModelStreamEvent;
      yield { kind: "model.stream.completed", response: { content } } as ModelStreamEvent;
    } };
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), maxTurns: 5,
    ...(verifier ? { adversarialVerify: { verifier, maxRetries, exhaustion } } : {}) });
  return { runtime, calls: () => calls };
}

describe("DX6 verifier-bound stream", () => {
  it("emits no candidate channel while verification is pending; releases once after pass", async () => {
    const events: ModelStreamEvent[] = [];
    let verifyEntered = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const f = fixture({ async verify() { verifyEntered = true; await gate; return accept; } });
    const running = f.runtime.run(agent, { input: "fixture" }, { onModelStreamEvent(event) { events.push(event); } });
    let pendingEvents: ModelStreamEvent[] = [];
    try {
      await vi.waitFor(() => expect(verifyEntered).toBe(true));
      pendingEvents = [...events];
    } finally { release(); }
    const result = await running;
    expect(pendingEvents).toEqual([]);
    expect(result.content).toBe("candidate-1");
    expect(events.filter((e) => e.kind === "model.stream.delta").map((e) => e.content)).toEqual(["candidate-1"]);
    expect(events.filter((e) => e.kind === "model.stream.completed")).toHaveLength(1);
    expect(events.some((e) => ["model.stream.raw", "model.stream.reasoning"].includes(e.kind))).toBe(false);
    expect(f.calls()).toBe(1);
  });

  it("never publishes a refuted draft even when a repair succeeds", async () => {
    const events: ModelStreamEvent[] = [];
    let checks = 0;
    const f = fixture({ async verify() {
      return ++checks === 1 ? refute : accept;
    } });
    const result = await f.runtime.run(agent, { input: "fixture" }, { onModelStreamEvent: (event) => { events.push(event); } });
    expect(result.content).toBe("candidate-2");
    expect(JSON.stringify(events)).not.toContain("candidate-1");
    expect(events.filter((e) => e.kind === "model.stream.delta").map((e) => e.content)).toEqual(["candidate-2"]);
    expect(checks).toBe(2);
  });

  it.each(["fail_closed", "deliver_refuted"] as const)("withholds all candidate channels on exhaustion under %s", async (exhaustion) => {
    const events: ModelStreamEvent[] = [];
    const f = fixture({ async verify() { return refute; } }, exhaustion, 0);
    const running = f.runtime.run(agent, { input: "fixture" }, { onModelStreamEvent(event) { events.push(event); } });
    if (exhaustion === "fail_closed") await expect(running).rejects.toThrow();
    else expect((await running).metadata.adversarialVerification).toMatchObject({ status: "refuted" });
    expect(JSON.stringify(events)).not.toContain("candidate-1");
  });

  it("withholds a candidate if the verifier throws or cancellation arrives during verification", async () => {
    for (const cancel of [false, true]) {
      const events: ModelStreamEvent[] = [];
      const abort = new AbortController();
      const f = fixture({ async verify() { if (cancel) { abort.abort(); return accept; } throw new Error("fixture verifier error"); } }, "fail_closed", 0);
      await expect(f.runtime.run(agent, { input: "fixture" }, { signal: abort.signal, onModelStreamEvent(event) { events.push(event); } })).rejects.toThrow();
      expect(JSON.stringify(events)).not.toContain("candidate-1");
    }
  });

  it("leaves unverified streaming unchanged when no verifier or completion gate is configured", async () => {
    const events: ModelStreamEvent[] = [];
    const f = fixture();
    await f.runtime.run(agent, { input: "fixture" }, { onModelStreamEvent(event) { events.push(event); } });
    expect(events.map((e) => e.kind)).toContain("model.stream.raw");
    expect(events.map((e) => e.kind)).toContain("model.stream.reasoning");
    expect(events.filter((e) => e.kind === "model.stream.delta").map((e) => e.content)).toEqual(["candidate-1"]);
  });
});
