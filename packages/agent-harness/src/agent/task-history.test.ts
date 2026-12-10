// The task-history helpers a team's planner path uses: which turns a planner's call carries, and where its requests put them.
import { describe, expect, it } from "vitest";
import type { Message, ModelProvider, ModelRequest } from "@omega/core";
import { plannerTurns, taskHistory, withEarlierTurns } from "./task-history.js";

const AGENT = { id: "planner", name: "Planner", instructions: "Plan.", model: "scripted" };

describe("plannerTurns", () => {
  it("keeps user and assistant text and leaves out tool calls, tool results and system messages", () => {
    const history: Message[] = [
      { role: "system", content: "Earlier system prompt." },
      { role: "user", content: "My order number is ORDER-4471." },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "lookup", arguments: { order: "ORDER-4471" } }] },
      { role: "tool", content: "{\"status\":\"shipped\"}", toolCallId: "c1" },
      { role: "assistant", content: "ORDER-4471 has shipped.", toolCalls: [{ id: "c2", name: "noop", arguments: {} }], metadata: { kept: false } }
    ];
    expect(plannerTurns(history)).toEqual([
      { role: "user", content: "My order number is ORDER-4471." },
      { role: "assistant", content: "ORDER-4471 has shipped." }
    ]);
  });

  it("is empty with no history", () => {
    expect(plannerTurns(undefined)).toEqual([]);
  });
});

describe("taskHistory", () => {
  it("reads an own field only", () => {
    const inherited = Object.create({ history: [{ role: "user", content: "inherited" }] }) as { taskId: string; goal: string };
    inherited.taskId = "t";
    inherited.goal = "g";
    expect(taskHistory(inherited)).toBeUndefined();
    expect(taskHistory({ taskId: "t", goal: "g", history: [{ role: "user", content: "own" }] })).toEqual([{ role: "user", content: "own" }]);
  });
});

describe("withEarlierTurns", () => {
  const turns: Message[] = [{ role: "user", content: "turn 1" }, { role: "assistant", content: "reply 1" }];

  it("puts the turns after the leading system message and before the request's own goal", async () => {
    const seen: ModelRequest[] = [];
    const inner: ModelProvider = { id: "scripted", supports: ["text"], async generate(request) { seen.push(request); return { content: "ok" }; } };
    const layered = withEarlierTurns(inner, turns);
    expect(layered.id).toBe("scripted");
    await layered.generate({ agent: AGENT, messages: [{ role: "system", content: "Plan." }, { role: "user", content: "Goal: g" }], tools: [] });
    await layered.generate({ agent: AGENT, messages: [{ role: "user", content: "Goal: g" }], tools: [] });
    expect(seen.map((request) => request.messages.map((message) => message.content))).toEqual([
      ["Plan.", "turn 1", "reply 1", "Goal: g"],
      ["turn 1", "reply 1", "Goal: g"]
    ]);
  });

  it("returns the provider itself when there are no turns", () => {
    const inner: ModelProvider = { id: "scripted", supports: ["text"], async generate() { return { content: "ok" }; } };
    expect(withEarlierTurns(inner, [])).toBe(inner);
  });
});
