import { describe, expect, it, vi } from "vitest";
import {
  createDualFamilyTribunalOrchestrator,
  detectReasoningEffortDrop,
  isAbstentionOrRefusalAnswer,
  isProviderRefusalError,
} from "./dual-family-tribunal.js";

describe("DualFamilyTribunalOrchestrator", () => {
  it("takes consensus fast-path in parallel without invoking the tribunal when both families agree", async () => {
    const primaryTribunal = vi.fn();
    const orchestrator = createDualFamilyTribunalOrchestrator<string>({
      leadA: async () => ({
        answer: "B",
        rawText: "Derivation A -> FINAL_ANSWER: B",
        servedModel: "family-a-model",
      }),
      leadB: async () => ({
        answer: "b",
        rawText: "Derivation B -> FINAL_ANSWER: b",
        servedModel: "family-b-model",
      }),
      primaryTribunal,
    });

    const result = await orchestrator.solve({ prompt: "Which option is correct?" });
    expect(result.route).toBe("consensus");
    expect(result.finalAnswer).toBe("B");
    expect(result.rescuedRefusalFrom).toBeNull();
    expect(result.abstentionBlockedConsensus).toBe(false);
    expect(result.tribunalFallbackUsed).toBe(false);
    expect(result.servedModels).toEqual(["family-a-model", "family-b-model"]);
    expect(primaryTribunal).not.toHaveBeenCalled();
  });

  it("supports 3-lead orthogonal consensus (2-of-3 agreement fast-path)", async () => {
    const primaryTribunal = vi.fn();
    const orchestrator = createDualFamilyTribunalOrchestrator<string>({
      leadA: async () => ({ answer: "42", rawText: "Lead A -> 42", servedModel: "claude" }),
      leadB: async () => ({ answer: "41", rawText: "Lead B -> 41", servedModel: "gpt" }),
      leadC: async () => ({ answer: "42", rawText: "Lead C -> 42", servedModel: "gemini" }),
      primaryTribunal,
    });

    const result = await orchestrator.solve({ prompt: "What is the answer?" });
    expect(result.route).toBe("consensus");
    expect(result.finalAnswer).toBe("42");
    expect(result.servedModels).toEqual(["claude", "gpt", "gemini"]);
    expect(primaryTribunal).not.toHaveBeenCalled();
  });

  it("blocks abstention/refusal strings from fast-path consensus and escalates to tribunal", async () => {
    const primaryTribunal = vi.fn(async () => ({
      answer: "1984",
      rawText: "Verified from primary source: 1984.",
      servedModel: "tribunal-model",
    }));

    const orchestrator = createDualFamilyTribunalOrchestrator<string>({
      leadA: async () => ({
        answer: "Unable to determine",
        rawText: "Ran out of steps -> Unable to determine",
        servedModel: "family-a-model",
      }),
      leadB: async () => ({
        answer: "Unable to determine",
        rawText: "Could not find -> Unable to determine",
        servedModel: "family-b-model",
      }),
      primaryTribunal,
    });

    const result = await orchestrator.solve({ prompt: "Find exact publication year." });
    expect(result.route).toBe("tribunal");
    expect(result.abstentionBlockedConsensus).toBe(true);
    expect(result.finalAnswer).toBe("1984");
    expect(primaryTribunal).toHaveBeenCalledTimes(1);
  });

  it("automatically rescues upstream provider safety/policy refusals via the alternate model family", async () => {
    const primaryTribunal = vi.fn();
    const orchestrator = createDualFamilyTribunalOrchestrator<string>({
      leadA: async () => {
        throw new Error("HTTP 400: request blocked by safety classifier refusal");
      },
      leadB: async () => ({
        answer: "C",
        rawText: "Careful biology derivation -> FINAL_ANSWER: C",
        servedModel: "family-b-model",
      }),
      primaryTribunal,
    });

    const result = await orchestrator.solve({ prompt: "PhD molecular biology question" });
    expect(result.route).toBe("lead_b_fallback");
    expect(result.finalAnswer).toBe("C");
    expect(result.rescuedRefusalFrom).toBe("lead_a");
    expect(result.leadA.refused).toBe(true);
    expect(primaryTribunal).not.toHaveBeenCalled();
  });

  it("invokes the fresh-context adversarial falsifier tribunal on disagreement", async () => {
    const primaryTribunal = vi.fn(async (input) => {
      expect(input.tribunalUserPrompt).toContain("SOLVER A (answer: 144)");
      expect(input.tribunalUserPrompt).toContain("SOLVER B (answer: 169)");
      return {
        answer: 169,
        rawText: "Falsified Solver A sign error; verified 13^2 = 169.",
        servedModel: "tribunal-a-model",
      };
    });

    const orchestrator = createDualFamilyTribunalOrchestrator<number>({
      leadA: async () => ({
        answer: 144,
        rawText: "Used n=12 -> 144",
        servedModel: "family-a-model",
      }),
      leadB: async () => ({
        answer: 169,
        rawText: "Boundary check gives n=13 -> 169",
        servedModel: "family-b-model",
      }),
      primaryTribunal,
    });

    const result = await orchestrator.solve({ prompt: "Compute the exact integer answer." });
    expect(result.route).toBe("tribunal");
    expect(result.finalAnswer).toBe(169);
    expect(result.tribunalFallbackUsed).toBe(false);
    expect(result.servedModels).toEqual(["family-a-model", "family-b-model", "tribunal-a-model"]);
    expect(primaryTribunal).toHaveBeenCalledTimes(1);
  });

  it("falls back to the alternate-family tribunal adjudicator if the primary tribunal refuses", async () => {
    const primaryTribunal = vi.fn(async () => ({
      answer: null,
      rawText: "",
      refused: true,
      error: "content_policy refusal",
      servedModel: "family-a-model",
    }));
    const fallbackTribunal = vi.fn(async () => ({
      answer: "D",
      rawText: "Verified D independently.",
      servedModel: "family-b-model",
    }));

    const orchestrator = createDualFamilyTribunalOrchestrator<string>({
      leadA: async () => ({ answer: "A", rawText: "Lead A", servedModel: "family-a-model" }),
      leadB: async () => ({ answer: "D", rawText: "Lead B", servedModel: "family-b-model" }),
      primaryTribunal,
      fallbackTribunal,
    });

    const result = await orchestrator.solve({ prompt: "Disagreed question" });
    expect(result.route).toBe("tribunal_fallback");
    expect(result.finalAnswer).toBe("D");
    expect(result.tribunalFallbackUsed).toBe(true);
    expect(primaryTribunal).toHaveBeenCalledTimes(1);
    expect(fallbackTribunal).toHaveBeenCalledTimes(1);
  });

  it("classifies provider refusals, abstention answers, and silent reasoning effort drops", () => {
    expect(isProviderRefusalError(new Error("400 content_filter triggered"))).toBe(true);
    expect(isProviderRefusalError("safety policy violation")).toBe(true);
    expect(isProviderRefusalError(new Error("ECONNRESET socket hang up"))).toBe(false);

    expect(isAbstentionOrRefusalAnswer("Unable to determine")).toBe(true);
    expect(isAbstentionOrRefusalAnswer("Cannot be determined from the text.")).toBe(true);
    expect(isAbstentionOrRefusalAnswer("   ")).toBe(true);
    expect(isAbstentionOrRefusalAnswer("Paris")).toBe(false);

    expect(detectReasoningEffortDrop({ requestedEffort: "high", reasoningTokens: 0 }).dropped).toBe(
      true,
    );
    expect(
      detectReasoningEffortDrop({ requestedEffort: "high", reasoningTokens: 450 }).dropped,
    ).toBe(false);
    expect(detectReasoningEffortDrop({ requestedEffort: "low", reasoningTokens: 0 }).dropped).toBe(
      false,
    );
  });

  it("protects a unique PROVEN_100 primary-source candidate via evidenceGate", async () => {
    const primaryTribunal = vi.fn(async () => ({
      answer: "wrong",
      rawText: "should not run",
    }));
    const orchestrator = createDualFamilyTribunalOrchestrator<string>({
      leadA: async () => ({
        answer: "wrong",
        rawText: "ungrounded guess A",
        evidence: { tier: "UNCERTAIN", method: "ungrounded" },
      }),
      leadB: async () => ({
        answer: "wrong",
        rawText: "ungrounded guess B",
        evidence: { tier: "UNCERTAIN", method: "ungrounded" },
      }),
      leadC: async () => ({
        answer: "1538",
        rawText: "verified from official PDF",
        evidence: { tier: "PROVEN_100", method: "local_file", sourceUri: "file:///report.pdf" },
      }),
      primaryTribunal,
      evidenceGate: true,
    });

    const result = await orchestrator.solve({ prompt: "Total earnings in millions?" });
    expect(result.route).toBe("evidence_gate");
    expect(result.finalAnswer).toBe("1538");
    expect(primaryTribunal).not.toHaveBeenCalled();
  });

  it("runs zero-anchor blindVerifier on disagreement and validates output contract", async () => {
    const blindVerifier = vi.fn(async (task) => {
      // Zero-anchor guarantee: blindVerifier only receives raw task prompt
      expect(task.prompt).toContain("Don't put the percent sign");
      return {
        answer: "6.57%",
        rawText: "Independent zero-anchor derivation: 6.57%",
        servedModel: "blind-verifier-model",
      };
    });
    const primaryTribunal = vi.fn(async () => ({
      answer: "3.89",
      rawText: "should not be needed",
    }));

    const orchestrator = createDualFamilyTribunalOrchestrator<string>({
      leadA: async () => ({ answer: "6.57%", rawText: "Lead A" }),
      leadB: async () => ({ answer: "3.89", rawText: "Lead B" }),
      blindVerifier,
      blindVerifyMode: "on_disagreement",
      primaryTribunal,
      outputContractGuard: true,
    });

    const result = await orchestrator.solve({
      prompt: "What was the annual percent change? Don't put the percent sign in your answer.",
    });
    expect(result.route).toBe("blind_verified");
    expect(result.finalAnswer).toBe("6.57");
    expect(result.outputContractValidation?.ok).toBe(false);
    expect(result.outputContractValidation?.normalizedSuggestion).toBe("6.57");
    expect(blindVerifier).toHaveBeenCalledTimes(1);
    expect(primaryTribunal).not.toHaveBeenCalled();
  });
});
