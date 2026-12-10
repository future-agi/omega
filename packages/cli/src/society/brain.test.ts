import { describe, expect, it } from "vitest";
import { createNullBrain, isEmptyRecall, EMPTY_BRAIN_RECALL } from "./brain.js";

describe("SocietyBrain facade (Phase D2 seam)", () => {
  it("the null brain recalls nothing and persists nothing (honest no-op, not a fake learner)", async () => {
    const brain = createNullBrain("brain disabled for test");
    const recall = await brain.recall({ text: "anything" });
    expect(recall).toEqual(EMPTY_BRAIN_RECALL);
    expect(isEmptyRecall(recall)).toBe(true);
    const write = await brain.contribute({ goal: "g", artifact: "a", executionVerified: true, provenance: { source: "society-chat" } });
    expect(write).toEqual({ written: false, reason: "brain disabled for test" });
    expect(brain.shared).toBe(false);
  });

  it("isEmptyRecall is false when any category has content", () => {
    expect(isEmptyRecall({ ...EMPTY_BRAIN_RECALL, insights: ["learned a thing"] })).toBe(false);
    expect(isEmptyRecall({ ...EMPTY_BRAIN_RECALL, toolNames: ["forged_tool"] })).toBe(false);
  });
});
