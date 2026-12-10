import { describe, expect, it } from "vitest";
import {
  createMockDecompositionProvider,
  runSociety,
  type JsonObject,
  type JsonValue,
  type ModelRequest,
  type SocietyCandidate,
  type SocietyRuntimeOptions,
} from "./index.js";
import { createMockEmergenceProvider, functionModel } from "./testing.js";

/**
 * Society learning and the capability plane are ON by default: no option set builds them, `enabled: false` turns each off, and
 * the capability plane publishes a stored tool whose tests pass by default (`autoPublish: false` keeps it to the author's own
 * `"publish": true`). Without a runner nothing is published, so nothing runs code by default.
 */
const NEWLINE = String.fromCharCode(10);
const COUNT_ROWS = {
  code: "function run(input){ return { rows: String(input.csv).trim().split(String.fromCharCode(10)).length }; }",
  tests: [{ name: "two rows", input: { csv: `a,1${NEWLINE}b,2` }, expected: { rows: 2 } }],
};
const inProcessRunner = {
  async run(capability: { readonly code: string }, input: JsonObject): Promise<JsonValue> {
    return (new Function("input", `${capability.code}\nreturn run(input);`) as (value: JsonObject) => JsonValue)(input);
  },
};
const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "ana", name: "Ana", capabilities: "research gather information explore planning" },
  { id: "bo", name: "Bo", capabilities: "test verify review critique validate" },
];
const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "critic", description: "test verify validate", required: true },
];
const PLAN = [
  { id: "sales", objective: "Count the rows of sales.csv", role: "explore", dependsOn: [], successCriterion: "a count" },
  { id: "refunds", objective: "Count the rows of refunds.csv", role: "review", dependsOn: ["sales"], successCriterion: "a count" },
];
const marker = `CAPABILITY: ${JSON.stringify({ name: "count_rows", description: "Count CSV rows", ...COUNT_ROWS })}`;
const worker = functionModel({
  id: "default-on-worker",
  respond: async (req: ModelRequest) => (/Complete subtask sales/u.test(req.agent.instructions) ? `Sales has 2 rows.${NEWLINE}${marker}` : "Refunds counted."),
});

function options(over: Partial<SocietyRuntimeOptions> = {}): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider(PLAN),
    decompositionAuthority: "fixed",
    workerProvider: worker,
    maxPeerRounds: 0,
    ...over,
  } as SocietyRuntimeOptions;
}
const events = (result: Awaited<ReturnType<typeof runSociety>>) =>
  (result.societyCapabilityEvents ?? []).map((e) => [e.kind, e.memberId, e.toolName].filter(Boolean).join(" "));

describe("society learning and the capability plane are on by default", () => {
  it("builds both with no option set: the result carries the evolution records and the capability events", async () => {
    const result = await runSociety("Count rows", CANDIDATES, { societyId: "on-default" }, options());
    expect(result.societyEvolutionProposals).toBeDefined();
    expect(result.societyEvolutionApplications).toBeDefined();
    expect(Array.isArray(result.societyCapabilityEvents)).toBe(true);
  });

  it("`enabled: false` turns each off", async () => {
    const result = await runSociety("Count rows", CANDIDATES, { societyId: "off-explicit" },
      options({ societyLearning: { enabled: false }, capabilityPlane: { enabled: false } } as Partial<SocietyRuntimeOptions>));
    expect(result.societyEvolutionProposals).toBeUndefined();
    expect(result.societyEvolutionApplications).toBeUndefined();
    expect(result.societyCapabilityEvents).toBeUndefined();
  });

  it("options without `enabled` keep the plane on (a bare options object does not turn it off)", async () => {
    const result = await runSociety("Count rows", CANDIDATES, { societyId: "on-bare" },
      options({ capabilityPlane: { runner: inProcessRunner }, societyLearning: {} } as Partial<SocietyRuntimeOptions>));
    expect(result.societyCapabilityEvents).toBeDefined();
    expect(result.societyEvolutionProposals).toBeDefined();
  });

  it("publishes a stored tool whose tests pass by default, and `autoPublish: false` keeps it private", async () => {
    const on = await runSociety("Count rows", CANDIDATES, { societyId: "auto-default" },
      options({ capabilityPlane: { runner: inProcessRunner } } as Partial<SocietyRuntimeOptions>));
    expect(events(on)).toEqual(["registered_private ana count_rows", "published_society ana count_rows", "adopted ana count_rows"]);
    const off = await runSociety("Count rows", CANDIDATES, { societyId: "auto-off" },
      options({ capabilityPlane: { runner: inProcessRunner, autoPublish: false } } as Partial<SocietyRuntimeOptions>));
    expect(events(off)).toEqual(["registered_private ana count_rows"]);
  });

  it("with no runner nothing is published and no code runs", async () => {
    const result = await runSociety("Count rows", CANDIDATES, { societyId: "no-runner" }, options());
    expect(events(result)).toEqual(["registered_private ana count_rows", "publish_refused ana count_rows"]);
    expect(result.societyCapabilityEvents?.[1]).toMatchObject({ kind: "publish_refused", reason: "no_runner" });
  });

  it("survival pressure is on with learning: no option set builds the survival archive", async () => {
    const result = await runSociety("Count rows", CANDIDATES, { societyId: "survival-on" }, options());
    expect(Array.isArray(result.societySurvivalArchive)).toBe(true);
  });

  it("survivalPressure: false keeps survival selection off while learning stays on", async () => {
    const result = await runSociety("Count rows", CANDIDATES, { societyId: "survival-off" },
      options({ societyLearning: { survivalPressure: false } } as Partial<SocietyRuntimeOptions>));
    expect(result.societyEvolutionProposals).toBeDefined();
    expect(result.societySurvivalArchive).toBeUndefined();
  });
});

/**
 * Role moves under default-on learning. One member fails the first `implement` subtask and another does the second, so
 * learning proposes moving `implement` work to the second; subtask-3 is the `implement` subtask still to run.
 */
const MOVE_CANDIDATES: readonly SocietyCandidate[] = [
  { id: "agent-alpha", name: "Alpha", capabilities: "alpha planning discovery" },
  { id: "agent-beta", name: "Beta", capabilities: "beta builder implementation" },
  { id: "agent-gamma", name: "Gamma", capabilities: "gamma critique review" },
];
const MOVE_ROLES = [
  { name: "planner", description: "alpha planning discovery", required: true },
  { name: "beta-specialist", description: "beta builder implementation", required: true },
  { name: "critic", description: "gamma critique review", required: true },
];
const movePlan = (subtask3Owner?: string) => {
  const plan = [
    { id: "subtask-1", objective: "subtask-1 alpha attempts table parsing", role: "implement", dependsOn: [] as string[], successCriterion: "parsed" },
    { id: "subtask-2", objective: "subtask-2 beta proves shared implementation competence", role: "implement", dependsOn: [] as string[], successCriterion: "competence proven" },
    { id: "subtask-3", objective: "subtask-3 parse the handoff rows", role: "implement", dependsOn: ["subtask-1", "subtask-2"], successCriterion: "rows parsed",
      ...(subtask3Owner !== undefined ? { owner: subtask3Owner } : {}) },
  ];
  return createMockDecompositionProvider(plan);
};

async function moveRun(over: Partial<SocietyRuntimeOptions>, subtask3Owner?: string) {
  const instructions: string[] = [];
  const result = await runSociety("Parse the rows", MOVE_CANDIDATES, { societyId: "moves" }, {
    roles: MOVE_ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: movePlan(subtask3Owner),
    workerProvider: functionModel({
      id: "move-worker",
      respond: async (req: ModelRequest) => {
        instructions.push(req.agent.instructions);
        if (req.agent.instructions.includes("subtask-1")) return "alpha-round1-failed";
        if (req.agent.instructions.includes("subtask-2")) return "beta-round1-success";
        return "round2-rows-parsed";
      },
    }),
    maxPeerRounds: 0,
    termination: { maxRounds: 10, maxMessages: 100, maxWallClockMs: 60_000, maxStallRounds: 3 },
    ...over,
  });
  const ranSubtask3 = result.subtaskExecution?.find((run) => run.subtaskId === "subtask-3")?.assignee;
  const proposedMoves = (result.societyEvolutionProposals ?? []).flatMap((proposal) => proposal.roleOptimization.reassignments);
  const appliedMoves = (result.societyEvolutionApplications ?? []).flatMap((application) => application.roleReassignmentsApplied);
  const evolutionDecisions = result.trace.events.filter((event) => event.metadata?.["type"] === "society-evolution-applied");
  return { result, instructions, ranSubtask3, proposedMoves, appliedMoves, evolutionDecisions };
}
const scoreBySuccess = {
  outcomeEvaluator: (input: { readonly subtask: { readonly role: string }; readonly artifact?: string }) => ({
    taskType: input.subtask.role,
    succeeded: input.artifact?.includes("success") === true,
  }),
};

describe("default-on learning moves later subtasks, except owners that are pinned", () => {
  it("with `enabled` omitted, a better member takes the remaining subtasks of a kind (reassignment is on by default)", async () => {
    const on = await moveRun({ societyLearning: scoreBySuccess } as Partial<SocietyRuntimeOptions>);
    expect(on.appliedMoves.some((move) =>
      move.taskType === "implement" && move.toAgentId === "agent-beta" && move.affectedSubtaskIds.includes("subtask-3"))).toBe(true);
    expect(on.ranSubtask3).toBe("agent-beta");
    expect(on.evolutionDecisions.length).toBeGreaterThan(0);
  });

  it("a fixed plan (`decompositionAuthority: \"fixed\"`) keeps its owners: the move is proposed, not applied", async () => {
    const fixed = await moveRun({ decompositionAuthority: "fixed", societyLearning: scoreBySuccess } as Partial<SocietyRuntimeOptions>);
    const off = await moveRun({ decompositionAuthority: "fixed", societyLearning: { enabled: false } } as Partial<SocietyRuntimeOptions>);
    expect(fixed.proposedMoves.some((move) => move.taskType === "implement")).toBe(true);
    expect(fixed.appliedMoves).toEqual([]);
    expect(fixed.ranSubtask3).toBeDefined();
    expect(fixed.ranSubtask3).toBe(off.ranSubtask3);
  });

  it("a subtask whose owner the planner named keeps that owner", async () => {
    const named = await moveRun({ societyLearning: scoreBySuccess } as Partial<SocietyRuntimeOptions>, "agent-gamma");
    expect(named.proposedMoves.some((move) => move.taskType === "implement" && move.toAgentId === "agent-beta")).toBe(true);
    expect(named.appliedMoves.flatMap((move) => move.affectedSubtaskIds)).not.toContain("subtask-3");
    expect(named.ranSubtask3).toBe("agent-gamma");
  });

  it("`enabled: false` on both planes adds nothing: no new result keys, no evolution decisions, no learning lines in any member's instructions", async () => {
    const off = await moveRun({
      societyLearning: { enabled: false, ...scoreBySuccess },
      capabilityPlane: { enabled: false },
    } as Partial<SocietyRuntimeOptions>);
    const on = await moveRun({ societyLearning: scoreBySuccess } as Partial<SocietyRuntimeOptions>);
    // Same assignments as before learning was on by default: the subtask the default arm moves stays with its first owner.
    expect(on.ranSubtask3).toBe("agent-beta");
    expect(off.ranSubtask3).toBeDefined();
    expect(off.ranSubtask3).not.toBe(on.ranSubtask3);
    for (const key of ["societyEvolutionProposals", "societyEvolutionApplications", "societySurvivalArchive", "societyCapabilityEvents"]) {
      expect(off.result).not.toHaveProperty(key);
    }
    expect(off.evolutionDecisions).toEqual([]);
    expect(off.instructions.length).toBeGreaterThan(0);
    expect(off.instructions.filter((text) => /Society learning|CAPABILITY:/u.test(text))).toEqual([]);
  });
});
