/**
 * A `delegate_to_society` call in chat and the session's budgets (`--token-budget`, `--cost-budget-usd`): past one it
 * starts no further member, at any depth; what its members finished stays in its answer, which names the budget and the
 * parts that are not done. Without a budget nothing is asked.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  createRecordedWorkerProvider,
  DELEGATE_SOCIETY_TOOL_NAME,
  type AgentSpec,
  type RunOutput,
  type ToolDefinition,
  type ToolExecutionContext,
} from "@omega/core";
import { createMockEmergenceProvider } from "@omega/core/testing";
import { stoppedBySessionBudget } from "../society/society-model-retry.js";
import type { ToolCapableMemberRuntime } from "../society/tool-member-runner.js";
import {
  createCooperativeDelegateSocietyTool,
  createDelegateSocietyWiring,
} from "./delegate-society-wiring.js";
import { renderToolResultCard, toToolResultRecord } from "./stream-records.js";
import { createChatSessionSpend } from "./turn-cost.js";

const CTX = {} as unknown as ToolExecutionContext;
const TASK = "build auth module";
const MEMBER_TOKENS = 1_000;
const BASE_AGENT: AgentSpec = {
  id: "omega-chat",
  name: "Omega Chat",
  instructions: "base",
  model: "gpt-4o",
  tools: [],
};

let savedWidth: string | undefined;
beforeEach(() => {
  savedWidth = process.env["OMEGA_SOCIETY_FAN_OUT_CONCURRENCY"];
  process.env["OMEGA_SOCIETY_FAN_OUT_CONCURRENCY"] = "2";
});
afterEach(() => {
  if (savedWidth === undefined) delete process.env["OMEGA_SOCIETY_FAN_OUT_CONCURRENCY"];
  else process.env["OMEGA_SOCIETY_FAN_OUT_CONCURRENCY"] = savedWidth;
});

/** One delegation of `parts` parts in a session with the given budgets, whose members spend 1,000 tokens each. */
async function delegate(input: {
  readonly parts: number;
  readonly tokenBudget?: number;
  readonly costBudgetUsd?: number;
  readonly spentBefore?: number;
  readonly nestingDepth?: number;
  readonly unusablePlan?: boolean;
}) {
  const spend = createChatSessionSpend({
    cost: { inputTokens: 0, outputTokens: 0, usd: 0, priced: false },
    getModel: () => "gpt-4o",
    priceUsage: (usage) => ({ usd: (usage.inputTokens ?? 0) / 1e5 }),
    // A chat with a budget meters its calls where they are sent.
    metered: () =>
      input.tokenBudget === undefined && input.costBudgetUsd === undefined
        ? undefined
        : { totalTokens: 0, totalCostUsd: 0 },
    ...(input.tokenBudget !== undefined ? { tokenBudget: input.tokenBudget } : {}),
    ...(input.costBudgetUsd !== undefined ? { costBudgetUsd: input.costBudgetUsd } : {}),
  });
  if (input.spentBefore !== undefined)
    spend.add({ inputTokens: input.spentBefore, outputTokens: 0 }, "lead");
  let started = 0;
  const held: boolean[] = [];
  const nested: unknown[] = [];
  let tool!: ToolDefinition;
  const runtime: ToolCapableMemberRuntime = {
    async run(agent, run): Promise<RunOutput> {
      started += 1;
      const id = started;
      held.push(stoppedBySessionBudget());
      await new Promise((resolve) => setTimeout(resolve, 2));
      spend.add({ inputTokens: MEMBER_TOKENS, outputTokens: 0 }, "side");
      if (agent.tools?.includes(DELEGATE_SOCIETY_TOOL_NAME))
        nested.push(await tool.execute({ task: TASK }, CTX));
      return {
        id: `run-${id}`,
        agentId: agent.id,
        sessionId: run.sessionId ?? "s",
        content: `finished ${id}`,
        messages: [],
        toolResults: [],
        learningItems: [],
        memoriesWritten: [],
        traceId: `trace-${id}`,
      };
    },
  };
  const wiring = createDelegateSocietyWiring();
  wiring.attachMemberBinding({
    runtime,
    baseAgent: BASE_AGENT,
    tools: [],
    sessionId: "budget",
    workspaceId: "workspace",
    ...(input.nestingDepth !== undefined ? { nestingDepth: input.nestingDepth } : {}),
  });
  wiring.attachSessionBudget(() => spend.society({ live: true }));
  tool = createCooperativeDelegateSocietyTool({
    provider: createRecordedWorkerProvider([]),
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(
      Array.from({ length: input.unusablePlan === true ? 0 : input.parts }, (_, i) => ({
        id: `part-${i + 1}`,
        objective: `build auth module part ${i + 1}`,
        role: "implement",
        dependsOn: [],
        successCriterion: "done",
      })),
    ),
    wiring,
  });
  const answer = (await tool.execute({ task: TASK }, CTX)) as Record<string, unknown>;
  return { answer, started, held, nested, stops: spend.takeSocietyStops() };
}

describe("a delegation in chat and the session's budgets", () => {
  it.each([
    ["session token budget", { tokenBudget: 3_500 }],
    ["session cost budget", { costBudgetUsd: 0.035 }],
  ])(
    "past the %s no further member starts, and the finished parts are kept",
    async (name, budget) => {
      const run = await delegate({ parts: 8, ...budget });
      // The fourth passes the budget; a fifth may have started beside it, and it finishes.
      expect(run.started).toBeGreaterThanOrEqual(4);
      expect(run.started).toBeLessThanOrEqual(5);
      for (let id = 1; id <= run.started; id += 1)
        expect(run.answer["mergedArtifact"]).toContain(`finished ${id}`);
      const parts = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `build auth module part ${n}`);
      expect(run.answer["notDone"]).toEqual(parts.slice(run.started));
      expect(run.answer["ok"]).toBe(false);
      expect(run.answer["stoppedBy"]).toBe(name);
      expect(run.answer["budgetNote"]).toContain(`stopped at the ${name}`);
      expect(run.stops).toEqual([name]);
      expect(run.held).not.toContain(false);
    },
  );

  it("with the budget spent already, no member starts and no plan is made", async () => {
    const run = await delegate({ parts: 3, tokenBudget: 1_000, spentBefore: 1_500 });
    expect(run.started).toBe(0);
    expect(run.answer).toMatchObject({ ok: false, stoppedBy: "session token budget" });
    expect(run.answer["error"]).toContain("No member was started");
    const result = {
      id: "c1",
      ok: true,
      name: DELEGATE_SOCIETY_TOOL_NAME,
      content: run.answer,
    } as never;
    for (const shown of [
      renderToolResultCard(result),
      JSON.stringify(toToolResultRecord(result)),
    ]) {
      expect(shown).toMatch(/not done · No member was started|failed: No member was started/);
      expect(shown).not.toContain("society completed");
    }
  });

  it("a budget that the last part itself passes stopped nothing", async () => {
    const run = await delegate({ parts: 4, tokenBudget: 3_500 });
    expect(run.started).toBe(4);
    expect(run.answer["ok"]).toBe(true);
    expect(run.answer).not.toHaveProperty("stoppedBy");
    expect(run.stops).toEqual([]);
  });

  it("past a budget, a plan that could not be used is not told as parts never started", async () => {
    const run = await delegate({ parts: 4, tokenBudget: 1_500, unusablePlan: true });
    expect(run.answer).toMatchObject({ ok: false, stoppedBy: "session token budget" });
    expect(run.answer).not.toHaveProperty("notDone");
    expect(run.answer["budgetNote"]).toMatch(
      /^The session token budget is used up, and no further member starts\./,
    );
    expect(run.answer["budgetNote"]).not.toContain("not started");
  });

  it("a delegation that a member starts asks too", async () => {
    const run = await delegate({ parts: 2, tokenBudget: 900, nestingDepth: 3 });
    expect(run.started).toBe(2);
    expect(run.nested).toHaveLength(2);
    for (const answer of run.nested)
      expect(answer).toMatchObject({ ok: false, stoppedBy: "session token budget" });
  });

  it("without a budget every part runs, and its calls are not held", async () => {
    const run = await delegate({ parts: 8 });
    expect(run.started).toBe(8);
    expect(run.answer["ok"]).toBe(true);
    expect(run.held).toEqual(Array.from({ length: 8 }, () => false));
  });
});
