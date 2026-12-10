import { describe, expect, it } from "vitest";
import {
  AdversarialVerificationExhaustedError,
  createModelAdversarialVerifier,
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  runAgent,
  type AdversarialVerifier,
  type ModelProvider,
  type ModelRequest
} from "./index.js";

// Audit L06-F05: when the repair rounds ran out, the core default `fail_closed` threw a
// skeptic-refuted answer away (probe P5: "The answer is 42." refuted with "the answer omits the units",
// maxRetries 1, threw AdversarialVerificationExhaustedError). A judgement now delivers the answer with
// its `refuted` receipt; an executed verifier keeps failing the run; `exhaustion: "fail_closed"` is the
// opt-out.

const answerer: ModelProvider = {
  id: "answerer",
  supports: ["text"],
  async generate(_request: ModelRequest) {
    return { content: "The answer is 42." };
  }
};

const agentSpec = { name: "A", instructions: "Answer.", model: "answerer" };

/** The P5 verifier: a plain object that always refutes. */
const p5Verifier: AdversarialVerifier = {
  verify: async () => ({
    protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
    verdict: "likely_wrong",
    accept: false,
    refutation: "the answer omits the units"
  })
};

/** A model skeptic whose model always answers WRONG. */
const modelSkeptic = createModelAdversarialVerifier({
  generate: async () => "VERDICT: WRONG\nFLAW: the answer omits the units"
});

describe("adversarialVerify exhaustion default (L06-F05)", () => {
  it("delivers the P5 answer with a refuted receipt instead of throwing it away", async () => {
    const out = await runAgent(agentSpec, "What is 6*7?", {
      providers: [answerer],
      adversarialVerify: { verifier: p5Verifier, maxRetries: 1 }
    });
    expect(out.content).toBe("The answer is 42.");
    expect(out.metadata?.adversarialVerification).toMatchObject({ status: "refuted" });
  });

  it("delivers a model skeptic's refuted answer by default", async () => {
    const out = await runAgent(agentSpec, "What is 6*7?", {
      providers: [answerer],
      adversarialVerify: { verifier: modelSkeptic, maxRetries: 1 }
    });
    expect(out.content).toBe("The answer is 42.");
    expect(out.metadata?.adversarialVerification).toMatchObject({ status: "refuted" });
  });

  it("keeps failing the run for a verifier that declares kind executed", async () => {
    const executed: AdversarialVerifier = { kind: "executed", verify: p5Verifier.verify };
    await expect(
      runAgent(agentSpec, "What is 6*7?", { providers: [answerer], adversarialVerify: { verifier: executed, maxRetries: 1 } })
    ).rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);
  });

  it("fails the run with exhaustion: \"fail_closed\" (the opt-out)", async () => {
    await expect(
      runAgent(agentSpec, "What is 6*7?", {
        providers: [answerer],
        adversarialVerify: { verifier: modelSkeptic, maxRetries: 1, exhaustion: "fail_closed" }
      })
    ).rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);
  });

  it("marks the built-in model skeptic as kind model_skeptic", () => {
    expect(modelSkeptic.kind).toBe("model_skeptic");
  });
});
