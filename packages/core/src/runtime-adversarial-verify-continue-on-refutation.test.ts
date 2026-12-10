import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, type AdversarialVerifier, type AdversarialVerifyResult } from "./adversarial-verify.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./index.js";

// `adversarialVerify.continueOnRefutation`: when a judgement verifier still refutes the answer after
// its repair rounds (exhaustion "deliver_refuted"), an opted-in run goes back to work within its own
// turn and model-call limits, up to `maxContinuations` times, before it delivers the refuted answer.

/** Answers "answer attempt N" on every call: the agent declares done each turn. */
class DoneProvider implements ModelProvider {
  readonly id = "done-model";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  async generate(request: ModelRequest): Promise<ModelResponse> {
    // Snapshot: the run keeps appending to its message list after this call.
    this.requests.push({ ...request, messages: [...request.messages] });
    return { content: `answer attempt ${this.requests.length}` };
  }
}

const agent: AgentSpec = {
  id: "refcont-agent",
  name: "R",
  instructions: "Solve it.",
  model: "done-model",
  tools: [],
  sandbox: { mode: "none" }
};

const refuted: AdversarialVerifyResult = {
  protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "still wrong"
};
const passed: AdversarialVerifyResult = { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true };

/** Refutes the first `refutations` answers, then accepts every later one. */
function scriptedVerifier(refutations: number): AdversarialVerifier & { calls: number } {
  const verifier = {
    calls: 0,
    async verify() {
      verifier.calls += 1;
      return verifier.calls <= refutations ? refuted : passed;
    }
  };
  return verifier;
}

// Typed `{}` so the option spreads into the runtime options before its declaration exists.
const continueOnRefutation = (maxContinuations: number): {} => ({ continueOnRefutation: { maxContinuations } });

function runtimeWith(input: {
  readonly provider: DoneProvider;
  readonly trace: InMemoryTraceSink;
  readonly verifier: AdversarialVerifier;
  readonly option?: {};
  readonly maxTurns?: number;
  readonly maxModelCalls?: number;
}): OmegaRuntime {
  return new OmegaRuntime({
    providers: new ProviderRegistry().register(input.provider),
    tools: new ToolRegistry(),
    trace: input.trace,
    maxTurns: input.maxTurns ?? 10,
    ...(input.maxModelCalls !== undefined ? { maxModelCalls: input.maxModelCalls } : {}),
    adversarialVerify: { verifier: input.verifier, maxRetries: 1, exhaustion: "deliver_refuted", ...(input.option ?? {}) }
  });
}

const kinds = (trace: InMemoryTraceSink, kind: string) => trace.events.filter((event) => event.kind === kind);
/** The exhausted and continued events, in trace order. */
const pairing = (trace: InMemoryTraceSink) => trace.events
  .filter((event) => event.kind === "model.adversarial_verify.exhausted" || event.kind === "model.adversarial_verify.continued")
  .map((event) => ({ kind: event.kind, data: event.data }));

describe("adversarialVerify.continueOnRefutation", () => {
  it("on: a skeptic that refutes twice then passes keeps the run working and delivers the passing answer", async () => {
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    const verifier = scriptedVerifier(2);
    const out = await runtimeWith({ provider, trace, verifier, option: continueOnRefutation(2) })
      .run(agent, { input: "do it", sessionId: "refcont-pass" });
    // One repair round (maxRetries 1) and then one continuation instead of delivering the refuted answer.
    expect(provider.requests).toHaveLength(3);
    expect(verifier.calls).toBe(3);
    expect(out.content).toBe("answer attempt 3");
    expect(out.metadata?.adversarialVerification).toMatchObject({ status: "verified" });
    // Each continuation is paired, in this order: exhausted (refuted, delivery "continued"), then continued.
    expect(pairing(trace)).toEqual([
      { kind: "model.adversarial_verify.exhausted", data: expect.objectContaining({ resolution: "refuted", delivery: "continued" }) },
      { kind: "model.adversarial_verify.continued", data: expect.objectContaining({ count: 1, max: 2 }) }
    ]);
    const continuation = provider.requests[2]!.messages.at(-1)!;
    expect(continuation.role).toBe("user");
    expect(continuation.metadata).toMatchObject({ runtimeContinuation: "adversarial_verify_continuation" });
    expect(continuation.content).toContain("still wrong");
  });

  it("on: a skeptic that always refutes stops after maxContinuations and delivers the refuted answer", async () => {
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    const verifier = scriptedVerifier(Number.POSITIVE_INFINITY);
    const out = await runtimeWith({ provider, trace, verifier, option: continueOnRefutation(2) })
      .run(agent, { input: "do it", sessionId: "refcont-bound" });
    // 1 answer + 1 repair (maxRetries) + 2 continuations, each checked once.
    expect(provider.requests).toHaveLength(4);
    expect(verifier.calls).toBe(4);
    expect(out.content).toBe("answer attempt 4");
    expect(out.metadata?.adversarialVerification).toMatchObject({ status: "refuted", retries: 1 });
    expect(kinds(trace, "model.adversarial_verify.continued")).toHaveLength(2);
    expect(kinds(trace, "model.adversarial_verify.exhausted").map((event) => event.data)).toEqual([
      expect.objectContaining({ delivery: "continued", resolution: "refuted" }),
      expect.objectContaining({ delivery: "continued", resolution: "refuted" }),
      expect.objectContaining({ delivery: "delivered_refuted", resolution: "refuted" })
    ]);
    const exhaustedThenContinued = (count: number) => [
      { kind: "model.adversarial_verify.exhausted", data: expect.objectContaining({ resolution: "refuted", delivery: "continued" }) },
      { kind: "model.adversarial_verify.continued", data: expect.objectContaining({ count }) }
    ];
    expect(pairing(trace)).toEqual([
      ...exhaustedThenContinued(1),
      ...exhaustedThenContinued(2),
      { kind: "model.adversarial_verify.exhausted", data: expect.objectContaining({ resolution: "refuted", delivery: "delivered_refuted" }) }
    ]);
  });

  it("on: the continued event is value-free: counts and the enum verdict, never the skeptic's text", async () => {
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    const verifier = scriptedVerifier(Number.POSITIVE_INFINITY);
    await runtimeWith({ provider, trace, verifier, option: continueOnRefutation(2) })
      .run(agent, { input: "do it", sessionId: "refcont-value-free" });
    const continued = kinds(trace, "model.adversarial_verify.continued").map((event) => event.data);
    expect(continued).toHaveLength(2);
    for (const data of continued) {
      expect(data).not.toHaveProperty("refutation");
      expect(JSON.stringify(data)).not.toContain("still wrong");
    }
    expect(continued).toEqual([
      { turn: 1, count: 1, max: 2, retries: 1, verdict: "likely_wrong" },
      { turn: 2, count: 2, max: 2, retries: 1, verdict: "likely_wrong" }
    ]);
  });

  it("on: the turn limit still wins; the last turn delivers the refuted answer without another continuation", async () => {
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    const verifier = scriptedVerifier(Number.POSITIVE_INFINITY);
    const out = await runtimeWith({ provider, trace, verifier, option: continueOnRefutation(5), maxTurns: 3 })
      .run(agent, { input: "do it", sessionId: "refcont-turns" });
    // Turn 0 answer, turn 1 repair, turn 2 continuation; no fourth model call.
    expect(provider.requests).toHaveLength(3);
    expect(kinds(trace, "model.adversarial_verify.continued")).toHaveLength(1);
    expect(out.content).toBe("answer attempt 3");
    expect(out.metadata?.adversarialVerification).toMatchObject({ status: "refuted" });
  });

  it("on: the model-call limit still wins; no continuation is sent without a call left, and the run still delivers", async () => {
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    const verifier = scriptedVerifier(Number.POSITIVE_INFINITY);
    const out = await runtimeWith({ provider, trace, verifier, option: continueOnRefutation(5), maxModelCalls: 3 })
      .run(agent, { input: "do it", sessionId: "refcont-calls" });
    // Call 1 answer, call 2 repair, call 3 continuation; the limit (default: throw past it) is never crossed.
    expect(provider.requests).toHaveLength(3);
    expect(kinds(trace, "model.adversarial_verify.continued")).toHaveLength(1);
    expect(kinds(trace, "run.model_call_limit")).toHaveLength(0);
    expect(out.content).toBe("answer attempt 3");
    expect(out.metadata?.adversarialVerification).toMatchObject({ status: "refuted" });
  });

  it("on: an answer no check judged is delivered abstained, never continued", async () => {
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    // Every check fails to judge (the verifier's own call failed): nothing was refuted.
    const unjudged: AdversarialVerifyResult = {
      protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "uncertain", accept: false, verificationUnavailable: "verifier_judgement"
    };
    let calls = 0;
    const verifier: AdversarialVerifier = { async verify() { calls += 1; return unjudged; } };
    const out = await runtimeWith({ provider, trace, verifier, option: continueOnRefutation(2) })
      .run(agent, { input: "do it", sessionId: "refcont-abstained" });
    // 1 answer + 1 repair (maxRetries), then delivered; no continuation.
    expect(provider.requests).toHaveLength(2);
    expect(calls).toBe(2);
    expect(out.content).toBe("answer attempt 2");
    expect(out.metadata?.adversarialVerification).toMatchObject({ status: "abstained", capability: "verifier_judgement" });
    expect(kinds(trace, "model.adversarial_verify.continued")).toHaveLength(0);
    expect(kinds(trace, "model.adversarial_verify.exhausted").map((event) => event.data)).toEqual([
      expect.objectContaining({ resolution: "abstained" })
    ]);
    expect(kinds(trace, "model.adversarial_verify.exhausted")[0]!.data).not.toHaveProperty("delivery");
  });

  it("off (false): one repair round, then the refuted answer is delivered exactly as before", async () => {
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    const verifier = scriptedVerifier(2);
    const out = await runtimeWith({ provider, trace, verifier, option: { continueOnRefutation: false } }).run(agent, { input: "do it", sessionId: "refcont-off" });
    expect(provider.requests).toHaveLength(2);
    expect(verifier.calls).toBe(2);
    expect(out.content).toBe("answer attempt 2");
    expect(out.metadata?.adversarialVerification).toMatchObject({ status: "refuted", mode: "injected", retries: 1 });
    expect(kinds(trace, "model.adversarial_verify.exhausted").map((event) => event.data)).toEqual([
      expect.objectContaining({ delivery: "delivered_refuted", retries: 1, attempts: 2 })
    ]);
    expect(kinds(trace, "model.adversarial_verify.continued")).toHaveLength(0);
    expect(provider.requests[1]!.messages.at(-1)!.metadata).toMatchObject({ runtimeContinuation: "adversarial_verify" });
  });

  it("refuses a maxContinuations that is not a nonnegative safe integer", () => {
    const provider = new DoneProvider();
    const trace = new InMemoryTraceSink();
    for (const bad of [-1, 1.5, Number.NaN]) {
      expect(() => runtimeWith({ provider, trace, verifier: scriptedVerifier(0), option: continueOnRefutation(bad) }))
        .toThrow(RangeError);
    }
  });
});

// `model.adversarial_verify.continue_skipped`: a value-free trace event on every exhausted refutation that
// does NOT continue while the option is set, with a closed-enum reason. Trace only; delivery is unchanged.
describe("adversarialVerify.continueOnRefutation: continue_skipped diagnostic", () => {
  const skipped = (trace: InMemoryTraceSink) => kinds(trace, "model.adversarial_verify.continue_skipped").map((event) => event.data);
  const always = (result: AdversarialVerifyResult): AdversarialVerifier => ({ async verify() { return result; } });

  it("unjudged: a verifier that could not judge is delivered abstained, and the event says why", async () => {
    const trace = new InMemoryTraceSink();
    const unjudged: AdversarialVerifyResult = {
      protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "uncertain", accept: false, verificationUnavailable: "verifier_judgement"
    };
    await runtimeWith({ provider: new DoneProvider(), trace, verifier: always(unjudged), option: continueOnRefutation(2) })
      .run(agent, { input: "do it", sessionId: "skip-unjudged" });
    expect(skipped(trace)).toEqual([expect.objectContaining({ reason: "unjudged", count: 0, max: 2 })]);
  });

  it("repair_none: a one-pass verdict is delivered at once", async () => {
    const trace = new InMemoryTraceSink();
    await runtimeWith({ provider: new DoneProvider(), trace, verifier: always({ ...refuted, repair: "none" }), option: continueOnRefutation(2) })
      .run(agent, { input: "do it", sessionId: "skip-repair-none" });
    expect(skipped(trace)).toEqual([expect.objectContaining({ reason: "repair_none" })]);
  });

  it("count_spent: the last refutation after maxContinuations continuations says the count is spent", async () => {
    const trace = new InMemoryTraceSink();
    await runtimeWith({ provider: new DoneProvider(), trace, verifier: scriptedVerifier(Number.POSITIVE_INFINITY), option: continueOnRefutation(2) })
      .run(agent, { input: "do it", sessionId: "skip-count" });
    expect(kinds(trace, "model.adversarial_verify.continued")).toHaveLength(2);
    expect(skipped(trace)).toEqual([expect.objectContaining({ reason: "count_spent", count: 2, max: 2 })]);
  });

  it("turn_bound: no turn is left for a continuation", async () => {
    const trace = new InMemoryTraceSink();
    await runtimeWith({ provider: new DoneProvider(), trace, verifier: scriptedVerifier(Number.POSITIVE_INFINITY), option: continueOnRefutation(5), maxTurns: 3 })
      .run(agent, { input: "do it", sessionId: "skip-turns" });
    expect(skipped(trace)).toEqual([expect.objectContaining({ reason: "turn_bound" })]);
  });

  it("model_call_bound: no model call is left for a continuation", async () => {
    const trace = new InMemoryTraceSink();
    await runtimeWith({ provider: new DoneProvider(), trace, verifier: scriptedVerifier(Number.POSITIVE_INFINITY), option: continueOnRefutation(5), maxModelCalls: 3 })
      .run(agent, { input: "do it", sessionId: "skip-calls" });
    expect(skipped(trace)).toEqual([expect.objectContaining({ reason: "model_call_bound" })]);
  });

  it("is value-free: reason, counts and the enum verdict only", async () => {
    const trace = new InMemoryTraceSink();
    await runtimeWith({ provider: new DoneProvider(), trace, verifier: always({ ...refuted, repair: "none" }), option: continueOnRefutation(2) })
      .run(agent, { input: "do it", sessionId: "skip-value-free" });
    const [data] = skipped(trace);
    expect(Object.keys(data!).sort()).toEqual(["count", "max", "reason", "retries", "turn", "verdict"]);
    expect(JSON.stringify(data)).not.toContain("still wrong");
  });

  it("is absent when the option is off, and when the answer continues", async () => {
    const off = new InMemoryTraceSink();
    await runtimeWith({ provider: new DoneProvider(), trace: off, verifier: scriptedVerifier(2) })
      .run(agent, { input: "do it", sessionId: "skip-off" });
    expect(skipped(off)).toHaveLength(0);
    const passing = new InMemoryTraceSink();
    await runtimeWith({ provider: new DoneProvider(), trace: passing, verifier: scriptedVerifier(2), option: continueOnRefutation(2) })
      .run(agent, { input: "do it", sessionId: "skip-continues" });
    expect(skipped(passing)).toHaveLength(0);
  });
});
