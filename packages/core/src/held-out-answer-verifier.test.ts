import { describe, it, expect } from "vitest";
import {
  heldOutGate,
  rewardThresholdScorer,
  normalizedExactMatchScorer,
  defaultNormalize,
  rewardFromResultJson,
  assertReferenceIsolated,
  type HeldOutReference,
} from "./held-out-answer-verifier.js";
import { returnWithProof, nonVacuousProof } from "./proof-gate.js";

// A producer result that carries BOTH a final answer AND a self-serving "I am correct" claim — the gate must
// ignore the claim and grade only against the held-out reference.
interface Solved {
  readonly answer: string;
  readonly producerSaysCorrect: boolean;
}

const answerRef = (gold: string): HeldOutReference => ({ kind: "answer", gold });

describe("held-out-answer-verifier — producer-independent acceptance", () => {
  it("rejects a confident-wrong output even when the producer claims it is correct", async () => {
    const gate = heldOutGate<Solved>({
      outputOf: (r) => r.answer,
      source: () => answerRef("Paris"),
      scorer: normalizedExactMatchScorer(),
    });
    const out = await gate({ answer: "London", producerSaysCorrect: true });
    expect(out.proven).toBe(false);
    expect(out.evidence).toContain("london");
    expect(out.evidence).toContain("paris");
  });

  it("accepts a correct output (normalization: case/space/punctuation insensitive)", async () => {
    const gate = heldOutGate<Solved>({
      outputOf: (r) => r.answer,
      source: () => answerRef("Paris"),
      scorer: normalizedExactMatchScorer(),
    });
    const out = await gate({ answer: "  paris. ", producerSaysCorrect: false });
    expect(out.proven).toBe(true);
  });

  it("reward scorer: pass iff held-out reward >= threshold", async () => {
    const pass = await heldOutGate<Solved>({
      outputOf: (r) => r.answer,
      source: (): HeldOutReference => ({ kind: "reward", reward: 1 }),
      scorer: rewardThresholdScorer(1),
    })({ answer: "whatever", producerSaysCorrect: false });
    expect(pass.proven).toBe(true);

    const fail = await heldOutGate<Solved>({
      outputOf: (r) => r.answer,
      source: (): HeldOutReference => ({ kind: "reward", reward: 0.5 }),
      scorer: rewardThresholdScorer(1),
    })({ answer: "whatever", producerSaysCorrect: false });
    expect(fail.proven).toBe(false);
  });

  it("is fail-closed when the held-out reference cannot be loaded", async () => {
    const gate = heldOutGate<Solved>({
      outputOf: (r) => r.answer,
      source: () => {
        throw new Error("answer key unreachable");
      },
      scorer: normalizedExactMatchScorer(),
    });
    const out = await gate({ answer: "Paris", producerSaysCorrect: true });
    expect(out.proven).toBe(false);
    expect(out.failure).toBe("missing");
    expect(out.evidence).toContain("unreachable");
  });

  it("is fail-closed when the scorer throws", async () => {
    const gate = heldOutGate<Solved>({
      outputOf: (r) => r.answer,
      source: () => answerRef("Paris"),
      scorer: () => {
        throw new Error("scorer boom");
      },
    });
    const out = await gate({ answer: "Paris", producerSaysCorrect: true });
    expect(out.proven).toBe(false);
    expect(out.failure).toBe("error");
  });

  it("composes with returnWithProof — retries a wrong producer, accepts only the correct output", async () => {
    let attempt = 0;
    const gated = await returnWithProof<Solved>({
      produce: () => {
        attempt += 1;
        return { answer: attempt < 2 ? "London" : "Paris", producerSaysCorrect: true };
      },
      proof: heldOutGate<Solved>({
        outputOf: (r) => r.answer,
        source: () => answerRef("Paris"),
        scorer: normalizedExactMatchScorer(),
      }),
      maxAttempts: 3,
    });
    expect(gated.proven).toBe(true);
    expect(gated.value.answer).toBe("Paris");
    expect(gated.attempts).toBe(2);
  });

  it("composes with nonVacuousProof — a held-out gate stays non-vacuous (fails on a mutated answer)", async () => {
    const state = { answer: "Paris" };
    const proof = nonVacuousProof<typeof state>(
      heldOutGate<typeof state>({
        outputOf: (r) => r.answer,
        source: () => answerRef("Paris"),
        scorer: normalizedExactMatchScorer(),
      }),
      { mutate: (s) => { s.answer = "Berlin"; }, restore: (s) => { s.answer = "Paris"; } },
    );
    const out = await proof(state);
    expect(out.proven).toBe(true);
    expect(out.provenance?.mutationAttempted).toBe(true);
  });
});

describe("held-out-answer-verifier — helpers", () => {
  it("defaultNormalize folds case/whitespace/surrounding punctuation", () => {
    expect(defaultNormalize("  The   ANSWER. ")).toBe("the answer");
    expect(defaultNormalize('"42"')).toBe("42");
  });

  it("rewardFromResultJson reads verifier_result.rewards.reward, defaults to 0", () => {
    expect(rewardFromResultJson(JSON.stringify({ verifier_result: { rewards: { reward: 1 } } }))).toEqual({ kind: "reward", reward: 1 });
    expect(rewardFromResultJson(JSON.stringify({ verifier_result: {} }))).toEqual({ kind: "reward", reward: 0 });
  });

  it("assertReferenceIsolated throws when the answer key is inside the solver sandbox", () => {
    expect(() => assertReferenceIsolated("/host/jobs/run1/result.json", "/sandbox/agent")).not.toThrow();
    expect(() => assertReferenceIsolated("/sandbox/agent/result.json", "/sandbox/agent")).toThrow(/not isolated/i);
    expect(() => assertReferenceIsolated("/sandbox/agent", "/sandbox/agent")).toThrow(/not isolated/i);
  });
});
