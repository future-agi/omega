import { describe, expect, it, vi } from "vitest";
import { estimateContextTokens } from "./context-budget.js";
import { createRelevanceJudgeMock } from "./relevance-judge-port.js";
import { RuntimeContextManager } from "./runtime-context-manager.js";
import type { Message, ModelProvider } from "./types.js";

const thresholds = { compactAtTokenFraction: 0.7, consolidateAtEpisodicPressure: 10, stuckRepeatCount: 3, stallTurns: 5, maxFreshStarts: 3 };
const anchor = { systemPrompt: "Keep state", goal: "Continue", constraints: [] };
const history = (count: number): Message[] => [
  { role: "system", content: anchor.systemPrompt },
  ...Array.from({ length: count }, (_, i): Message => ({
    role: i % 2 === 0 ? "user" : "assistant", content: `turn ${i}: ${"x".repeat(1200)}`
  }))
];

describe("DX2-SOL-5: sizing and helper engagement are independent", () => {
  for (const perTurnRecall of [false, true]) {
    it(`bounds a sub-threshold request without judge, chunker, or ${perTurnRecall ? "per-turn" : "configured"} recall calls`, async () => {
      const relevanceJudge = createRelevanceJudgeMock({});
      const judge = vi.spyOn(relevanceJudge, "judge");
      const chunk = vi.fn(async () => { throw new Error("No chunker spend on sizing"); });
      const recall = vi.fn(async () => { throw new Error("No recall on sizing"); });
      const confidence = vi.fn(async () => { throw new Error("No metacognition on sizing"); });
      const generate = vi.fn(async () => { throw new Error("No provider on sizing"); });
      const provider: ModelProvider = { id: "declared-small", supports: ["text"], generate,
        limits: { inputTokens: { value: 4096, source: "catalog" } } };
      const manager = new RuntimeContextManager({
        thresholds, model: provider, engageMinTokens: 8000,
        ports: { relevanceJudge, chunker: { id: "chunker-spy", recode: chunk } },
        ...(perTurnRecall ? {} : { recall }),
        metacognition: { id: "confidence-spy", assessConfidence: confidence }, metacognitionTrigger: "always"
      });
      const messages = history(20);
      const original = structuredClone(messages);
      const result = await manager.assemble({ turn: 1, anchor, messages, ...(perTurnRecall ? { recall } : {}) });
      expect.soft(estimateContextTokens(result.turnMessages)).toBeLessThanOrEqual(4096);
      expect.soft(result.evictedCount).toBeGreaterThan(0);
      expect(result.engaged).toBe(false);
      expect(result.recalled).toEqual([]);
      expect(result.droppedFromView?.messages).toBeGreaterThan(0);
      await manager.reviewTurn({ turn: 1, anchor, messages: result.turnMessages, estTokens: result.estTokens,
        rotSignals: [], repeatCount: 0, turnsSinceCoreProgress: 0, sandboxId: "fixture" });
      for (const helper of [judge, chunk, recall, confidence, generate]) expect(helper).not.toHaveBeenCalled();
      expect(messages).toEqual(original);
    });
  }

  it("reserves prompt overhead even when transcript alone fits the declared window", async () => {
    const messages = history(10);
    const promptOverheadTokens = 1200;
    expect(estimateContextTokens(messages)).toBeLessThan(4096);
    const manager = new RuntimeContextManager({ thresholds, model: {
      id: "small", supports: ["text"], limits: { inputTokens: { value: 4096, source: "catalog" } },
      async generate() { throw new Error("No provider call"); }
    }, engageMinTokens: 8000 });
    const result = await manager.assemble({ turn: 1, anchor, messages, promptOverheadTokens });
    expect(estimateContextTokens(result.turnMessages) + promptOverheadTokens).toBeLessThanOrEqual(4096);
    expect(result.engaged).toBe(false);
    expect(result.evictedCount).toBeGreaterThan(0);
  });

  it("honors a smaller explicit override without engaging helpers", async () => {
    const manager = new RuntimeContextManager({ thresholds, engageMinTokens: 8000, windowMax: 4096,
      model: { id: "large", supports: ["text"], limits: { inputTokens: { value: 32_000, source: "catalog" } },
        async generate() { throw new Error("No provider call"); } } });
    const result = await manager.assemble({ turn: 1, anchor, messages: history(20) });
    expect(estimateContextTokens(result.turnMessages)).toBeLessThanOrEqual(4096);
    expect(manager.window).toMatchObject({ tokens: 4096, source: "option" });
    expect(result.engaged).toBe(false);
  });
});
