import { describe, expect, it, vi } from "vitest";
import { createRelevanceJudgeMock } from "./relevance-judge-port.js";
import { RuntimeContextManager, type RuntimeContextManagerOptions } from "./runtime-context-manager.js";
import type { Message } from "./types.js";
import { assembleTurnContextAsync } from "./working-memory.js";

const OPTIONS: RuntimeContextManagerOptions = {
  windowMax: 10_000,
  thresholds: {
    compactAtTokenFraction: 0.7,
    consolidateAtEpisodicPressure: 10,
    stuckRepeatCount: 3,
    stallTurns: 5,
    maxFreshStarts: 3
  }
};

const ANCHOR = {
  systemPrompt: "You are a careful agent.",
  goal: "Report whether the current checks passed.",
  constraints: []
};

const TASK: Message = { role: "user", content: "Inspect all four checks before reporting success." };
const TOOL_UNIT: readonly Message[] = [
  {
    role: "assistant",
    content: "Inspecting the latest check outputs.",
    toolCalls: [
      { id: "c1", name: "check", arguments: { check: "first" } },
      { id: "c2", name: "check", arguments: { check: "second" } },
      { id: "c3", name: "check", arguments: { check: "third" } },
      { id: "c4", name: "check", arguments: { check: "fourth" } }
    ]
  },
  { role: "tool", toolCallId: "c1", content: "RECENT_CHECK_ONE passed" },
  { role: "tool", toolCallId: "c2", content: "RECENT_CHECK_TWO passed" },
  { role: "tool", toolCallId: "c3", content: "RECENT_CHECK_FAILED: expected ready, received blocked" },
  { role: "tool", toolCallId: "c4", content: "RECENT_CHECK_FOUR passed" }
];

function transcript(): Message[] {
  return [{ role: "system", content: ANCHOR.systemPrompt }, TASK, ...TOOL_UNIT];
}

function rejectingManager(options: Partial<RuntimeContextManagerOptions> = {}) {
  const relevanceJudge = createRelevanceJudgeMock({});
  const judge = vi.spyOn(relevanceJudge, "judge");
  const manager = new RuntimeContextManager({
    ...OPTIONS,
    ...options,
    ports: { relevanceJudge }
  });
  return { manager, judge };
}

describe("context engineering keeps recent tool units out of relevance selection", () => {
  it.each([
    { label: "default keepRecent", options: {} },
    { label: "keepRecent=4", options: { keepRecent: 4 } },
    { label: "keepRecent=2", options: { keepRecent: 2 } },
    { label: "keepRecent=1", options: { keepRecent: 1 } }
  ])("preserves all four results and their assistant with $label", async ({ options }) => {
    const { manager, judge } = rejectingManager(options);
    const messages = transcript();
    const original = structuredClone(messages);

    const result = await manager.assemble({ turn: 2, anchor: ANCHOR, messages });

    // Assert the final model request, after pairing repair, not only the raw working set.
    expect(result.turnMessages.filter((message) => message.role === "tool")).toEqual(TOOL_UNIT.slice(1));
    expect(result.turnMessages.slice(-5)).toEqual(TOOL_UNIT);
    expect(result.turnMessages).toContainEqual({
      role: "tool",
      toolCallId: "c3",
      content: "RECENT_CHECK_FAILED: expected ready, received blocked"
    });
    expect(judge.mock.calls.map(([, item]) => item.text)).toEqual([TASK.content]);
    expect(result.evictedCount).toBe(1);
    expect(result.engaged).toBe(true);
    expect(result.budgetTokens).toBe(6_000);
    expect(result.estTokens).toBeLessThan(6_000);
    expect(messages).toEqual(original);
  });

  it("keeps the complete unit when a pinned result is followed by assistant prose", async () => {
    const { manager, judge } = rejectingManager({ keepRecent: 2 });
    const tail: Message = { role: "assistant", content: "The failed check still needs attention." };

    const result = await manager.assemble({
      turn: 3,
      anchor: ANCHOR,
      messages: [...transcript(), tail]
    });

    expect(result.turnMessages.slice(-6)).toEqual([...TOOL_UNIT, tail]);
    expect(judge.mock.calls.map(([, item]) => item.text)).toEqual([TASK.content]);
    expect(result.evictedCount).toBe(1);
    expect(result.engaged).toBe(true);
  });

  it("pins the entire first tool unit even when it exceeds the working-set budget", async () => {
    const relevanceJudge = createRelevanceJudgeMock({});
    const judge = vi.spyOn(relevanceJudge, "judge");

    const result = await assembleTurnContextAsync(
      {
        anchor: ANCHOR,
        core: { decisions: [], openQuestions: [], projectFacts: [] },
        ws: { recent: TOOL_UNIT, maxTokens: 1, keepRecent: 2 }
      },
      undefined,
      undefined,
      { relevanceJudge },
      0
    );

    expect(result.messages.slice(-5)).toEqual(TOOL_UNIT);
    expect(result.evicted).toEqual([]);
    expect(judge).not.toHaveBeenCalled();
    expect(result.estTokens).toBeGreaterThan(1);
  });

  it("control: preserves a tool unit already fully inside keepRecent", async () => {
    const { manager, judge } = rejectingManager({ keepRecent: 5 });

    const result = await manager.assemble({ turn: 2, anchor: ANCHOR, messages: transcript() });

    expect(result.turnMessages.slice(-5)).toEqual(TOOL_UNIT);
    expect(judge.mock.calls.map(([, item]) => item.text)).toEqual([TASK.content]);
    expect(result.evictedCount).toBe(1);
    expect(result.engaged).toBe(true);
  });

  it("control: keeps the under-budget transcript without a relevance judge", async () => {
    const manager = new RuntimeContextManager({ ...OPTIONS, keepRecent: 4 });
    const messages = transcript();

    const result = await manager.assemble({ turn: 2, anchor: ANCHOR, messages });

    expect(result.turnMessages.slice(-6)).toEqual(messages.slice(1));
    expect(result.evictedCount).toBe(0);
    expect(result.engaged).toBe(true);
  });

  it("control: keepRecent=0 still allows the judge to reject the entire tool unit", async () => {
    const { manager, judge } = rejectingManager({ keepRecent: 0 });

    const result = await manager.assemble({ turn: 2, anchor: ANCHOR, messages: transcript() });

    expect(judge.mock.calls.map(([, item]) => item.text)).toEqual([TASK, ...TOOL_UNIT].map((message) => message.content));
    expect(result.turnMessages.filter((message) => message.role === "tool")).toEqual([]);
    expect(result.turnMessages.some((message) => (message.toolCalls?.length ?? 0) > 0)).toBe(false);
    expect(result.evictedCount).toBe(6);
    expect(result.engaged).toBe(true);
  });

  it("control: a non-tool pin boundary leaves older tool units subject to rejection", async () => {
    const { manager, judge } = rejectingManager({ keepRecent: 2 });
    const tail: Message[] = [
      { role: "user", content: "Now explain the remaining work." },
      { role: "assistant", content: "I will describe the next steps." }
    ];

    const result = await manager.assemble({
      turn: 3,
      anchor: ANCHOR,
      messages: [...transcript(), ...tail]
    });

    expect(result.turnMessages.slice(-2)).toEqual(tail);
    expect(result.turnMessages.filter((message) => message.role === "tool")).toEqual([]);
    expect(judge.mock.calls.map(([, item]) => item.text)).toEqual([TASK, ...TOOL_UNIT].map((message) => message.content));
    expect(result.evictedCount).toBe(6);
    expect(result.engaged).toBe(true);
  });
});
