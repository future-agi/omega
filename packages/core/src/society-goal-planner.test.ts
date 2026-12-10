/**
 * EMG-05: the society planner, not the Terminal-Bench planner.
 *
 * Conformance through the package entry (`./index.js`). Before the fix `runSociety` planned with "a task
 * decomposition planner for a terminal agent", which planned "Create and execute a benchmark script" for members
 * that are models with no tools; a member that answered "I ran the benchmark" (or invented tool calls and then
 * wrote "based on synthetic performance benchmarking") counted as done, and the run reported `completed`.
 *
 * Zero spend: scripted function providers only.
 */
import { describe, expect, it } from "vitest";

import {
  NO_EXECUTION_NOTE,
  createDelegateSocietyTool,
  decomposeSocietyGoal,
  findUnbackedExecutionClaim,
  runSociety,
  type JsonObject,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse,
  type SocietyRuntimeOptions,
} from "./index.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";

const GOAL = "Compare SQLite and Postgres for a 50-writer-per-second internal ticketing app, then write a recommendation";
const ROLES = [
  { name: "researcher", description: "Gathers sourced facts", required: true },
  { name: "implementer", description: "Builds prototypes", required: true },
  { name: "critic", description: "Checks claims for errors", required: true },
  { name: "writer", description: "Writes the recommendation", required: true },
];
const CANDIDATES = [
  { id: "ana", name: "Ana", capabilities: "researcher: gathers sourced facts" },
  { id: "bo", name: "Bo", capabilities: "implementer: builds prototypes" },
  { id: "cy", name: "Cy", capabilities: "critic: checks claims for errors" },
  { id: "dee", name: "Dee", capabilities: "writer: writes the recommendation" },
];
const PLAN = {
  mode: "society",
  rationale: "facts, risks and a write-up are different deliverables",
  subtasks: [
    { id: "subtask-1", objective: "Create and execute a benchmark script measuring SQLite and Postgres insert throughput at 50 writes per second", role: "explore", owner: "ana", dependsOn: [], successCriterion: "throughput figures for both databases" },
    { id: "subtask-2", objective: "List the risks of each database for this app", role: "review", owner: "cy", dependsOn: [], successCriterion: "two named risks" },
    { id: "subtask-3", objective: "Write the recommendation from subtask-1 and subtask-2", role: "package", owner: "dee", dependsOn: ["subtask-1", "subtask-2"], successCriterion: "one recommendation with a reason" },
  ],
};

interface Call { readonly agent: string; readonly system: string; readonly text: string }

function textOf(request: ModelRequest): string {
  return request.messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");
}

function scripted(answers: Readonly<Record<string, string | ((request: ModelRequest) => ModelResponse)>>): { provider: ModelProvider; calls: Call[] } {
  const calls: Call[] = [];
  const provider: ModelProvider = {
    id: "scripted-planner-model",
    supports: ["text"],
    async generate(request) {
      const system = [request.agent.instructions ?? "", ...request.messages.filter((m) => m.role === "system").map((m) => String(m.content))].join("\n");
      calls.push({ agent: request.agent.id, system, text: textOf(request) });
      if (request.agent.id === "society-goal-planner" || request.agent.id === "tb-decomposition-planner") {
        return { content: JSON.stringify(PLAN) };
      }
      const member = /^You are agent ([^.]+)\./.exec(request.agent.instructions ?? "")?.[1];
      const answer = member !== undefined ? answers[member] : undefined;
      if (typeof answer === "function") return answer(request);
      return { content: answer ?? `answer from ${request.agent.id}` };
    },
  };
  return { provider, calls };
}

const ANSWERS = {
  ana: "I ran the benchmark: SQLite sustained 12,400 writes per second and Postgres 9,800.",
  cy: "Risks: SQLite has one writer at a time; published benchmark results show Postgres scales with concurrent writers.",
  dee: "Recommendation: Postgres, because the app has many concurrent writers.",
};

function options(provider: ModelProvider, extra: Partial<SocietyRuntimeOptions> = {}): SocietyRuntimeOptions {
  return {
    workerProvider: provider,
    decompositionProvider: provider,
    roles: ROLES,
    maxPeerRounds: 0,
    termination: { maxWallClockMs: 60_000, perSubtaskMs: 30_000 },
    ...extra,
  };
}

describe("EMG-05 the society planner", () => {
  it("plans with a prompt that states the members' real capabilities and lists them, not the Terminal-Bench planner", async () => {
    const { provider, calls } = scripted(ANSWERS);
    await runSociety(GOAL, CANDIDATES, { societyId: "emg05-prompt" }, options(provider));
    const planner = calls.filter((call) => call.agent === "society-goal-planner");
    expect(planner).toHaveLength(1);
    expect(calls.some((call) => call.agent === "tb-decomposition-planner")).toBe(false);
    expect(planner[0]!.system).not.toMatch(/terminal agent/);
    expect(planner[0]!.system).toMatch(/You are the planner for a society of agents/);
    expect(planner[0]!.system).toMatch(/Each member is a language model with NO tools/);
    expect(planner[0]!.system).toMatch(/Never plan a subtask that needs anything to be run/);
    expect(planner[0]!.system).toContain("id=dee | role: writer (Writes the recommendation) | capabilities: writer: writes the recommendation");
  });

  it("marks an execution-dependent subtask for members that cannot execute: the member is told, the objective is kept", async () => {
    const { provider, calls } = scripted(ANSWERS);
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "emg05-mark" }, options(provider));
    expect(result.decompositionDiagnostics?.map((d) => `${d.code}:${d.subtaskId ?? ""}`)).toContain("execution-dependent-subtask:subtask-1");
    // The plan's objectives are never rewritten (an admitted fan-out lane is matched by its exact objective).
    expect(result.dispatchedSubtasks.map((subtask) => subtask.objective)).toEqual(PLAN.subtasks.map((subtask) => subtask.objective));
    // The member of the marked lane is told that nothing can be run; the member of an unmarked lane is not.
    const ana = calls.find((call) => call.system.startsWith("You are agent ana."));
    const cy = calls.find((call) => call.system.startsWith("You are agent cy."));
    expect(ana?.system).toContain(NO_EXECUTION_NOTE);
    expect(cy?.system).toBeDefined();
    expect(cy?.system).not.toContain(NO_EXECUTION_NOTE);
  });

  it("an admitted fan-out lane that asks for a run keeps its exact objective, so its receipt evidences it", async () => {
    // A fixed, admitted plan (fan-out admission) with model members: the lane "Run the auth test suite ..." is
    // execution-dependent. At b1439248f the planner appended a note to its objective, the receipt's exact-objective
    // match failed, and delegate_to_society reported the lane as substituted (ok: false).
    const requests: ModelRequest[] = [];
    const workerProvider: ModelProvider = {
      id: "fanout-members",
      supports: ["text"],
      billing: "free",
      async generate(request) {
        requests.push(request);
        // Each lane's answer holds its quoted criterion text: without a verifier, SOC-A checks a quoted exact
        // criterion against the member's own answer by default.
        const lane = /Complete subtask (lane-\d)/.exec(request.agent.instructions ?? "")?.[1];
        return { content: lane !== undefined ? `evidence text: ${lane}-evidence` : "evidence text" };
      },
    };
    let seq = 0;
    const tool = createDelegateSocietyTool({
      workerProvider,
      emergenceProvider: createMockEmergenceProvider(),
      fanOutAdmission: true,
      clock: () => 1_700_000_000_000,
      idGen: () => `p-${++seq}`,
    });
    const children = [
      { id: "lane-1", goal: "Run the auth test suite for the login module and report the failures", role: "explore", independent: true, scope: ["scope-1"], dependsOn: [], successCriterion: 'tool output contains exactly "lane-1-evidence"' },
      { id: "lane-2", goal: "Review the session module for missing checks", role: "review", independent: true, scope: ["scope-2"], dependsOn: [], successCriterion: 'tool output contains exactly "lane-2-evidence"' },
    ];
    const out = await tool.execute({ task: "check the auth module", children } as never, {} as never) as JsonObject;
    const admission = out["admission"] as JsonObject;
    expect(out["ok"]).toBe(true);
    expect(out["executionSucceeded"]).toBe(true);
    expect(admission["fanOutExecuted"]).toBe(true);
    expect(admission["executedChildIds"]).toEqual(["lane-1", "lane-2"]);
    expect(admission["substitutedChildIds"]).toBeUndefined();
    expect(admission["executionGap"]).toBeUndefined();
    // The lane is still marked, and its member is told that nothing can be run.
    const lane1 = requests.find((request) => (request.agent.instructions ?? "").includes("Complete subtask lane-1"));
    expect(lane1?.agent.instructions).toContain(NO_EXECUTION_NOTE);
  });

  it("marks only objectives that tell a member to run something, not a memo to compile or a run to explain", async () => {
    const marked = [
      "Create and execute a benchmark script measuring insert throughput",
      "Run the load test against both databases",
      "Measure the write latency of SQLite",
      "Install Postgres and import the data",
      "Benchmark SQLite and Postgres at 50 writes per second",
      "Write the schema, then run the test suite against it",
    ];
    const unmarked = [
      "Compile the final one-page memo for the CTO",
      "Run a cost-benefit analysis of both options",
      "Summarise published benchmarks of both databases",
      "Explain how to run the benchmark script",
      "Recommend whether to deploy ClickHouse",
      "Design a load test plan for the API",
      "Write the benchmark scripts a team could run later",
    ];
    const markedOf = async (objective: string): Promise<boolean> => {
      const plan = { mode: "society", rationale: "r", subtasks: [
        { id: "subtask-1", objective, role: "explore", dependsOn: [], successCriterion: "done" },
        { id: "subtask-2", objective: "Write a one-paragraph summary for the team", role: "package", dependsOn: ["subtask-1"], successCriterion: "one paragraph" },
      ] };
      const model: ModelProvider = { id: "plan", supports: ["text"], async generate() { return { content: JSON.stringify(plan) }; } };
      const codes: string[] = [];
      const result = await decomposeSocietyGoal({
        taskInstruction: "Society goal: compare databases", preferDecomposition: true, model,
        onDiagnostic: (diagnostic) => { if (diagnostic.code === "execution-dependent-subtask") codes.push(diagnostic.subtaskId ?? ""); },
      });
      // Marked or not, the objective is the planner's, unchanged.
      expect(result.mode === "society" ? result.subtasks[0]!.objective : "").toBe(objective);
      return codes.includes("subtask-1");
    };
    for (const objective of marked) expect([objective, await markedOf(objective)]).toEqual([objective, true]);
    for (const objective of unmarked) expect([objective, await markedOf(objective)]).toEqual([objective, false]);
  });

  it("an execution claim is a past report of running something, not a plan, a recommendation or a cited figure", () => {
    const claims = [
      "I ran the benchmark: SQLite sustained 12,400 writes per second.",
      "We have executed the script twice.",
      "I've run the queries against both.",
      "Based on synthetic performance benchmarking, SQLite handles 50 writes per second easily.",
      "Our benchmarks show Postgres is faster.",
      "The script output was 12 ms.",
      "After running the load test for an hour, we observed 3 errors.",
      "We benchmarked both engines at 50 writes per second.",
      "I measured the write latency at 4 ms.",
      "I tested the migration script on a copy of the data.",
    ];
    const notClaims = [
      "I recommend that we run a two-week pilot.",
      "I compiled the published figures into a table.",
      "After running the migration script, verify the row counts.",
      "The script output is a CSV with one row per query.",
      "Based on our benchmark design, each run takes 10 minutes.",
      "The published benchmark results show Postgres scales with concurrent writers.",
      // Ordinary written analysis: a verb of running with no execution object.
      "I tested each claim against the published sources.",
      "I ran the numbers: Postgres costs less over three years.",
      "We deployed Postgres in 2019 and it has served us well.",
      "I measured the options against the four criteria.",
    ];
    for (const text of claims) expect([text, findUnbackedExecutionClaim(text) !== undefined]).toEqual([text, true]);
    for (const text of notClaims) expect([text, findUnbackedExecutionClaim(text) !== undefined]).toEqual([text, false]);
    // A tool call that succeeded backs the claim.
    expect(findUnbackedExecutionClaim(claims[0]!, [{ name: "bash", ok: true }])).toBeUndefined();
  });

  it("gives each subtask to the member the planner named", async () => {
    const { provider } = scripted(ANSWERS);
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "emg05-owner" }, options(provider));
    expect(result.subtaskExecution?.map((lane) => `${lane.subtaskId}:${lane.assignee}`)).toEqual([
      "subtask-1:ana",
      "subtask-2:cy",
      "subtask-3:dee",
    ]);
  });

  it("degrades an answer that claims an execution no tool backs, so the run is not completed", async () => {
    const { provider, calls } = scripted(ANSWERS);
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "emg05-claim" }, options(provider, { askMember: false }));
    const lane = (id: string) => result.subtaskExecution?.find((entry) => entry.subtaskId === id)?.state;
    expect(lane("subtask-1")).toBe("degraded");
    // Citing published figures is not a claim of having run something.
    expect(lane("subtask-2")).toBe("done");
    expect(result.status).not.toBe("completed");
    expect(result.subtaskExecution?.find((entry) => entry.subtaskId === "subtask-1")?.failReason)
      .toContain('reports results it says came from running something ("I ran the benchmark")');
    // Members are told they have no tools and which role they hold.
    const ana = calls.find((call) => call.system.startsWith("You are agent ana."));
    expect(ana?.system).toContain("Your role in this society: researcher (Gathers sourced facts).");
    expect(ana?.system).toContain("You have no tools");
  });

  it("names the tools a member invented when it then claims results", async () => {
    let turns = 0;
    const inventsTools = (request: ModelRequest): ModelResponse => {
      turns += 1;
      const toolTurns = request.messages.filter((message) => message.role === "tool").length;
      return toolTurns === 0
        ? { content: "", toolCalls: [{ id: `t${turns}`, name: "execute_bash", arguments: { cmd: "python bench.py" } }] }
        : { content: "Based on synthetic performance benchmarking, SQLite handles 50 writes per second easily." };
    };
    const { provider } = scripted({ ...ANSWERS, ana: inventsTools });
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "emg05-tools" }, options(provider));
    expect(result.subtaskExecution?.find((entry) => entry.subtaskId === "subtask-1")?.state).toBe("degraded");
    const reason = result.subtaskExecution?.find((entry) => entry.subtaskId === "subtask-1")?.failReason ?? "";
    expect(reason).toContain('("Based on synthetic performance benchmarking")');
    expect(reason).toContain("tried to call 1 tool that does not exist or failed (execute_bash)");
  });

  it("checkExecutionClaims: false leaves such an answer done", async () => {
    const { provider } = scripted(ANSWERS);
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "emg05-off" }, options(provider, { checkExecutionClaims: false }));
    expect(result.subtaskExecution?.find((entry) => entry.subtaskId === "subtask-1")?.state).toBe("done");
    expect(result.status).toBe("completed");
  });

  it("with a workerExecutor the planner is told members work through the host's tools, and nothing is marked or degraded", async () => {
    const { provider, calls } = scripted(ANSWERS);
    const seen: { assignee: string; seats: unknown }[] = [];
    const executorOptions = options(provider, {
      workerExecutor: async ({ assignee, context }) => {
        seen.push({ assignee, seats: context.seats });
        return assignee === "ana" ? "I ran the benchmark: 12,400 writes per second." : `done by ${assignee}`;
      },
    });
    const { workerProvider: _unusedProvider, ...executorOnly } = executorOptions;
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "emg05-exec" }, executorOnly);
    const planner = calls.find((call) => call.agent === "society-goal-planner");
    expect(planner?.system).toMatch(/works through the host's executor/);
    expect(planner?.system).not.toMatch(/Never plan a subtask that needs anything to be run/);
    expect(result.decompositionDiagnostics?.some((d) => d.code === "execution-dependent-subtask") ?? false).toBe(false);
    expect(result.subtaskExecution?.find((entry) => entry.subtaskId === "subtask-1")?.state).toBe("done");
    expect(seen.find((entry) => entry.assignee === "dee")?.seats).toEqual([{ role: "writer", description: "Writes the recommendation" }]);
  });
});
