// The harness default roster, run through core's REAL runSociety (no mock of it): the default bidder must staff the
// Implementer and the Critic seats with different members, each running in its own session.
import { describe, expect, it } from "vitest";
import { functionModel } from "@omega/core/testing";
import type { AgentTaskInput, AgentTaskResult } from "./contract.js";
import { runSocietyTask } from "./society.js";

// The society planner's system prompt (core's society-goal-planner.ts), which runSociety plans with.
const SOCIETY_PLANNER = "You are the planner for a society of agents";

const PLAN = JSON.stringify({
  mode: "society",
  rationale: "split build and review",
  subtasks: [
    { id: "build", objective: "Implement the parser", role: "implement", dependsOn: [], successCriterion: "parser written" },
    { id: "check", objective: "Review the parser for flaws", role: "review", dependsOn: ["build"], successCriterion: "review done" }
  ]
});

describe("runSocietyTask default staffing", () => {
  it("staffs Implementer and Critic as different members in distinct sessions", async () => {
    const bidPrompts: string[] = [];
    const agents: string[] = [];
    const model = functionModel({
      id: "staffing-model",
      respond: (request) => {
        agents.push(request.agent.id);
        const text = request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
        if (text.includes(SOCIETY_PLANNER)) return PLAN;
        if (text.includes("Score every candidate")) {
          bidPrompts.push(text);
          // a model that rates every candidate the same for every role: staffing must still not pile the roles onto one member
          const ids = [...text.matchAll(/id=(\S+)/g)].map((m) => m[1]);
          return JSON.stringify({ scores: ids.map((id) => ({ id, fitScore: 50, rationale: "flat" })) });
        }
        return "ok";
      }
    });
    const memberTasks: AgentTaskInput[] = [];
    const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> => {
      memberTasks.push(task);
      return { taskId: task.taskId, status: "completed", output: `done:${task.taskId}`, turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 1 };
    };
    const result = await runSocietyTask({ taskId: "staff-1", goal: "Build a parser and review it" }, { runner, provider: model, config: {} });
    expect(result.status).toBe("completed");
    expect(bidPrompts).toHaveLength(0); // the roster is named for its roles: the local scorer decides, no model call is spent
    // The default roster IS the fixed researcher / implementer / critic set: it keeps those roles, no proposal call.
    expect(agents).not.toContain("society-role-proposer");
    expect(agents).toContain("society-goal-planner");
    const build = memberTasks.find((t) => t.taskId.endsWith("/build"));
    const check = memberTasks.find((t) => t.taskId.endsWith("/check"));
    expect(build).toBeDefined();
    expect(check).toBeDefined();
    expect(build!.sessionId).not.toBe(check!.sessionId);
    expect(build!.metadata?.societyMember).toBe("harness:implementer");
    expect(check!.metadata?.societyMember).toBe("harness:critic");
  });

  it("a roster the local scorer cannot tell apart is bid by the model, one call per role", async () => {
    const bidPrompts: string[] = [];
    const agents: string[] = [];
    const model = functionModel({
      id: "vague-model",
      respond: (request) => {
        agents.push(request.agent.id);
        const text = request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
        if (text.includes(SOCIETY_PLANNER)) return PLAN;
        if (text.includes("Score every candidate")) {
          bidPrompts.push(text);
          const role = /^ROLE: (.*)$/m.exec(text)![1];
          const pick = role === "implementer" ? "unit:b" : role === "critic" ? "unit:c" : "unit:a";
          return JSON.stringify({ scores: ["unit:a", "unit:b", "unit:c"].map((id) => ({ id, fitScore: id === pick ? 95 : 5, rationale: "m" })) });
        }
        return "ok";
      }
    });
    const seen: string[] = [];
    const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> => {
      seen.push(String(task.metadata?.societyMember));
      return { taskId: task.taskId, status: "completed", output: "x", turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 1 };
    };
    await runSocietyTask({ taskId: "staff-3", goal: "Build a parser and review it" }, {
      runner, provider: model, config: {},
      candidates: [
        { id: "unit:a", name: "Unit A", capabilities: "handles things" },
        { id: "unit:b", name: "Unit B", capabilities: "handles other things" },
        { id: "unit:c", name: "Unit C", capabilities: "handles stuff" }
      ]
    });
    expect(bidPrompts).toHaveLength(3);
    expect(seen).toContain("unit:b"); // implement work went to the member the model picked for implementer
    // A host roster gets roles from the goal: one proposal call (this model's "ok" holds none, so the fixed set is used).
    expect(agents.filter((agent) => agent === "society-role-proposer")).toHaveLength(1);
  });

  it("without a usable model reply every seat still gets its own member (capability scorer fallback)", async () => {
    const model = functionModel({ id: "mute-model", respond: (request) => {
      const text = request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
      return text.includes(SOCIETY_PLANNER) ? PLAN : "not json";
    } });
    const seen: string[] = [];
    const runner = async (task: AgentTaskInput): Promise<AgentTaskResult> => {
      seen.push(String(task.metadata?.societyMember));
      return { taskId: task.taskId, status: "completed", output: "x", turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 1 };
    };
    await runSocietyTask({ taskId: "staff-2", goal: "Build a parser and review it" }, { runner, provider: model, config: {} });
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toContain("harness:implementer");
    expect(seen).toContain("harness:critic");
  });
});
