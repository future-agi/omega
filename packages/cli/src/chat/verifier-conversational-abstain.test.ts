import { describe, expect, it } from "vitest";
import type { ModelProvider } from "@omega/core";
import { createChatModelSkepticVerifier } from "./omega-runtime.js";
import { isConversationalTurn } from "../society/engagement-gate.js";

/**
 * THE TURN THAT FOUND THE ANSWER AND THREW IT AWAY.
 *
 * The owner asked for the weather in Oakland. The agent searched, got the forecast, and wrote an
 * answer — then the adversarial skeptic refuted it for omitting humidity, wind and precipitation,
 * burned all three repairs, and failed the whole message:
 *
 *   "Adversarial verification rejected the final solution after 3 repair retries: The solution does
 *    not provide current weather conditions, including humidity, wind speed, and precipitation
 *    status, only offering a temperature forecast."
 *
 * Chat runs `alpha-parity-v1`, a RELEASE posture whose own comment reads "with no isolated verifier
 * there is no verified pass, so the turn is refused rather than accepted". A conversational turn
 * states no contract, names no deliverable and asserts no postcondition, so an adversary told to
 * refute it can only invent a specification — which this verifier's prompt forbids twice and did
 * anyway, because an adversary with no contract will always find one.
 *
 * Abstention is the honest outcome and matches the shape already used when the skeptic cannot run.
 */

/** A skeptic that refutes EVERYTHING. If it is consulted at all, the turn dies — so its call count is the assertion. */
function alwaysRefutingProvider(calls: { n: number }): ModelProvider {
  return {
    id: "always-refutes",
    supports: { streaming: false, tools: false, modalities: ["text"] },
    async generate() {
      calls.n += 1;
      return {
        content: "VERDICT: WRONG\nFLAW: it omits humidity, wind speed and precipitation status.",
        toolCalls: []
      } as Awaited<ReturnType<ModelProvider["generate"]>>;
    }
  } as unknown as ModelProvider;
}

interface SkepticVerifierShape {
  readonly verifier: { verify(input: { task: string; solution: string; evidence: unknown[] }): Promise<{ accept?: boolean; verdict?: string }> };
}

function verifierFor(calls: { n: number }): SkepticVerifierShape {
  const provider = alwaysRefutingProvider(calls);
  // The factory's declared return type does not surface `verifier`; the runtime object does.
  return createChatModelSkepticVerifier({
    provider,
    getProvider: () => provider,
    getRunSignal: () => undefined,
    model: "test-model"
  }) as unknown as SkepticVerifierShape;
}

describe("the chat skeptic abstains on conversation", () => {
  const conversational = [
    "what's the weather in Oakland",
    "what is the weather in Oakland California today",
    "how are you",
    "status",
    "what happened",
  ];

  for (const task of conversational) {
    it(`never refutes ${JSON.stringify(task)}`, async () => {
      const calls = { n: 0 };
      const verdict = await verifierFor(calls).verifier.verify({
        task,
        solution: "It is about 22°C in Oakland today.",
        evidence: []
      });

      expect(verdict.accept).toBe(true);
      expect(verdict.verdict).toBe("uncertain");
      // ABSTAINED, not "asked and got lucky": a refuting skeptic must never have been consulted.
      expect(calls.n).toBe(0);
    });
  }

  /**
   * THE COUNTERWEIGHT — the gate is narrowed, not removed.
   *
   * This asserts the DISCRIMINATOR rather than a full refutation. Driving a real refutation through
   * this factory needs a live skeptic agent; a stub provider is not consulted by that path, so a
   * call-count assertion here would prove nothing about the real verifier (it read zero either way,
   * with the fix and without it). What decides the behaviour is whether the abstain branch can fire
   * at all, so that is what is pinned: for task-shaped turns it cannot, and verification proceeds
   * exactly as before.
   */
  it("cannot abstain on task-shaped turns", () => {
    for (const task of [
      "add retry logic to src/index.ts and make the failing tests pass",
      "fix the login bug",
      "refactor the retry helper and keep its behaviour",
      "deploy the service and run the tests",
      "research the competitive landscape and write it up",
    ]) {
      expect(isConversationalTurn(task), task).toBe(false);
    }
  });
});
