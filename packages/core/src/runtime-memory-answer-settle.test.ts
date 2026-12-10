import { describe, expect, it } from "vitest";
import { memoryAnswerSettleSkip, settleMemoryAnswer, type MemoryAnswerSettleInput } from "./runtime-memory-answer-settle.js";
import type { ModelResponse } from "./types.js";

const entries = [{}] as unknown as MemoryAnswerSettleInput["contextPack"]["entries"];
const base = (over: Partial<MemoryAnswerSettleInput> = {}): MemoryAnswerSettleInput => ({
  finalResponse: { content: "I do not have that." }, stopReason: undefined, selectsToolOutput: false,
  contextPack: { entries }, userInput: "What drink do I prefer?", ...over
});

describe("memory answer settle stage (no steps yet)", () => {
  it("skips each turn a step must never touch, and runs on a recalled question", () => {
    expect(memoryAnswerSettleSkip(base())).toBeUndefined();
    expect(memoryAnswerSettleSkip(base({ finalResponse: undefined }))).toBe("no_response");
    expect(memoryAnswerSettleSkip(base({ finalResponse: { content: "", handoff: {} } as unknown as ModelResponse }))).toBe("handoff");
    expect(memoryAnswerSettleSkip(base({ finalResponse: { content: "", decline: {} } as unknown as ModelResponse }))).toBe("decline");
    expect(memoryAnswerSettleSkip(base({ stopReason: "model_call_limit" }))).toBe("model_call_limit");
    expect(memoryAnswerSettleSkip(base({ selectsToolOutput: true }))).toBe("tool_output");
    expect(memoryAnswerSettleSkip(base({ contextPack: { entries: [] } }))).toBe("no_entries");
    expect(memoryAnswerSettleSkip(base({ userInput: "Write a config with a timeout" }))).toBe("not_question");
  });

  it("returns the very response it was given", async () => {
    const input = base();
    expect(await settleMemoryAnswer(input)).toBe(input.finalResponse);
    expect(await settleMemoryAnswer(base({ finalResponse: undefined }))).toBeUndefined();
  });
});
