import { describe, expect, it, vi } from "vitest";
import {
  AdversarialVerificationExhaustedError, createOmega, InMemoryTraceSink,
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL, OmegaRuntime, ProviderRegistry,
  type AdversarialVerifier, type AgentSpec, type ModelProvider
} from "./index.js";

const invalidValues = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
const answerer: AgentSpec = { id: "answerer", name: "Answerer", instructions: "Answer.", model: "counting" };

function refutingVerifier(): { verifier: AdversarialVerifier; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    verifier: {
      async verify() {
        calls += 1;
        return {
          protocol: OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
          verdict: "likely_wrong", accept: false, refutation: "Fixture requires another attempt."
        };
      }
    }
  };
}

describe("finite adversarialVerify.maxRetries configuration", () => {
  for (const mode of ["injected", "executed_spec"] as const) {
    it.each(invalidValues)(`rejects ${mode} maxRetries %s during construction`, (value) => {
      const { verifier } = refutingVerifier();
      const adversarialVerify = mode === "injected"
        ? { mode, verifier, maxRetries: value }
        : { mode, maxRetries: value };
      for (const make of [
        () => new OmegaRuntime({ autoTracing: false, adversarialVerify }),
        () => createOmega({ autoTracing: false, adversarialVerify })
      ]) {
        expect(make).toThrow(RangeError);
        expect(make).toThrow(`adversarialVerify.maxRetries must be a finite number, got ${String(value)}.`);
      }
    });
  }

  it.each(invalidValues)("rejects maxRetries mutated to %s before run side effects", async (value) => {
    const { verifier, calls } = refutingVerifier();
    const adversarialVerify = { verifier, maxRetries: 2 };
    const generate = vi.fn(async () => ({ content: "candidate" }));
    const sandboxFactory = vi.fn(() => { throw new Error("sandbox must not be created"); });
    const provider: ModelProvider = { id: answerer.model, supports: ["text"], generate };
    const trace = new InMemoryTraceSink();
    const runtime = new OmegaRuntime({
      autoTracing: false, trace, sandboxFactory, adversarialVerify,
      maxTurns: 2, providers: new ProviderRegistry().register(provider)
    });
    adversarialVerify.maxRetries = value;
    const result = runtime.run(answerer, { input: "go" });
    await expect(result).rejects.toBeInstanceOf(RangeError);
    await expect(result).rejects.toThrow(`adversarialVerify.maxRetries must be a finite number, got ${String(value)}.`);
    expect(generate).not.toHaveBeenCalled();
    expect(sandboxFactory).not.toHaveBeenCalled();
    expect(calls()).toBe(0);
    expect(await trace.list()).toEqual([]);
  });

  it.each([[undefined, 2], [0, 0], [-2, 0], [0.5, 0], [1, 1], [3, 3], [2.75, 2]] as const)(
    "retains the repair budget for %s", async (value, retries) => {
      const { verifier, calls } = refutingVerifier();
      const generate = vi.fn(async () => ({ content: "candidate" }));
      const provider: ModelProvider = { id: answerer.model, supports: ["text"], generate };
      const adversarialVerify = {
        verifier, exhaustion: "fail_closed" as const,
        ...(value === undefined ? {} : { maxRetries: value })
      };
      const app = createOmega({ autoTracing: false, providers: [provider], agents: [answerer], adversarialVerify });
      await expect(app.run("go")).rejects.toBeInstanceOf(AdversarialVerificationExhaustedError);
      expect(calls()).toBe(retries + 1);
      expect(generate).toHaveBeenCalledTimes(retries + 1);
    }
  );

  it("leaves verification disabled when absent", async () => {
    const generate = vi.fn(async () => ({ content: "done" }));
    const app = createOmega({
      autoTracing: false, agents: [answerer], providers: [{ id: answerer.model, supports: ["text"], generate }]
    });
    expect((await app.run("go")).content).toBe("done");
    expect(generate).toHaveBeenCalledTimes(1);
    expect(app.runtime.adversarialVerify).toBeUndefined();
  });

  it("keeps skipAdversarialVerify from reading an unused retry limit", async () => {
    const { verifier, calls } = refutingVerifier();
    const adversarialVerify = { verifier, maxRetries: 2 };
    const generate = vi.fn(async () => ({ content: "done" }));
    const provider: ModelProvider = { id: answerer.model, supports: ["text"], generate };
    const runtime = new OmegaRuntime({
      autoTracing: false, adversarialVerify, providers: new ProviderRegistry().register(provider)
    });
    adversarialVerify.maxRetries = Number.NaN;
    const output = await runtime.run(answerer, { input: "go" }, { skipAdversarialVerify: true });
    expect(output.content).toBe("done");
    expect(calls()).toBe(0);
    expect(generate).toHaveBeenCalledTimes(1);
  });
});
