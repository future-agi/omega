/**
 * EMG-01: roles emerge from the goal.
 *
 * Conformance through the package entry (`./index.js`), as an SDK user calls it. Before the fix a society given
 * no roles always ran researcher / implementer / critic: no model call proposed roles, a roster's only writer sat
 * idle for a goal that asks for a CTO memo, and `delegate_to_society` used a fixed manager / researcher /
 * implementer / critic roster and told the model to omit `roles`.
 *
 * Zero spend: scripted function providers only.
 */
import { describe, expect, it } from "vitest";

import * as core from "./index.js";
import {
  createDelegateSocietyTool,
  createFakeBiddingModel,
  createMockDecompositionProvider,
  formSocietyWithModel,
  proposeSocietyRoles,
  runSociety,
  type ModelProvider,
  type ModelRequest,
  type SocietyRunResult,
} from "./index.js";

const GOAL = "Decide whether our team should move a 2 TB analytics workload from Postgres to ClickHouse, and write a one-page recommendation for the CTO";
const CANDIDATES = [
  { id: "ana", name: "Ana", capabilities: "searches documentation, papers and public benchmarks; gathers sourced facts" },
  { id: "bo", name: "Bo", capabilities: "writes and tunes SQL, builds data pipelines, benchmarks query performance" },
  { id: "cy", name: "Cy", capabilities: "audits plans for risks, checks claims for errors, plays devil's advocate" },
  { id: "dee", name: "Dee", capabilities: "writes clear reports and executive summaries for decision makers" },
];
const GOAL_ROLES = [
  { name: "evidence researcher", description: "Gathers sourced facts on Postgres and ClickHouse for a 2 TB analytics workload", required: true },
  { name: "database engineer", description: "Estimates query performance and migration effort for the workload", required: true },
  { name: "risk reviewer", description: "Audits the migration plan for risks and failure modes", required: true },
  { name: "executive writer", description: "Writes the one-page recommendation for the CTO", required: true },
];
/** Which candidate a role's words point at, for the scripted bidder. */
const FIT: Readonly<Record<string, string>> = { research: "ana", engineer: "bo", review: "cy", writer: "dee", critic: "cy", implement: "bo" };

function textOf(request: ModelRequest): string {
  return [request.agent.instructions ?? "", ...request.messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)))].join("\n");
}

/** A scripted model that answers each prompt kind the way a capable model would. */
function scripted(options: { roles?: unknown; extraFit?: Readonly<Record<string, number>>; plan?: unknown } = {}): { provider: ModelProvider; calls: { agent: string; text: string }[] } {
  const calls: { agent: string; text: string }[] = [];
  const provider: ModelProvider = {
    id: "scripted-society-model",
    supports: ["text"],
    async generate(request) {
      const text = textOf(request);
      calls.push({ agent: request.agent.id, text });
      if (request.agent.id === "society-role-proposer") {
        return { content: JSON.stringify({ roles: options.roles ?? GOAL_ROLES }) };
      }
      if (text.includes("Score every candidate's fit for this role")) {
        const role = /^ROLE: (.*)$/m.exec(text)?.[1] ?? "";
        const owner = Object.entries(FIT).find(([word]) => role.includes(word))?.[1];
        const ids = [...text.matchAll(/^- id=([^ |]+)/gm)].map((match) => match[1]!);
        return {
          content: JSON.stringify({
            scores: ids.map((id) => ({ id, fitScore: id === owner ? 90 : (options.extraFit?.[`${role}::${id}`] ?? 20), rationale: id === owner ? "fits" : "weak" })),
          }),
        };
      }
      if (request.agent.id === "society-goal-planner" || request.agent.id === "tb-decomposition-planner") {
        return { content: options.plan !== undefined ? JSON.stringify(options.plan) : '{"mode":"single"}' };
      }
      return { content: `answer from ${request.agent.id}` };
    },
  };
  return { provider, calls };
}

function seats(result: SocietyRunResult): string[] {
  const formed = result.trace.events.find((event) => event.kind === "agent.society.formed");
  return (formed?.society?.members ?? []).map((member) => `${member.endpoint.id}=${member.role}`);
}

const QUIET = { maxPeerRounds: 0, termination: { maxWallClockMs: 60_000, perSubtaskMs: 30_000 } } as const;

describe("EMG-01 roles emerge from the goal", () => {
  it("runSociety with no roles and a model makes one role-proposal call and seats the roster against the goal's roles", async () => {
    const { provider, calls } = scripted();
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "emg01-goal" }, { workerProvider: provider, ...QUIET });

    expect(calls.filter((call) => call.agent === "society-role-proposer")).toHaveLength(1);
    // The proposer is told what the members can do: they are models with no tools.
    expect(calls.find((call) => call.agent === "society-role-proposer")?.text).toContain("The members are language models with NO tools");
    expect(result.formation?.source).toBe("goal");
    expect(result.formation?.proposedBy).toBe("scripted-society-model");
    expect(result.formation?.roles.map((role) => role.name)).toEqual(GOAL_ROLES.map((role) => role.name));
    // The writer the goal asks for is a seat, and the roster's only writer holds it.
    expect(seats(result)).toEqual([
      "ana=evidence researcher",
      "bo=database engineer",
      "cy=risk reviewer",
      "dee=executive writer",
    ]);
  });

  it("seats one member per role and no second one, even when another candidate fits (the EMG-01 live duplicate)", async () => {
    // The EMG-01 live run proposed these three roles and seated cy as a SECOND "Postgres workload analyst" (its
    // best bid reached 60) at 2708406ff. Lead ruling 198: a second member of a role only when the plan has
    // parallel subtasks for that role, and runSociety forms before it plans, so it seats none.
    const roles = [
      { name: "Postgres workload analyst", description: "Profiles the current Postgres analytics workload", required: true },
      { name: "ClickHouse architecture analyst", description: "Assesses how the workload would run on ClickHouse", required: true },
      { name: "Executive recommendation writer", description: "Writes the one-page recommendation for the CTO", required: true },
    ];
    const extraFit = {
      "Postgres workload analyst::ana": 90,
      "ClickHouse architecture analyst::bo": 90,
      "Postgres workload analyst::cy": 70,
    };
    const live = scripted({ roles, extraFit });
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "emg01-duplicate" }, { workerProvider: live.provider, ...QUIET });
    expect(result.formation?.source).toBe("goal");
    expect(seats(result)).toEqual([
      "ana=Postgres workload analyst",
      "bo=ClickHouse architecture analyst",
      "dee=Executive recommendation writer",
    ]);
    expect(result.formation).not.toHaveProperty("extraSeatFitScore");

    // Not even when the plan then has two parallel subtasks for that role: the seats were fixed before the plan.
    const plan = {
      mode: "society",
      rationale: "two parallel profiling lanes",
      subtasks: [
        { id: "subtask-1", objective: "List the slowest read queries in the current analytics workload", role: "explore", owner: "ana", dependsOn: [], successCriterion: "the read queries are listed" },
        { id: "subtask-2", objective: "Estimate the daily ingest volume and table growth from the schema notes", role: "explore", owner: "ana", dependsOn: [], successCriterion: "a growth estimate is given" },
        { id: "subtask-3", objective: "Write the one-page recommendation for the CTO", role: "package", owner: "dee", dependsOn: ["subtask-1", "subtask-2"], successCriterion: "one page" },
      ],
    };
    const planned = scripted({ roles, extraFit, plan });
    const withPlan = await runSociety(GOAL, CANDIDATES, { societyId: "emg01-duplicate-plan" }, {
      workerProvider: planned.provider, decompositionProvider: planned.provider, ...QUIET,
    });
    expect(planned.calls.some((call) => call.agent === "society-goal-planner")).toBe(true);
    expect(seats(withPlan)).toEqual([
      "ana=Postgres workload analyst",
      "bo=ClickHouse architecture analyst",
      "dee=Executive recommendation writer",
    ]);
    expect(withPlan.subtaskExecution?.map((lane) => `${lane.subtaskId}:${lane.assignee}`)).toEqual([
      "subtask-1:ana",
      "subtask-2:ana",
      "subtask-3:dee",
    ]);
  });

  it("runSociety's goal formation has no seat score of its own: no goal-seat constant is exported (verify M1)", () => {
    // At 3e4efa253 runSociety passed formSociety a seatEveryFitCandidate built from DEFAULT_GOAL_SEAT_FIT_SCORE and
    // MAX_GOAL_SEATS. With runSociety's inputs that path could seat no one (a role left empty has no bid that reaches
    // the score), so runSociety passes none, and the two constants that described it are gone.
    expect(Object.keys(core)).not.toContain("DEFAULT_GOAL_SEAT_FIT_SCORE");
    expect(Object.keys(core)).not.toContain("MAX_GOAL_SEATS");
  });

  it("formSociety seats a second member in a role only for the plan's parallel subtasks for that role (the control)", async () => {
    const roles = [
      { name: "Postgres workload analyst", description: "Profiles the current Postgres analytics workload", required: true },
      { name: "ClickHouse architecture analyst", description: "Assesses how the workload would run on ClickHouse", required: true },
      { name: "Executive recommendation writer", description: "Writes the one-page recommendation for the CTO", required: true },
    ];
    const model = createFakeBiddingModel({
      scores: {
        "Postgres workload analyst::ana": 90,
        "ClickHouse architecture analyst::bo": 90,
        "Executive recommendation writer::dee": 90,
        "Postgres workload analyst::cy": 70,
      },
      defaultScore: 20,
    });
    const form = async (seatEveryFitCandidate: Parameters<typeof formSocietyWithModel>[0]["seatEveryFitCandidate"]) =>
      (await formSocietyWithModel({ goal: GOAL, candidates: CANDIDATES, roles, model, planId: "p", createdAt: "t", ...(seatEveryFitCandidate !== undefined ? { seatEveryFitCandidate } : {}) }))
        .plan.assignments.map((assignment) => `${assignment.candidateId}=${assignment.roleName}`);
    const oneEach = ["ana=Postgres workload analyst", "bo=ClickHouse architecture analyst", "dee=Executive recommendation writer"];
    // No plan, or one subtask for the role at a time: no second member.
    expect(await form({ minimumFitScore: 60 })).toEqual(oneEach);
    expect(await form({ minimumFitScore: 60, parallelSubtasks: { "Postgres workload analyst": 1 } })).toEqual(oneEach);
    // Two parallel subtasks for the role: cy, whose bid for it reaches the score, is its second member.
    expect(await form({ minimumFitScore: 60, parallelSubtasks: { "Postgres workload analyst": 2 } })).toEqual([...oneEach, "cy=Postgres workload analyst"]);
    // The seat score still applies, and maxSeats stops the extra seats once that many members are seated.
    expect(await form({ minimumFitScore: 75, parallelSubtasks: { "Postgres workload analyst": 2 } })).toEqual(oneEach);
    expect(await form({ minimumFitScore: 60, maxSeats: 3, parallelSubtasks: { "Postgres workload analyst": 2 } })).toEqual(oneEach);
    // A count for a role the society does not have, or one that is not a whole number of at least 1, is refused.
    await expect(form({ minimumFitScore: 60, parallelSubtasks: { "contract lawyer": 2 } })).rejects.toThrow(RangeError);
    await expect(form({ minimumFitScore: 60, parallelSubtasks: { "Postgres workload analyst": 0 } })).rejects.toThrow(RangeError);
  });

  it("formSociety fills every role left empty before it seats a second member in any role", async () => {
    // roleMinimumFitScore 80 leaves the optional "risk reviewer" empty (cy's 70 is its best bid); the extra seats
    // at 60 then fill it with cy before cy could become the second "Postgres workload analyst" it bid 75 for.
    const roles = [
      { name: "Postgres workload analyst", description: "Profiles the current Postgres analytics workload", required: true },
      { name: "ClickHouse architecture analyst", description: "Assesses how the workload would run on ClickHouse", required: true },
      { name: "risk reviewer", description: "Audits the migration plan for risks", required: false },
    ];
    const model = createFakeBiddingModel({
      scores: {
        "Postgres workload analyst::ana": 90,
        "ClickHouse architecture analyst::bo": 90,
        "Postgres workload analyst::cy": 75,
        "risk reviewer::cy": 70,
      },
      defaultScore: 20,
    });
    const { plan } = await formSocietyWithModel({
      goal: GOAL, candidates: CANDIDATES, roles, model, minimumFitScore: 80, planId: "p", createdAt: "t",
      seatEveryFitCandidate: { minimumFitScore: 60, parallelSubtasks: { "Postgres workload analyst": 2 } },
    });
    expect(plan.assignments.map((assignment) => `${assignment.candidateId}=${assignment.roleName}`)).toEqual([
      "ana=Postgres workload analyst",
      "bo=ClickHouse architecture analyst",
      "cy=risk reviewer",
    ]);
  });

  it("falls back to the fixed set when the goal's roles cannot be formed, and records why", async () => {
    // roleMinimumFitScore 70 and a proposed required role ("contract lawyer") no candidate reaches: at b1439248f
    // runSociety threw "formSociety blocked - no_fit_for_required_role:contract lawyer", while the fixed set forms.
    const roles = [GOAL_ROLES[0]!, { name: "contract lawyer", description: "Checks the vendor contract terms", required: true }];
    const { provider, calls } = scripted({ roles });
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "emg01-blocked" }, { workerProvider: provider, roleMinimumFitScore: 70, ...QUIET });
    expect(calls.filter((call) => call.agent === "society-role-proposer")).toHaveLength(1);
    expect(result.formation?.source).toBe("fixed");
    expect(result.formation?.fallbackReason).toContain("no_fit_for_required_role:contract lawyer");
    expect(result.formation?.roles.map((role) => role.name)).toEqual(["researcher", "implementer", "critic"]);
    expect(seats(result)).toEqual(["ana=researcher", "bo=implementer", "cy=critic"]);
  });

  it("uses the fixed set only without a model, and says why", async () => {
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "emg01-nomodel" }, {
      workerExecutor: async ({ assignee }) => `work by ${assignee}`,
      ...QUIET,
    });
    expect(result.formation?.source).toBe("fixed");
    expect(result.formation?.fallbackReason).toMatch(/no model to propose roles/);
    expect(result.formation?.roles.map((role) => role.name)).toEqual(["researcher", "implementer", "critic"]);
  });

  it("a scripted plan keeps the fixed roles its lanes match, and roleSource \"goal\" still proposes", async () => {
    const plan = createMockDecompositionProvider([
      { id: "a", objective: "Collect the facts", role: "explore", dependsOn: [], successCriterion: "three facts" },
      { id: "b", objective: "Write the memo", role: "package", dependsOn: ["a"], successCriterion: "one page" },
    ]);
    const quiet = scripted();
    const kept = await runSociety(GOAL, CANDIDATES, { societyId: "emg01-scripted" }, { workerProvider: quiet.provider, decompositionProvider: plan, ...QUIET });
    expect(quiet.calls.some((call) => call.agent === "society-role-proposer")).toBe(false);
    expect(kept.formation?.source).toBe("fixed");
    expect(kept.formation?.fallbackReason).toMatch(/^the plan is scripted/);

    const asked = scripted();
    const proposed = await runSociety(GOAL, CANDIDATES, { societyId: "emg01-scripted-goal" }, {
      workerProvider: asked.provider, decompositionProvider: plan, roleSource: "goal", ...QUIET,
    });
    expect(proposed.formation?.source).toBe("goal");
  });

  it("roleSource \"fixed\" keeps the fixed set with a model and makes no proposal call", async () => {
    const { provider, calls } = scripted();
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "emg01-fixed" }, { workerProvider: provider, roleSource: "fixed", ...QUIET });
    expect(calls.some((call) => call.agent === "society-role-proposer")).toBe(false);
    expect(result.formation).toMatchObject({ source: "fixed", fallbackReason: 'roleSource is "fixed"' });
  });

  it("falls back to the fixed set when the proposal holds too few roles, and records the reason", async () => {
    const { provider } = scripted({ roles: [GOAL_ROLES[0]] });
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "emg01-short" }, { workerProvider: provider, ...QUIET });
    expect(result.formation?.source).toBe("fixed");
    expect(result.formation?.fallbackReason).toBe("the role proposal reply held 1 usable role; at least 2 are needed");
  });

  it("caller roles are used as given (source caller)", async () => {
    const { provider, calls } = scripted();
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "emg01-caller" }, {
      workerProvider: provider, roles: [GOAL_ROLES[3]!, GOAL_ROLES[0]!], ...QUIET,
    });
    expect(calls.some((call) => call.agent === "society-role-proposer")).toBe(false);
    expect(result.formation?.source).toBe("caller");
  });

  it("proposeSocietyRoles keeps every role unless the caller sets a limit", async () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ name: `role ${i}`, description: `does part ${i}` }));
    const every = await proposeSocietyRoles({ goal: GOAL, provider: scripted({ roles: many }).provider });
    expect(every.ok && every.roles).toHaveLength(40);
    expect(every).toMatchObject({ ok: true, droppedRoleCount: 0 });
    const proposal = await proposeSocietyRoles({ goal: GOAL, provider: scripted({ roles: many }).provider, maxRoles: 5 });
    expect(proposal).toMatchObject({ ok: true, droppedRoleCount: 35 });
    expect(proposal.ok && proposal.roles.map((role) => role.name)).toEqual(["role 0", "role 1", "role 2", "role 3", "role 4"]);
  });

  it("delegate_to_society with only a task proposes the roster from the task and says so on the answer", async () => {
    const { provider, calls } = scripted();
    // defaultDepth 0: the scripted planner plans nothing usable, so the run is a substituted (partial) one, and with
    // depth left delegate_to_society would grow a helper society that proposes its own roles (SOC-A).
    const tool = createDelegateSocietyTool({ workerProvider: provider, decompositionProvider: provider, maxPeerRounds: 0, defaultDepth: 0, termination: { maxWallClockMs: 60_000, perSubtaskMs: 30_000 } });
    expect(String((tool.inputSchema as { properties: { roles: { description: string } } }).properties.roles.description))
      .toMatch(/proposes the roles the task needs/);
    const answer = await tool.execute({ task: GOAL }, { runId: "emg01-delegate", toolCallId: "t1", agentId: "lead" } as never) as Record<string, unknown>;
    expect(calls.filter((call) => call.agent === "society-role-proposer")).toHaveLength(1);
    expect(answer["roleFormation"]).toEqual({ source: "goal", roles: GOAL_ROLES.map((role) => role.name) });
    // The members hold the proposed roles, not manager / researcher / implementer / critic.
    const held = calls.flatMap((call) => [...call.text.matchAll(/Your role in this society: ([^(;.]+)/g)].map((match) => match[1]!.trim()));
    expect(held.length).toBeGreaterThan(0);
    expect(held.every((role) => GOAL_ROLES.some((goalRole) => goalRole.name === role))).toBe(true);
    // Each derived member states its own role's work as its capabilities, which the society planner is shown.
    const planner = calls.find((call) => call.agent === "society-goal-planner");
    expect(planner).toBeDefined();
    expect(planner?.text).toContain("capabilities: executive writer: Writes the one-page recommendation for the CTO");
  });
});
