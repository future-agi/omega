import { describe, expect, it, vi } from "vitest";
import { GoalStack } from "./goal-stack.js";
import { RuntimeContextManager } from "./runtime-context-manager.js";
import type { Message, ModelProvider } from "./types.js";

const thresholds = {
  compactAtTokenFraction: 0.7, consolidateAtEpisodicPressure: 10,
  stuckRepeatCount: 3, stallTurns: 5, maxFreshStarts: 3
};
const anchor = {
  systemPrompt: "You are a careful terminal agent.",
  goal: "extract the ELF symbol table",
  constraints: ["never rm -rf", "verify before reporting"]
};

function fixture() {
  let modelId = "fixture-route-one";
  let tokens = 8_000;
  const generate = vi.fn(async () => { throw new Error("No model calls in window reads"); });
  const model: ModelProvider = {
    id: "live-window-fixture", supports: ["text"], generate,
    get route() { return { providerId: "fixture", endpointId: "offline", modelId }; },
    get limits() { return { inputTokens: { value: tokens, source: "catalog" as const } }; }
  };
  const goalStack = new GoalStack();
  goalStack.push({ goal: "inspect .symtab", turn: 0 });
  const manager = new RuntimeContextManager({ thresholds, model, goalStack });
  const messages: readonly Message[] = Object.freeze([
    Object.freeze({ role: "system" as const, content: anchor.systemPrompt }),
    ...Array.from({ length: 20 }, (_, i): Message => Object.freeze({
      role: i % 2 === 0 ? "user" : "assistant", content: `turn ${i}: ${"x".repeat(1200)}`
    }))
  ]);
  return {
    manager, model, goalStack, messages, generate,
    changeRoute(id: string) { modelId = id; },
    changeLimit(value: number) { tokens = value; }
  };
}

async function establishCut(f: ReturnType<typeof fixture>) {
  // Exercise a real nonzero counter, not just its initial value. This review leaves
  // the caller-owned transcript intact; the caller chooses whether to use a reseed.
  const review = await f.manager.reviewTurn({
    turn: 1, anchor, messages: f.messages, estTokens: 100, recallCoverage: 0,
    rotSignals: [], repeatCount: 4, repeatedToolKey: "readelf", turnsSinceCoreProgress: 0,
    sandboxId: "window-fixture"
  });
  expect(review.decision.action).toBe("freshStart");
  expect(f.manager.freshStartsUsed).toBe(1);
  const cut = await f.manager.assemble({
    turn: 2, anchor, messages: f.messages, promptOverheadTokens: 6_000
  });
  expect(cut.droppedFromView?.messages).toBeGreaterThan(0);
  return cut;
}

const body = (messages: readonly Message[]) => messages.filter((m) =>
  typeof m.content === "string" && m.content.startsWith("turn ")
);

describe("RuntimeContextManager.window read lifecycle", () => {
  it("control: two unchanged reads retain the view cuts and digest", async () => {
    const f = fixture();
    const original = JSON.stringify(f.messages);
    const first = await establishCut(f);
    expect(f.manager.window).toEqual({ tokens: 8_000, source: "route", model: "fixture-route-one" });
    expect(f.manager.window).toEqual({ tokens: 8_000, source: "route", model: "fixture-route-one" });
    // Lower overhead would let a new window retain more history. An unchanged
    // window must instead retain the old cut/digest (the stable-prefix contract).
    const second = await f.manager.assemble({ turn: 2, anchor, messages: f.messages });
    expect(second.turnMessages).toEqual(first.turnMessages);
    expect(second.droppedFromView).toEqual(first.droppedFromView);
    expect(JSON.stringify(f.messages)).toBe(original);
    expect(f.manager.freshStartsUsed).toBe(1);
    expect(f.generate).not.toHaveBeenCalled();
  });

  for (const change of ["limit", "route"] as const) {
    it(`control: a ${change} change with a larger window resets only derived cuts`, async () => {
      const f = fixture();
      const original = JSON.stringify(f.messages);
      await establishCut(f);
      const goals = f.goalStack.render({ turn: 2 });
      if (change === "route") f.changeRoute("fixture-route-two");
      f.changeLimit(32_000);
      expect(f.manager.window.tokens).toBe(32_000);
      expect(f.manager.freshStartsUsed).toBe(1);
      expect(f.manager.goalStack).toBe(f.goalStack);
      expect(f.goalStack.render({ turn: 2 })).toBe(goals);
      expect(JSON.stringify(f.messages)).toBe(original);
      const restored = await f.manager.assemble({ turn: 2, anchor, messages: f.messages });
      expect(body(restored.turnMessages)).toEqual(f.messages.slice(1));
      expect(restored.droppedFromView).toEqual({ messages: 0, userMessages: 0 });
      expect(JSON.stringify(f.messages)).toBe(original);
      expect(f.generate).not.toHaveBeenCalled();
    });
  }

  it("resets the previous model's derived cuts on an equal-budget route change", async () => {
    const f = fixture();
    const original = JSON.stringify(f.messages);
    const first = await establishCut(f);
    const goals = f.goalStack.render({ turn: 2 });
    f.changeRoute("fixture-route-two");
    expect(f.manager.window).toEqual({ tokens: 8_000, source: "route", model: "fixture-route-two" });
    expect(f.manager.window.model).toBe("fixture-route-two");
    expect(f.manager.freshStartsUsed).toBe(1);
    expect(f.manager.goalStack).toBe(f.goalStack);
    expect(f.goalStack.render({ turn: 2 })).toBe(goals);
    expect(JSON.stringify(f.messages)).toBe(original);
    const afterSwitch = await f.manager.assemble({ turn: 2, anchor, messages: f.messages });
    const fresh = await new RuntimeContextManager({ thresholds, model: f.model, goalStack: f.goalStack })
      .assemble({ turn: 2, anchor, messages: f.messages });
    expect(body(fresh.turnMessages).length).toBeGreaterThan(body(first.turnMessages).length);
    // Red on 1617cb5517: token-only invalidation carries the old model's smaller
    // sticky view into the new route, although its own fresh view includes more.
    expect(afterSwitch.turnMessages).toEqual(fresh.turnMessages);
    expect(afterSwitch.droppedFromView).toEqual(fresh.droppedFromView);
    expect(JSON.stringify(f.messages)).toBe(original);
    expect(f.generate).not.toHaveBeenCalled();
  });

  it("control: absent engageMinTokens preserves the exact RC1 default request", async () => {
    // Same canonical-anchor/opaque-control case as runtime-context-manager.test.ts.
    // Expected bytes follow RC1 f0360964 working-memory.ts anchorMessages and the
    // RC1 manager's insertAfterLeadingAnchor, not a second implementation.
    const routeControl = 'OMEGA_WORKFLOW_ROUTE_CONTROL {"protocol":"omega-chat-workflow-turn-route/v0","route":"organism"}';
    const messages: Message[] = [
      { role: "system", content: `${anchor.systemPrompt}\n\n[SKILLS]\nUse the repository tools.` },
      { role: "developer", content: routeControl },
      { role: "user", content: "report current task progress" }
    ];
    const manager = new RuntimeContextManager({ thresholds, windowMax: 200_000 });
    expect(manager.window).toEqual({ tokens: 200_000, source: "option" });
    expect(manager.window).toEqual({ tokens: 200_000, source: "option" });
    const result = await manager.assemble({ turn: 1, anchor, messages });
    expect(result.engaged).toBe(true);
    expect(JSON.stringify(result.turnMessages)).toBe(JSON.stringify([
      { role: "system", content: anchor.systemPrompt },
      { role: "developer", content: "[ANCHOR:GOAL] extract the ELF symbol table\n\n[ANCHOR:CONSTRAINTS]\n1. never rm -rf\n2. verify before reporting" },
      { role: "developer", content: routeControl },
      { role: "user", content: "report current task progress" }
    ]));
    expect(result.evictedCount).toBe(0);
    expect(result.recalled).toEqual([]);
  });
});
