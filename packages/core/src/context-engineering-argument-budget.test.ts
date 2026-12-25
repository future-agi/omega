import { describe, expect, it, vi } from "vitest";
import { estimateContextTokens, estimateMessageTokens } from "./context-budget.js";
import type { RelevanceJudgePort } from "./relevance-judge-port.js";
import { RuntimeContextManager } from "./runtime-context-manager.js";
import type { Message } from "./types.js";
import { admitToWorkingSet } from "./working-memory.js";

const ANCHOR = { systemPrompt: "sys", goal: "fix", constraints: [] };
const ADMIT_ALL: RelevanceJudgePort = {
  id: "argument-budget-test",
  async judge() {
    return { similarity: 1, reliability: 1, informationValue: 1, recommendation: "admit-full" };
  }
};

function manager(keepRecent = 1): RuntimeContextManager {
  return new RuntimeContextManager({
    windowMax: 1_000,
    admitTokenFraction: 0.6,
    keepRecent,
    ports: { relevanceJudge: ADMIT_ALL },
    thresholds: {
      compactAtTokenFraction: 0.7,
      consolidateAtEpisodicPressure: 10,
      stuckRepeatCount: 3,
      stallTurns: 5,
      maxFreshStarts: 3
    }
  });
}

function toolUnit(patch: string, reasoning?: string): [Message, Message] {
  return [
    {
      role: "assistant",
      content: "",
      toolCalls: [{
        id: "c1",
        name: "apply_patch",
        arguments: { patch },
        ...(reasoning !== undefined
          ? { providerMetadata: { chatCompletions: { reasoningContent: reasoning } } }
          : {})
      }]
    },
    { role: "tool", toolCallId: "c1", content: "ok" }
  ];
}

const PAYLOADS = ["tool-call arguments", "replayed reasoning"] as const;

function payloadUnit(kind: typeof PAYLOADS[number], size: number): [Message, Message] {
  return kind === "tool-call arguments"
    ? toolUnit("x".repeat(size))
    : toolUnit("", "r".repeat(size));
}

describe("relevance-path message token accounting", () => {
  it.each(PAYLOADS)("excludes oversized older %s while preserving a short recent suffix", async (kind) => {
    const earlier: Message = { role: "user", content: "apply the patch" };
    const [call, result] = payloadUnit(kind, 8_000);
    const recent: Message = { role: "user", content: "continue" };
    const messages: Message[] = [
      { role: "system", content: ANCHOR.systemPrompt }, earlier, call, result, recent
    ];

    // The oversized item is an ordinary candidate, not part of keepRecent.
    expect(estimateMessageTokens(call)).toBeGreaterThan(2_000);
    expect(estimateMessageTokens(recent)).toBeLessThan(10);
    const assembled = await manager().assemble({ turn: 1, anchor: ANCHOR, messages });

    expect(assembled.engaged).toBe(true);
    expect(assembled.budgetTokens).toBe(600);
    expect(assembled.turnMessages[0]).toEqual({ role: "system", content: "sys" });
    expect(assembled.turnMessages.slice(-2)).toEqual([earlier, recent]);
    expect(assembled.turnMessages.at(-1)).toBe(recent);
    expect(assembled.evictedCount).toBeGreaterThan(0);
    expect(estimateContextTokens(assembled.turnMessages)).toBeLessThanOrEqual(600);
    expect(assembled.estTokens).toBeLessThanOrEqual(600);
    // Assembly must not strip arguments or reasoning from the persistent transcript.
    expect(messages[2]).toBe(call);
    expect(estimateMessageTokens(call)).toBeGreaterThan(2_000);
  });

  it.each(PAYLOADS)("reserves pinned %s before admitting older text", async (kind) => {
    const older: Message = { role: "user", content: "u".repeat(1_200) };
    const [call, result] = payloadUnit(kind, 1_200);
    const recent: Message = { role: "user", content: "continue" };
    const pinned = [call, result, recent];

    // Each portion fits by itself; their combination exceeds the 600-token working set.
    expect(estimateContextTokens(pinned)).toBeLessThan(600);
    expect(estimateMessageTokens(older)).toBeLessThan(600);
    expect(estimateContextTokens([older, ...pinned])).toBeGreaterThan(600);
    const assembled = await manager(3).assemble({
      turn: 1, anchor: ANCHOR, messages: [older, ...pinned]
    });

    expect(assembled.engaged).toBe(true);
    expect(assembled.budgetTokens).toBe(600);
    expect(assembled.turnMessages.slice(2)).toEqual(pinned);
    expect(assembled.turnMessages.at(-3)).toBe(call);
    expect(assembled.turnMessages.at(-2)).toBe(result);
    expect(assembled.turnMessages.at(-1)).toBe(recent);
    expect(assembled.evictedCount).toBe(1);
    expect(estimateContextTokens(assembled.turnMessages)).toBeLessThanOrEqual(600);
    expect(assembled.estTokens).toBe(estimateContextTokens(assembled.turnMessages));
  });

  it("charges the full tool-call cost at the inclusive admission boundary", async () => {
    const [call] = toolUnit("x".repeat(8_000));
    const cost = estimateMessageTokens(call);
    const ports = { relevanceJudge: ADMIT_ALL };
    const tooSmall = await admitToWorkingSet(
      ANCHOR.goal, [call], { maxTokens: cost - 1, maxChunks: 1 }, ports, 0
    );
    const exact = await admitToWorkingSet(
      ANCHOR.goal, [call], { maxTokens: cost, maxChunks: 1 }, ports, 0
    );

    expect(tooSmall.admittedVerbatim).toEqual([]);
    expect(tooSmall.evicted).toEqual([call]);
    expect(exact.admittedVerbatim).toEqual([call]);
    expect(exact.evicted).toEqual([]);
  });

  it("keeps a small older tool-call/result unit that fits the budget", async () => {
    const earlier: Message = { role: "user", content: "apply the patch" };
    const [call, result] = toolUnit("small patch");
    const recent: Message = { role: "user", content: "continue" };
    const body = [earlier, call, result, recent];
    const assembled = await manager().assemble({ turn: 1, anchor: ANCHOR, messages: body });

    expect(assembled.engaged).toBe(true);
    expect(assembled.budgetTokens).toBe(600);
    expect(assembled.turnMessages.slice(2)).toEqual(body);
    expect(assembled.evictedCount).toBe(0);
    expect(assembled.estTokens).toBe(estimateContextTokens(assembled.turnMessages));
    expect(assembled.estTokens).toBeLessThan(600);
  });

  it("still protects an oversized recent tool unit when the pinned suffix alone exceeds the budget", async () => {
    const [call, result] = toolUnit("x".repeat(8_000));
    const recent: Message = { role: "user", content: "continue" };
    const pinned = [call, result, recent];
    const assembled = await manager(3).assemble({ turn: 1, anchor: ANCHOR, messages: pinned });

    expect(assembled.engaged).toBe(true);
    expect(assembled.budgetTokens).toBe(600);
    expect(assembled.turnMessages.slice(2)).toEqual(pinned);
    expect(assembled.evictedCount).toBe(0);
    expect(assembled.estTokens).toBeGreaterThan(600);
  });

  it("keeps the relevance judge's content-only input separate from token accounting", async () => {
    const [call] = toolUnit("x".repeat(8_000), "r".repeat(100));
    const judge = { ...ADMIT_ALL, judge: vi.fn(ADMIT_ALL.judge) };
    const admitted = await admitToWorkingSet(
      ANCHOR.goal, [call], { maxTokens: 3_000, maxChunks: 1 }, { relevanceJudge: judge }, 0
    );

    expect(judge.judge).toHaveBeenCalledTimes(1);
    expect(judge.judge).toHaveBeenCalledWith(ANCHOR.goal, {
      id: "msg-0", text: "", provenance: "assistant-turn"
    });
    expect(admitted.admittedVerbatim).toEqual([call]);
  });

  it("preserves text-only admission costs and the inclusive budget boundary", async () => {
    const text: Message = { role: "user", content: "t".repeat(20) };
    const ports = { relevanceJudge: ADMIT_ALL };
    const tooSmall = await admitToWorkingSet(
      ANCHOR.goal, [text], { maxTokens: 8, maxChunks: 1 }, ports, 0
    );
    const exact = await admitToWorkingSet(
      ANCHOR.goal, [text], { maxTokens: 9, maxChunks: 1 }, ports, 0
    );

    expect(tooSmall.admittedVerbatim).toEqual([]);
    expect(tooSmall.evicted).toEqual([text]);
    expect(exact.admittedVerbatim).toEqual([text]);
    expect(exact.evicted).toEqual([]);
  });
});
