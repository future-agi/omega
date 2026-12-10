import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import { OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, type AdversarialVerifier, type AdversarialVerifyResult } from "./adversarial-verify.js";
import type { AgentSpec, ModelProvider, ModelRequest, ModelResponse } from "./index.js";

// `adversarialVerify.continueOnRefutation` is ON by default for an injected judgement verifier that delivers refuted
// answers: up to 2 continuations per run, inside the run's own turn and model-call limits. `false` (or
// `{ maxContinuations: 0 }`) turns it off.

class DoneProvider implements ModelProvider {
  readonly id = "done-model";
  readonly supports = ["text"] as const;
  readonly requests: ModelRequest[] = [];
  async generate(request: ModelRequest): Promise<ModelResponse> {
    this.requests.push({ ...request, messages: [...request.messages] });
    return { content: `answer attempt ${this.requests.length}` };
  }
}

const agent: AgentSpec = { id: "refdef-agent", name: "R", instructions: "Solve it.", model: "done-model", tools: [], sandbox: { mode: "none" } };
const refuted: AdversarialVerifyResult = { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "still wrong" };
const alwaysRefutes = (kind?: "executed"): AdversarialVerifier & { calls: number } => {
  const verifier = { calls: 0, ...(kind !== undefined ? { kind } : {}), async verify() { verifier.calls += 1; return refuted; } };
  return verifier;
};

async function runWith(adversarialVerify: Record<string, unknown>, maxTurns = 10, maxModelCalls?: number) {
  const provider = new DoneProvider();
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider), tools: new ToolRegistry(), trace, maxTurns, ...(maxModelCalls !== undefined ? { maxModelCalls } : {}),
    adversarialVerify: adversarialVerify as never
  });
  const run = runtime.run(agent, { input: "do it", sessionId: "refdef" });
  return { provider, trace, run };
}
const continued = (trace: InMemoryTraceSink) => trace.events.filter((event) => event.kind === "model.adversarial_verify.continued");

describe("adversarialVerify.continueOnRefutation default", () => {
  it("is on when unset: an always-refuting skeptic gets 2 continuations, then the refuted answer is delivered", async () => {
    const verifier = alwaysRefutes();
    const { provider, trace, run } = await runWith({ verifier, maxRetries: 1 });
    const out = await run;
    // 1 answer + 1 repair + 2 continuations, each checked once.
    expect(provider.requests).toHaveLength(4);
    expect(verifier.calls).toBe(4);
    expect(out.content).toBe("answer attempt 4");
    expect(out.metadata?.adversarialVerification).toMatchObject({ status: "refuted", retries: 1 });
    expect(continued(trace).map((event) => event.data)).toEqual([
      expect.objectContaining({ count: 1, max: 2 }), expect.objectContaining({ count: 2, max: 2 })
    ]);
  });

  it("is on with the default exhaustion and retries too", async () => {
    const verifier = alwaysRefutes();
    const { provider, trace, run } = await runWith({ verifier });
    await run;
    // 1 answer + 2 repairs (default maxRetries) + 2 continuations.
    expect(provider.requests).toHaveLength(5);
    expect(continued(trace)).toHaveLength(2);
  });

  it("continueOnRefutation: false turns it off: the refuted answer is delivered after the repairs", async () => {
    const verifier = alwaysRefutes();
    const { provider, trace, run } = await runWith({ verifier, maxRetries: 1, continueOnRefutation: false });
    const out = await run;
    expect(provider.requests).toHaveLength(2);
    expect(out.metadata?.adversarialVerification).toMatchObject({ status: "refuted", retries: 1 });
    expect(continued(trace)).toHaveLength(0);
  });

  it("(control) an explicit maxRetries: 0 (verify once, deliver) keeps the default off; an explicit continueOnRefutation still applies", async () => {
    const once = await runWith({ verifier: alwaysRefutes(), maxRetries: 0 });
    await once.run;
    expect(once.provider.requests).toHaveLength(1);
    expect(continued(once.trace)).toHaveLength(0);
    const asked = await runWith({ verifier: alwaysRefutes(), maxRetries: 0, continueOnRefutation: { maxContinuations: 1 } });
    await asked.run;
    expect(asked.provider.requests).toHaveLength(2);
    expect(continued(asked.trace)).toHaveLength(1);
  });

  it("(control) { maxContinuations: 0 } is off", async () => {
    const { provider, trace, run } = await runWith({ verifier: alwaysRefutes(), maxRetries: 1, continueOnRefutation: { maxContinuations: 0 } });
    await run;
    expect(provider.requests).toHaveLength(2);
    expect(continued(trace)).toHaveLength(0);
  });

  it("(control) fail_closed, and an executed verifier's default, still fail the run with no continuation", async () => {
    for (const options of [{ verifier: alwaysRefutes(), maxRetries: 1, exhaustion: "fail_closed" }, { verifier: alwaysRefutes("executed"), maxRetries: 1 }]) {
      const { provider, trace, run } = await runWith(options);
      await expect(run).rejects.toThrow();
      expect(provider.requests).toHaveLength(2);
      expect(continued(trace)).toHaveLength(0);
    }
  });

  it("the turn limit still wins over the default", async () => {
    const { provider, trace, run } = await runWith({ verifier: alwaysRefutes(), maxRetries: 1 }, 3);
    const out = await run;
    expect(provider.requests).toHaveLength(3);
    expect(continued(trace)).toHaveLength(1);
    expect(out.metadata?.adversarialVerification).toMatchObject({ status: "refuted" });
  });

  it("the model-call limit still wins over the default: no continuation is sent without a call left, and the run delivers", async () => {
    const { provider, trace, run } = await runWith({ verifier: alwaysRefutes(), maxRetries: 1 }, 10, 2);
    const out = await run;
    expect(provider.requests).toHaveLength(2);
    expect(continued(trace)).toHaveLength(0);
    expect(out.metadata?.adversarialVerification).toMatchObject({ status: "refuted" });
  });
});
