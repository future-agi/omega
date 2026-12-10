// A flat society task's spend telemetry (`AgentTaskResult.societyTelemetry`): each member run's tokens and dollars from
// its own result, the integrating run's, the society's own coordination calls from core, and their total. Core's real
// runSociety; only the model and the member runners are scripted.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { OMEGA_KNOWN_MODEL_PRICES, priceTokensUsd, type ModelRequest, type TraceEvent } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import type { AgentTaskInput, AgentTaskResult, AgentUsage } from "./contract.js";
import { runSocietyTask } from "./society.js";

// The society planner's system prompt (core's society-goal-planner.ts): two lanes that depend on nothing, one wave.
const SOCIETY_PLANNER = "You are the planner for a society of agents";
const LANES = [
  { id: "parser", objective: "Write the parser", role: "implement", owner: "harness:researcher", dependsOn: [], successCriterion: "parser written" },
  { id: "formatter", objective: "Write the formatter", role: "implement", owner: "harness:implementer", dependsOn: [], successCriterion: "formatter written" },
];
const MEMBER: AgentUsage = { inputTokens: 100, outputTokens: 20, totalTokens: 120, costUsd: 0.01 };
const INTEGRATING: AgentUsage = { inputTokens: 200, outputTokens: 40, totalTokens: 240, costUsd: 0.03 };

/** The society's own model: the plan on the planner's call, "done" on any other; every reply reports 50/5 tokens and $0.002. */
function teamModel(id = "telemetry-team") {
  const plan = JSON.stringify({ mode: "society", rationale: "two independent lanes", subtasks: LANES });
  return functionModel({ id, respond: (request: ModelRequest) => {
    const text = request.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    return { content: text.includes(SOCIETY_PLANNER) ? plan : "done", usage: { inputTokens: 50, outputTokens: 5, costUsd: 0.002 } };
  } });
}
function done(task: AgentTaskInput, usage: AgentUsage | undefined): AgentTaskResult {
  return {
    taskId: task.taskId, status: "completed", output: `part ${String(task.metadata?.["subtaskId"])} done`,
    turns: 1, toolCalls: 0, toolsUsed: [], toolFailures: 0, artifacts: [], startedAtMs: 0, endedAtMs: 1,
    ...(usage !== undefined ? { usage } : {}),
  };
}
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function scratch() {
  const root = mkdtempSync(join(tmpdir(), "harness-telemetry-")); roots.push(root);
  const workdir = join(root, "work"); mkdirSync(workdir);
  return { workdir, traceFile: join(root, "trace.jsonl") };
}
async function run(memberUsage: AgentUsage | undefined, options: { readonly modelId?: string; readonly traceFile?: string } = {}) {
  const { workdir } = scratch();
  return runSocietyTask({ taskId: "team", goal: "PRIVATE GOAL", workdir, ...(options.traceFile !== undefined ? { metadata: { traceFile: options.traceFile } } : {}) }, {
    provider: teamModel(options.modelId),
    // The rewriting integrator: its integrating run's usage is what the integrator's figures are checked against.
    config: { maxConcurrentSubtasks: 2, integratorMode: "rewrite" },
    memberRunner: async (task) => done(task, memberUsage),
    runner: async (task) => done(task, INTEGRATING),
  });
}

describe("flat society task telemetry", () => {
  it("records each member run, the integrating run, the society's coordination and the total in tokens and dollars", async () => {
    const result = await run(MEMBER);
    expect(result.status).toBe("completed");
    const telemetry = result.societyTelemetry!;
    expect(telemetry.members.map((member) => member.partId).sort()).toEqual(["formatter", "parser"]);
    for (const member of telemetry.members) {
      expect(member).toMatchObject({ attempt: 1, status: "completed", tokens: { input: 100, output: 20, total: 120 }, costUsd: 0.01, costSource: "reported" });
      expect(typeof member.memberId).toBe("string");
    }
    expect(telemetry.integrator).toMatchObject({ runs: 1, tokens: { input: 200, output: 40, total: 240 }, costUsd: 0.03, costSource: "reported" });
    const coordination = telemetry.coordination;
    expect(typeof coordination.tokens.input).toBe("number");
    expect(coordination.tokens.input as number).toBeGreaterThan(0);
    expect((coordination.tokens.input as number) % 50).toBe(0);
    const ownCalls = (coordination.tokens.input as number) / 50;
    expect(coordination.costUsd).toBeCloseTo(0.002 * ownCalls, 10);
    expect(telemetry.totals.tokens).toEqual({ input: 400 + 50 * ownCalls, output: 80 + 5 * ownCalls, total: 480 + 55 * ownCalls });
    expect(telemetry.totals.costUsd).toBeCloseTo(0.05 + 0.002 * ownCalls, 10);
    expect(JSON.stringify(telemetry)).not.toContain("PRIVATE GOAL");
  });

  it("records a member run that reports no usage as unknown, never 0, and the total as unknown", async () => {
    const telemetry = (await run(undefined)).societyTelemetry!;
    expect(telemetry.members).toHaveLength(2);
    for (const member of telemetry.members) {
      expect(member.tokens).toEqual({ input: "unknown", output: "unknown", total: "unknown" });
      expect(member.costUsd).toBe("unknown");
      expect(member.costUsd).not.toBe(0);
    }
    expect(telemetry.integrator?.costUsd).toBe(0.03);
    expect(telemetry.totals.tokens.input).toBe("unknown");
    expect(telemetry.totals.costUsd).toBe("unknown");
  });

  it("prices a member run that reports tokens and no cost at the model's built-in price, and marks it estimated", async () => {
    const pricedId = Object.keys(OMEGA_KNOWN_MODEL_PRICES)[0]!;
    const telemetry = (await run({ inputTokens: 100, outputTokens: 20, totalTokens: 120 }, { modelId: pricedId })).societyTelemetry!;
    for (const member of telemetry.members) {
      expect(member.costUsd).toBeCloseTo(priceTokensUsd(100, 20, pricedId)!, 12);
      expect(member.costSource).toBe("estimated");
    }
    expect(telemetry.totals.costSource).toBe("estimated");
    const unpriced = (await run({ inputTokens: 100, outputTokens: 20, totalTokens: 120 }, { modelId: "telemetry-unpriced" })).societyTelemetry!;
    expect(unpriced.members[0]!.tokens.input).toBe(100);
    expect(unpriced.members[0]!.costUsd).toBe("unknown");
  });

  it("writes the same telemetry to the task's trace file as one society.task-spend event", async () => {
    const { traceFile } = scratch();
    const result = await run(MEMBER, { traceFile });
    const events = readFileSync(traceFile, "utf8").trim().split("\n").map((line) => JSON.parse(line) as TraceEvent);
    const spend = events.filter((event) => event.data.type === "society.task-spend");
    expect(spend).toHaveLength(1);
    expect(spend[0]!.data.totals).toEqual(result.societyTelemetry!.totals);
    expect(spend[0]!.data.members).toEqual(result.societyTelemetry!.members);
    expect(JSON.stringify(spend)).not.toContain("PRIVATE GOAL");
  });
});
