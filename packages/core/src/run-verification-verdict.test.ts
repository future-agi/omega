import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import { InMemoryTraceSink } from "./tracing.js";
import {
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  createModelAdversarialVerifier,
  type AdversarialVerifier,
  type InjectedAdversarialVerifyRuntimeOptions
} from "./adversarial-verify.js";
import type { AgentSpec, ModelProvider, ModelResponse } from "./index.js";

// `RunOutput.verificationVerdict` states the verifier's verdict on the delivered answer in one word,
// next to a run that still completed: a refuted answer delivered under `deliver_refuted` must not
// read as a plain success.

class DoneProvider implements ModelProvider {
  readonly id = "done-model";
  readonly supports = ["text"] as const;
  calls = 0;
  async generate(): Promise<ModelResponse> {
    this.calls += 1;
    return { content: `answer attempt ${this.calls}` };
  }
}

const agent: AgentSpec = {
  id: "verdict-agent",
  name: "Verdict",
  instructions: "Solve it.",
  model: "done-model",
  tools: [],
  sandbox: { mode: "none" }
};

function verifierOf(accept: boolean): AdversarialVerifier {
  return {
    async verify() {
      return accept
        ? { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_correct", accept: true }
        : { protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, verdict: "likely_wrong", accept: false, refutation: "the new branch has no test" };
    }
  };
}

function runtimeWith(adversarialVerify?: InjectedAdversarialVerifyRuntimeOptions) {
  const trace = new InMemoryTraceSink();
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(new DoneProvider()),
    tools: new ToolRegistry(),
    trace,
    maxTurns: 6,
    ...(adversarialVerify !== undefined ? { adversarialVerify } : {})
  });
  return { runtime, trace };
}

describe("RunOutput.verificationVerdict", () => {
  it("is refuted when the answer was delivered after the verifier still refuted it, and the run still completes", async () => {
    const { runtime, trace } = runtimeWith({ verifier: verifierOf(false), maxRetries: 1, exhaustion: "deliver_refuted" });
    const output = await runtime.run(agent, { input: "fix the off-by-one", sessionId: "verdict-refuted" });
    expect(output.content).toBe("answer attempt 4"); // e17e0511: 1 answer + 1 repair + 2 default continuations
    expect(output.verificationVerdict).toBe("refuted");
    // The receipt stays the detailed source the verdict is read from.
    expect(output.metadata?.adversarialVerification).toMatchObject({ status: "refuted" });
    const kinds = (await trace.list()).map((event) => event.kind);
    expect(kinds).toContain("run.finished");
    expect(kinds).not.toContain("run.failed");
  });

  it("is verified when the verifier accepted the delivered answer", async () => {
    const { runtime } = runtimeWith({ verifier: verifierOf(true) });
    const output = await runtime.run(agent, { input: "fix the off-by-one", sessionId: "verdict-verified" });
    expect(output.verificationVerdict).toBe("verified");
    expect(output.metadata?.adversarialVerification).toMatchObject({ status: "verified" });
  });

  it("is unverified when the verifier abstained because every verifier call failed", async () => {
    const { runtime } = runtimeWith({
      verifier: createModelAdversarialVerifier({
        generate: async () => { throw new Error("429 Too Many Requests"); },
        onError: "block"
      }),
      maxRetries: 1,
      exhaustion: "deliver_refuted"
    });
    const output = await runtime.run(agent, { input: "fix the off-by-one", sessionId: "verdict-abstained" });
    expect(output.metadata?.adversarialVerification).toMatchObject({ status: "abstained" });
    expect(output.verificationVerdict).toBe("unverified");
  });

  it("is absent when no verifier is configured", async () => {
    const { runtime } = runtimeWith();
    const output = await runtime.run(agent, { input: "fix the off-by-one", sessionId: "verdict-none" });
    expect(Object.hasOwn(output, "verificationVerdict")).toBe(false);
  });

  it("is absent when the caller skipped the verifier for this run", async () => {
    const { runtime } = runtimeWith({ verifier: verifierOf(false), maxRetries: 1, exhaustion: "deliver_refuted" });
    const output = await runtime.run(agent, { input: "background lane", sessionId: "verdict-skip" }, { skipAdversarialVerify: true });
    expect(Object.hasOwn(output, "verificationVerdict")).toBe(false);
  });
});
