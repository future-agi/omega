/**
 * Chat and `omega society run` set no limit on roles, members, lanes or depth: how many work at once, the time limit
 * and the budgets bound a run. No tool or prompt tells a model a maximum, and nothing past an old limit is refused,
 * cut or left out.
 */
import {
  DELEGATE_SOCIETY_TOOL_NAME,
  SOCIETY_GOAL_PLANNER_AGENT_ID,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ToolDefinition,
  type ToolExecutionContext,
} from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createCooperativeDelegateSocietyTool } from "../chat/delegate-society-wiring.js";
import { parseTaskTreeRunInput } from "../chat/task-tree-run/input.js";
import { planChatTaskTree } from "../chat/task-tree-tool.js";
import { buildCrewStrip } from "../chat/tui/crew-strip.js";
import { resolveTuiSlash } from "../chat/tui/slash.js";
import { createSocietyNarrator } from "../chat/tui/society-narration.js";
import type { SocietyEvent } from "./contract.js";
import { runElasticSocietyChatTurn } from "./elastic-turn.js";
import { societyFanOutPlan } from "./engagement-gate.js";
import { foldSocietyTree } from "./fold-tree.js";
import { deriveTaskRoster, parseRoster } from "./roster.js";
import { resolveSocietyBudget, resolveSocietyBudgetFromArgs } from "./run-society.js";
import { runSocietyChatTurn } from "./society-turn.js";

const COUNT = 40;
const names = Array.from({ length: COUNT }, (_, i) => `area-${String(i + 1).padStart(2, "0")}`);
const promptOf = (request: ModelRequest): string =>
  [
    request.agent.instructions,
    ...request.messages.map((m) =>
      typeof m.content === "string" ? m.content : JSON.stringify(m.content),
    ),
  ].join("\n");

/** Answers each part with its own name; `plan` is the reply of whoever splits the work. */
function partsModel(plan: string) {
  const stats = { inFlight: 0, peak: 0, done: new Set<string>(), prompts: [] as string[] };
  const provider: ModelProvider = {
    id: "scripted-parts",
    supports: ["text"],
    async generate(request) {
      stats.inFlight += 1;
      stats.peak = Math.max(stats.peak, stats.inFlight);
      try {
        await new Promise((resolve) => setTimeout(resolve, 2));
        const prompt = promptOf(request);
        stats.prompts.push(prompt);
        const usage = { inputTokens: 100, outputTokens: 10, totalTokens: 110 };
        if (
          request.agent.id === SOCIETY_GOAL_PLANNER_AGENT_ID ||
          request.agent.id === "elastic-decomposer"
        )
          return { content: plan, usage };
        const own = /read the (area-\d+) notes/u.exec(prompt)?.[1];
        const several = new Set(prompt.match(/read the area-\d+ notes/gu) ?? []).size > 1;
        if (own !== undefined && !several) stats.done.add(own);
        return {
          content:
            own === undefined || several ? "All notes are read." : `The ${own} notes are in order.`,
          usage,
        };
      } finally {
        stats.inFlight -= 1;
      }
    },
  };
  return { provider, stats };
}

const societyPlan = JSON.stringify({
  mode: "society",
  rationale: "one part per area",
  subtasks: names.map((name, i) => ({
    id: `s${i + 1}`,
    objective: `read the ${name} notes`,
    role: "research",
    dependsOn: [],
    successCriterion: `${name} notes are read`,
  })),
});

const delegateTool = (provider: ModelProvider): ToolDefinition =>
  createCooperativeDelegateSocietyTool({
    provider,
    termination: { maxWallClockMs: 60_000, perSubtaskMs: 30_000 },
  });

afterEach(() => vi.unstubAllEnvs());

describe("delegate_to_society in chat", () => {
  it("tells the model no maximum of roles, members, lanes or depth", () => {
    const tool = delegateTool(partsModel("").provider);
    expect(tool.name).toBe(DELEGATE_SOCIETY_TOOL_NAME);
    const properties = (tool.inputSchema as { properties: Record<string, JsonObject> }).properties;
    for (const key of ["roles", "maxAgents", "depth", "children"]) {
      expect(properties[key], key).toBeDefined();
      expect(properties[key], key).not.toHaveProperty("maxItems");
      expect(properties[key], key).not.toHaveProperty("maximum");
    }
    expect(JSON.stringify([tool.description, tool.inputSchema])).not.toMatch(
      /2-8|2 to 5|Infinity/u,
    );
    expect(tool.description).toContain("2 or more `children`");
    expect(tool.annotations?.metadata).toMatchObject({
      maxDepth: "unlimited",
      maxRoles: "unlimited",
      maxChildren: "unlimited",
    });
  });

  it(`runs ${COUNT} roles, one part each, with the teams' shared width`, async () => {
    const { provider, stats } = partsModel(societyPlan);
    const result = (await delegateTool(provider).execute(
      {
        task: "Analyze every area's notes, compare them and write a report that covers each of them",
        roles: names,
        depth: 9,
      },
      {} as ToolExecutionContext,
    )) as JsonObject;
    expect(result["ok"], JSON.stringify(result).slice(0, 600)).toBe(true);
    expect([...stats.done].sort()).toEqual(names);
    expect(stats.peak).toBeLessThanOrEqual(16);
    // Each member was made for one role: no model is asked who fits which (it was one call per role and member).
    expect(stats.prompts.join("\n")).not.toMatch(/fit for (a|this) (given )?role/u);
  });

  it("takes its total time from OMEGA_SOCIETY_MAX_WALL_CLOCK_MS, and names it when the value is not valid", async () => {
    const run = async () =>
      (await createCooperativeDelegateSocietyTool({
        provider: partsModel(societyPlan).provider,
        termination: { perSubtaskMs: 30_000 },
      }).execute(
        { task: "Read every area's notes and compare them", roles: names.slice(0, 4) },
        {} as ToolExecutionContext,
      )) as JsonObject;
    vi.stubEnv("OMEGA_SOCIETY_MAX_WALL_CLOCK_MS", "1");
    expect(JSON.stringify(await run())).toContain("maxWallClockMs:1");
    vi.stubEnv("OMEGA_SOCIETY_MAX_WALL_CLOCK_MS", "soon");
    await expect(run()).rejects.toThrow("OMEGA_SOCIETY_MAX_WALL_CLOCK_MS must be a whole number");
  });

  it(`admits ${COUNT} lanes the model names itself`, async () => {
    const { provider, stats } = partsModel("");
    const result = (await delegateTool(provider).execute(
      {
        task: "Analyze every area's notes, compare them and write a report that covers each of them",
        children: names.map((name) => ({
          id: name,
          goal: `read the ${name} notes`,
          role: "explore",
          independent: true,
          scope: [name],
          successCriterion: `output contains exactly "${name}"`,
        })),
      },
      {} as ToolExecutionContext,
    )) as JsonObject;
    expect(JSON.stringify(result)).toContain(`"admittedChildCount":${COUNT}`);
    expect([...stats.done].sort()).toEqual(names);
  });
});

describe("a society turn with no member limit set", () => {
  it(`runs every part of a plan of ${COUNT}`, async () => {
    const { provider, stats } = partsModel(societyPlan);
    const result = await runSocietyChatTurn({
      text: "read every area's notes",
      provider,
      roles: ["reader", "critic"],
      depth: 0,
    });
    expect([...stats.done].sort()).toEqual(names);
    expect(result.unfinished ?? []).toEqual([]);
    expect(stats.peak).toBeLessThanOrEqual(4);
    expect(stats.prompts.join("\n")).not.toMatch(/at most 6 subtasks/u);
  });

  it("elastic gives each large part a member of its own, within the width, and tells the planner no maximum", async () => {
    vi.stubEnv("OMEGA_SOCIETY_FAN_OUT_CONCURRENCY", "3");
    const { provider, stats } = partsModel(
      JSON.stringify({ subtasks: names.map((name) => `read the ${name} notes`), large: "all" }),
    );
    const result = await runElasticSocietyChatTurn({
      text: "read every area's notes",
      provider,
      expectedMembers: 4,
    });
    expect(result.tree.totalAgents).toBe(COUNT);
    expect([...stats.done].sort()).toEqual(names);
    expect(stats.peak).toBeLessThanOrEqual(3);
    expect(stats.prompts[0]).toContain("About 4 elements fit a request like this one");
    expect(stats.prompts[0]).not.toMatch(/Never return more than|at most two/u);
  });

  it("has no member limit unless one is set, and takes unlimited in both flags", () => {
    expect(resolveSocietyBudget({}).maxAgents).toBe(Number.POSITIVE_INFINITY);
    expect(resolveSocietyBudget({ budget: { maxAgents: 7 } }).maxAgents).toBe(7);
    expect(
      resolveSocietyBudgetFromArgs([
        "--society-max-agents",
        "unlimited",
        "--society-max-depth",
        "unlimited",
      ]),
    ).toEqual({ maxAgents: Number.POSITIVE_INFINITY, maxDepth: Number.POSITIVE_INFINITY });
    expect(resolveTuiSlash("/society-config depth unlimited")).toEqual({
      kind: "societyConfig",
      verb: "depth",
      value: Number.POSITIVE_INFINITY,
    });
    expect(resolveTuiSlash("/society-config agents 500")).toEqual({
      kind: "societyConfig",
      verb: "agents",
      value: 500,
    });
  });

  it("the gate's estimate counts at most 12 list items, which may be a pasted log, and a number the request states in full", () => {
    const list = names.map((name, i) => `${i + 1}. src/${name}.ts`).join("\n");
    const members = (text: string) => societyFanOutPlan({ text, operatorRequested: true }).members;
    expect(members(`Review these files in depth and compare them:\n${list}`)).toBe(12);
    expect(members("Review 40 files in depth and compare them")).toBe(40);
  });

  it("the role proposal keeps every role it names", async () => {
    expect(parseRoster(names.join(", "))).toEqual(names);
    const { provider, stats } = partsModel("");
    await deriveTaskRoster(provider, "read every area's notes");
    expect(stats.prompts[0]).not.toMatch(/2 to 5/u);
  });
});

describe("the task tree", () => {
  it(`plans ${COUNT} nodes and one node that depends on all of them`, async () => {
    const node = (id: string, dependsOn: readonly string[]) => ({
      id,
      title: id,
      objective: `read the ${id} notes`,
      role: "researcher",
      lane: "researcher",
      dependsOn,
      successCriteria: ["read"],
      expectedEvidence: ["notes"],
    });
    const { provider } = partsModel("");
    const plan = await planChatTaskTree({
      task: "read every area's notes, then write one report",
      provider: {
        ...provider,
        generate: async () => ({
          content: JSON.stringify({
            mode: "tree",
            rationale: "separate areas",
            nodes: [...names.map((name) => node(name, [])), node("report", names)],
          }),
        }),
      },
    });
    expect(plan.mode).toBe("tree");
    if (plan.mode !== "tree") return;
    expect(plan.nodes.map((n) => n.id)).toEqual(expect.arrayContaining([...names, "report"]));
    expect(plan.nodes.find((n) => n.id === "report")?.dependsOn).toEqual(names);
  });

  it("sets no member count of its own on an elastic node", () => {
    const parsed = parseTaskTreeRunInput({ task: "read the notes" });
    expect(parsed.ok && parsed.request.maxMembers).toBe(undefined);
  });
});

describe("500 members on screen", () => {
  const events: SocietyEvent[] = [
    { kind: "plan", nodeId: "root", title: "read every area's notes" },
    ...Array.from(
      { length: 500 },
      (_, i): SocietyEvent => ({
        kind: "agent.start",
        nodeId: "root",
        agentId: `m${i}`,
        label: `member-${i}`,
      }),
    ),
    ...Array.from(
      { length: 100 },
      (_, i): SocietyEvent => ({ kind: "agent.end", nodeId: "root", agentId: `m${i}`, ok: true }),
    ),
  ];

  it("the transcript stops listing starts and finishes, and says where they all are", () => {
    const lines: string[] = [];
    const narrate = createSocietyNarrator((line) => lines.push(line.text));
    events.forEach(narrate);
    expect(lines).toHaveLength(201);
    expect(lines.at(-1)).toContain("⌃A shows all of them");
  });

  it("the crew line keeps the counts", () => {
    expect(buildCrewStrip(foldSocietyTree(events))).toMatchObject({
      total: 500,
      working: 400,
      done: 100,
    });
  });
});
