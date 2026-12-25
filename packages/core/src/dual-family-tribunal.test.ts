import { describe, expect, it, vi } from "vitest";
import {
  createDualFamilyTribunalOrchestrator,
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
    expect(result.tribunalFallbackUsed).toBe(false);
    expect(result.servedModels).toEqual(["family-a-model", "family-b-model"]);
    expect(primaryTribunal).not.toHaveBeenCalled();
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

  it("classifies provider refusal errors accurately", () => {
    expect(isProviderRefusalError(new Error("400 content_filter triggered"))).toBe(true);
    expect(isProviderRefusalError("safety policy violation")).toBe(true);
    expect(isProviderRefusalError(new Error("ECONNRESET socket hang up"))).toBe(false);
  });
});
