/**
 * A team plans parts and spreads them over its members.
 *
 * Above a width of 1, the parts of one wave that share an owner or name none are dealt to the members in turn, in
 * society order: the member with the fewest parts of the wave so far takes the next one. Role affinity only
 * decides which of the parts competing for that member it takes, and a named owner still wins. The planner's answer
 * is recorded as its plan shape, on the result and as a decision event:
 * parts, single, or a chain with the planner's one-sentence reason why no two parts can be made without each
 * other's output. A chain without that reason runs as planned, unless the run sets `requireChainReason`: then it is
 * malformed and the runtime's fallback lanes run instead, as for any plan that does not parse. At a width of 1 none of
 * this applies.
 *
 * Zero spend: scripted planners and fake executors only; a bounded start gate (no sleeps) holds members open.
 */
import { describe, expect, it } from "vitest";

import {
  createMockDecompositionProvider,
  runSociety,
  type SocietyCandidate,
  type SocietyRunResult,
  type SocietyRuntimeOptions,
} from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { ModelProvider, ModelRequest } from "./types.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "agent-alpha", name: "Alpha", capabilities: "research gather information explore planning" },
  { id: "agent-beta", name: "Beta", capabilities: "implement write code build execute" },
  { id: "agent-gamma", name: "Gamma", capabilities: "test verify validate critic review" },
];

// The default roster: researcher, implementer, critic.
const ROLES = [
  { name: "researcher", description: "research planning", required: true },
  { name: "implementer", description: "implement write code", required: true },
  { name: "critic", description: "test verify validate", required: true },
];

const MEMBER_IDS = CANDIDATES.map((candidate) => candidate.id);

/** Three parts of kind implement, no owner named, no dependency, different files. */
const THREE_IMPLEMENT_PARTS = [
  { id: "subtask-1", objective: "Write the CSV parser in parse.ts", role: "implement", dependsOn: [], successCriterion: "parse.ts exists" },
  { id: "subtask-2", objective: "Write the table formatter in format.ts", role: "implement", dependsOn: [], successCriterion: "format.ts exists" },
  { id: "subtask-3", objective: "Write the command line entry point in cli.ts", role: "implement", dependsOn: [], successCriterion: "cli.ts exists" },
];

/** A chain: each step needs the one before it. */
const CHAIN = [
  { id: "subtask-1", objective: "Find the cause of the failing import in the build log", role: "explore", dependsOn: [], successCriterion: "the cause is named" },
  { id: "subtask-2", objective: "Fix the import the cause points to", role: "fix", dependsOn: ["subtask-1"], successCriterion: "the import resolves" },
  { id: "subtask-3", objective: "Review the fix against the build log", role: "review", dependsOn: ["subtask-2"], successCriterion: "one review of the fix" },
];

const CHAIN_REASON = "The fix needs the cause the first step finds, and the review needs the fix.";

/** The result fields these tests read, as they read them. */
interface PlanShapeView {
  readonly planShape?: { readonly shape: string; readonly reason?: string };
  readonly waves?: readonly { readonly index: number; readonly subtaskIds: readonly string[] }[];
}
const view = (result: SocietyRunResult): PlanShapeView => result as unknown as PlanShapeView;

const decisions = (result: SocietyRunResult, type: string): Record<string, unknown>[] => result.trace.events
  .filter((event) => event.kind === "agent.society.decision")
  .map((event) => (event.metadata ?? {}) as Record<string, unknown>)
  .filter((metadata) => metadata["type"] === type);

const ownersOf = (result: SocietyRunResult): Record<string, string> =>
  Object.fromEntries((result.subtaskExecution ?? []).map((row) => [row.subtaskId, row.assignee]));

/** A planner model that answers every planning request with `answer`. */
function scriptedPlanner(answer: unknown): ModelProvider {
  return {
    id: "scripted-team-planner",
    supports: ["text"],
    billing: "free",
    async generate(_request: ModelRequest) {
      return { content: JSON.stringify(answer) };
    },
  };
}

function deferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A few turns of the event loop: long enough for the pool to reach every member it will start now. */
async function turns(count: number): Promise<void> {
  for (let index = 0; index < count; index++) await new Promise<void>((done) => setImmediate(done));
}

/**
 * Opens once `count` members have arrived, or after a bounded number of event-loop turns, so a run whose members do
 * not all start at once still ends (and the test then fails on what it asserts, not on a timeout).
 */
function boundedStartGate(count: number): { readonly arrive: () => Promise<void> } {
  let arrived = 0;
  const open = deferred();
  return {
    arrive: () => {
      arrived += 1;
      if (arrived >= count) open.resolve();
      return Promise.race([open.promise, turns(200)]);
    },
  };
}

function options(extra: Partial<SocietyRuntimeOptions>): SocietyRuntimeOptions {
  return {
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    checkQuotedCriteria: false,
    workerExecutor: async (input) => `done ${input.subtaskId}`,
    termination: { maxRounds: 10, maxMessages: 200, maxWallClockMs: 60_000, maxStallRounds: 3, perSubtaskMs: 15_000 },
    ...extra,
  };
}

describe("parts of one wave are spread over the members", () => {
  it("width 3, three implement parts with no owner: the first wave runs three members at once, one part each", async () => {
    // The member the role match gives every implement part (at width 1 all three go to it).
    const narrow = await runSociety("Write a parser, a formatter and a command line entry", CANDIDATES, { societyId: "spread-width-1" },
      options({ decompositionProvider: createMockDecompositionProvider(THREE_IMPLEMENT_PARTS) }));
    const roleMatch = ownersOf(narrow)["subtask-1"];
    expect(new Set(Object.values(ownersOf(narrow)))).toEqual(new Set([roleMatch]));

    const starts: { readonly subtaskId: string; readonly assignee: string; readonly endedBefore: number }[] = [];
    let ended = 0;
    const gate = boundedStartGate(3);
    const result = await runSociety("Write a parser, a formatter and a command line entry", CANDIDATES, { societyId: "spread-width-3" },
      options({
        maxConcurrentSubtasks: 3,
        decompositionProvider: createMockDecompositionProvider(THREE_IMPLEMENT_PARTS),
        workerExecutor: async (input) => {
          starts.push({ subtaskId: input.subtaskId, assignee: input.assignee, endedBefore: ended });
          await gate.arrive();
          ended += 1;
          return `wrote the file of ${input.subtaskId}`;
        },
      }));

    expect(view(result).waves?.[0]?.subtaskIds).toEqual(["subtask-1", "subtask-2", "subtask-3"]);
    // Three member runs, all started before any of them ended.
    expect(starts).toHaveLength(3);
    expect(starts.map((start) => start.endedBefore)).toEqual([0, 0, 0]);
    // On three different members of the society.
    const assignees = starts.map((start) => start.assignee);
    expect(new Set(assignees).size).toBe(3);
    for (const assignee of assignees) expect(MEMBER_IDS).toContain(assignee);
    // In society order (the order the roster was seated: researcher, implementer, critic), each free member takes
    // one waiting part. The three implement parts fit the researcher equally, so plan order decides who takes it.
    const owners = ownersOf(result);
    expect(owners).toEqual({ "subtask-1": "agent-alpha", "subtask-2": "agent-beta", "subtask-3": "agent-gamma" });
    expect(Object.fromEntries(starts.map((start) => [start.subtaskId, start.assignee]))).toEqual(owners);
    expect(result.status).toBe("completed");
  }, 60_000);

  it.each([6, 9])("width 3, %i implement parts with no owner: dealt evenly in society order, not one each and the rest to the role match", async (count) => {
    const parts = Array.from({ length: count }, (_, index) => ({
      id: `subtask-${index + 1}`, objective: `Write module ${index + 1} in module-${index + 1}.ts`, role: "implement",
      dependsOn: [], successCriterion: `module-${index + 1}.ts exists`
    }));
    const result = await runSociety(`Write ${count} modules`, CANDIDATES, { societyId: `spread-${count}-at-three` },
      options({ maxConcurrentSubtasks: 3, decompositionProvider: createMockDecompositionProvider(parts) }));
    expect(view(result).waves?.[0]?.subtaskIds).toEqual(parts.map((part) => part.id));
    // The parts are all of one kind, so each member in turn, fewest parts first, takes the first part still waiting.
    const dealt = Object.fromEntries(parts.map((part, index) => [part.id, MEMBER_IDS[index % MEMBER_IDS.length]!]));
    expect(ownersOf(result)).toEqual(dealt);
    expect(result.status).toBe("completed");
  }, 60_000);

  it("width 3, five implement parts that all name one member: the first keeps it, two go to the members with no part, and the rest stay with the member they name", async () => {
    const plan = {
      mode: "society",
      rationale: "five parts for one member",
      subtasks: Array.from({ length: 5 }, (_, index) => ({
        id: `subtask-${index + 1}`, objective: `Write module ${index + 1} in module-${index + 1}.ts`, role: "implement",
        owner: "agent-gamma", dependsOn: [], successCriterion: `module-${index + 1}.ts exists`
      }))
    };
    const result = await runSociety("Write five modules", CANDIDATES, { societyId: "spread-named-five" },
      options({ maxConcurrentSubtasks: 3, decompositionProvider: scriptedPlanner(plan) }));
    expect(ownersOf(result)).toEqual({
      "subtask-1": "agent-gamma", "subtask-2": "agent-alpha", "subtask-3": "agent-beta", "subtask-4": "agent-gamma", "subtask-5": "agent-gamma"
    });
    expect(result.status).toBe("completed");
  }, 60_000);

  it("a named owner wins; a second part that names the same owner goes to a member not yet busy", async () => {
    const plan = {
      mode: "society",
      rationale: "three parts",
      subtasks: [
        { ...THREE_IMPLEMENT_PARTS[0]!, owner: "agent-gamma" },
        { ...THREE_IMPLEMENT_PARTS[1]!, owner: "agent-gamma" },
        { id: "subtask-3", objective: "Review the README examples for the command line", role: "review", dependsOn: [], successCriterion: "one review" },
      ],
    };
    const result = await runSociety("Write a parser and a formatter and review the examples", CANDIDATES, { societyId: "spread-named" },
      options({ maxConcurrentSubtasks: 3, decompositionProvider: scriptedPlanner(plan) }));
    const owners = ownersOf(result);
    expect(owners["subtask-1"]).toBe("agent-gamma");
    // The other two go to the free members in society order: agent-alpha first, then agent-beta. Neither part fits
    // the researcher better than the other, so plan order decides which takes agent-alpha.
    expect(owners["subtask-2"]).toBe("agent-alpha");
    expect(owners["subtask-3"]).toBe("agent-beta");
  }, 60_000);

  it("role affinity decides only between parts that compete for one member: the explore part takes the researcher", async () => {
    const plan = [
      { id: "subtask-1", objective: "Write the CSV parser in parse.ts", role: "implement", dependsOn: [], successCriterion: "parse.ts exists" },
      { id: "subtask-2", objective: "Find which CSV dialects the input files use", role: "explore", dependsOn: [], successCriterion: "the dialects are listed" },
    ];
    const result = await runSociety("Write a parser and find the CSV dialects", CANDIDATES, { societyId: "spread-tie-break" },
      options({ maxConcurrentSubtasks: 3, decompositionProvider: createMockDecompositionProvider(plan) }));
    // Both parts compete for agent-alpha, the first free member in society order. The explore part fits its
    // researcher role, so it takes it, although it is listed second; the implement part takes the next free member.
    expect(ownersOf(result)).toEqual({ "subtask-1": "agent-beta", "subtask-2": "agent-alpha" });
  }, 60_000);

  it("at width 1 parts keep the owner they get today: every unnamed implement part goes to the role match", async () => {
    const result = await runSociety("Write a parser, a formatter and a command line entry", CANDIDATES, { societyId: "spread-off" },
      options({ maxConcurrentSubtasks: 1, decompositionProvider: createMockDecompositionProvider(THREE_IMPLEMENT_PARTS) }));
    expect(new Set(Object.values(ownersOf(result))).size).toBe(1);
  }, 60_000);
});

describe("the plan's shape is recorded", () => {
  it("a scripted chain at width 3 with the planner's reason: the shape and the reason are on the result and in a decision event", async () => {
    const result = await runSociety("Find why the build fails and fix it", CANDIDATES, { societyId: "shape-chain" },
      options({
        maxConcurrentSubtasks: 3,
        decompositionProvider: scriptedPlanner({ mode: "society", rationale: "one cause, one fix", chainReason: CHAIN_REASON, subtasks: CHAIN }),
      }));
    expect(view(result).planShape).toEqual({ shape: "chain", reason: CHAIN_REASON });
    const events = decisions(result, "society-plan-shape");
    expect(events).toHaveLength(1);
    expect(events[0]?.["shape"]).toBe("chain");
    expect(events[0]?.["reason"]).toBe(CHAIN_REASON);
    // The chain runs as planned.
    expect(result.planSubstituted).toBeUndefined();
    expect(result.dispatchedSubtasks.map((subtask) => subtask.objective)).toEqual(CHAIN.map((subtask) => subtask.objective));
  }, 60_000);

  it("at width 3 a chain without a reason is refused by default, with no requireChainReason set", async () => {
    const result = await runSociety("Find why the build fails and fix it", CANDIDATES, { societyId: "shape-chain-default-on" },
      options({
        maxConcurrentSubtasks: 3,
        decompositionProvider: scriptedPlanner({ mode: "society", rationale: "one cause, one fix", subtasks: CHAIN }),
      }));
    expect(result.planSubstituted).toBe(true);
    expect((result.decompositionDiagnostics ?? []).map((diagnostic) => diagnostic.code as string)).toContain("chain-without-reason");
  }, 60_000);

  it("requireChainReason: false lets the same chain run as planned at width 3", async () => {
    const result = await runSociety("Find why the build fails and fix it", CANDIDATES, { societyId: "shape-chain-opt-out" },
      options({
        maxConcurrentSubtasks: 3,
        requireChainReason: false,
        decompositionProvider: scriptedPlanner({ mode: "society", rationale: "one cause, one fix", subtasks: CHAIN }),
      }));
    expect(result.planSubstituted).toBeUndefined();
    expect(result.dispatchedSubtasks.map((subtask) => subtask.objective)).toEqual(CHAIN.map((subtask) => subtask.objective));
  }, 60_000);

  it("at width 1 a chain without a reason still runs: the default is on only above width 1", async () => {
    const result = await runSociety("Find why the build fails and fix it", CANDIDATES, { societyId: "shape-chain-width-1" },
      options({ decompositionProvider: scriptedPlanner({ mode: "society", rationale: "one cause, one fix", subtasks: CHAIN }) }));
    expect(result.planSubstituted).toBeUndefined();
  }, 60_000);

  it("with requireChainReason, a chain at width 3 without a reason is a malformed plan: the fallback lanes run, and the result says why", async () => {
    const result = await runSociety("Find why the build fails and fix it", CANDIDATES, { societyId: "shape-chain-no-reason" },
      options({
        maxConcurrentSubtasks: 3,
        requireChainReason: true,
        decompositionProvider: scriptedPlanner({ mode: "society", rationale: "one cause, one fix", subtasks: CHAIN }),
      }));
    expect(result.planSubstituted).toBe(true);
    const codes = (result.decompositionDiagnostics ?? []).map((diagnostic) => diagnostic.code as string);
    expect(codes).toContain("chain-without-reason");
    expect(codes).toContain("decomposition-substituted");
    expect(result.dispatchedSubtasks.map((subtask) => subtask.objective)).not.toContain(CHAIN[0]!.objective);
    expect(view(result).planShape).toBeUndefined();
    expect(decisions(result, "society-plan-shape")).toEqual([]);
    expect(result.status).not.toBe("completed");
  }, 60_000);

  it("parts at width 3 are recorded as parts, and a single answer as single", async () => {
    const parts = await runSociety("Write a parser, a formatter and a command line entry", CANDIDATES, { societyId: "shape-parts" },
      options({ maxConcurrentSubtasks: 3, decompositionProvider: createMockDecompositionProvider(THREE_IMPLEMENT_PARTS) }));
    expect(view(parts).planShape).toEqual({ shape: "parts" });
    expect(decisions(parts, "society-plan-shape").map((event) => event["shape"])).toEqual(["parts"]);

    const single = await runSociety("Rename one variable", CANDIDATES, { societyId: "shape-single" },
      options({ maxConcurrentSubtasks: 3, decompositionProvider: scriptedPlanner({ mode: "single" }) }));
    expect(view(single).planShape).toEqual({ shape: "single" });
    expect(decisions(single, "society-plan-shape").map((event) => event["shape"])).toEqual(["single"]);
  }, 60_000);

  it("at width 1 a chain without a reason runs as planned and no shape is recorded", async () => {
    const result = await runSociety("Find why the build fails and fix it", CANDIDATES, { societyId: "shape-width-1" },
      options({ decompositionProvider: scriptedPlanner({ mode: "society", rationale: "one cause, one fix", subtasks: CHAIN }) }));
    expect(result.planSubstituted).toBeUndefined();
    expect(result.dispatchedSubtasks.map((subtask) => subtask.objective)).toEqual(CHAIN.map((subtask) => subtask.objective));
    expect(view(result).planShape).toBeUndefined();
    expect(decisions(result, "society-plan-shape")).toEqual([]);
  }, 60_000);

  it("a fixed plan that is a chain is not judged at width 2: it runs as given", async () => {
    const result = await runSociety("Find why the build fails and fix it", CANDIDATES, { societyId: "shape-fixed" },
      options({
        maxConcurrentSubtasks: 2,
        decompositionAuthority: "fixed",
        decompositionProvider: scriptedPlanner({ mode: "society", rationale: "admitted plan", subtasks: CHAIN }),
      }));
    expect(result.planSubstituted).toBeUndefined();
    expect(result.dispatchedSubtasks.map((subtask) => subtask.objective)).toEqual(CHAIN.map((subtask) => subtask.objective));
  }, 60_000);
});

describe("a chain the planner gives without its reason", () => {
  /** Two steps: the fix needs the cause the first step finds. */
  const CHAIN_OF_TWO = CHAIN.slice(0, 2);
  const REASONLESS_CHAIN = { mode: "society", rationale: "one cause, one fix", subtasks: CHAIN_OF_TWO };

  /** Members that record each call they get and answer with the objective they were given. */
  function recordingMembers(): {
    readonly calls: readonly { readonly subtaskId: string; readonly assignee: string }[];
    readonly workerExecutor: NonNullable<SocietyRuntimeOptions["workerExecutor"]>;
  } {
    const calls: { subtaskId: string; assignee: string }[] = [];
    return {
      calls,
      workerExecutor: async (input) => {
        calls.push({ subtaskId: input.subtaskId, assignee: input.assignee });
        return `answer to: ${input.objective}`;
      },
    };
  }

  it("at width 4 with requireChainReason false it runs as a team: each step on its own member, in chain order, and the answer is theirs", async () => {
    const members = recordingMembers();
    const result = await runSociety("Find why the build fails and fix it", CANDIDATES, { societyId: "chain-default" },
      options({
        maxConcurrentSubtasks: 4,
        requireChainReason: false,
        decompositionProvider: scriptedPlanner(REASONLESS_CHAIN),
        workerExecutor: members.workerExecutor,
      }));

    // Two member calls, one per step, in chain order, each on the member the result names for that step.
    expect(members.calls.map((call) => call.subtaskId)).toEqual(["subtask-1", "subtask-2"]);
    const owners = ownersOf(result);
    expect(Object.fromEntries(members.calls.map((call) => [call.subtaskId, call.assignee]))).toEqual(owners);
    // The planner's chain ran, not the fallback lanes.
    expect(result.planSubstituted).toBeUndefined();
    expect(result.dispatchedSubtasks.map((subtask) => subtask.objective)).toEqual(CHAIN_OF_TWO.map((subtask) => subtask.objective));
    const codes = (result.decompositionDiagnostics ?? []).map((diagnostic) => diagnostic.code as string);
    expect(codes).not.toContain("chain-without-reason");
    expect(codes).not.toContain("decomposition-substituted");
    // The answer holds both members' work.
    for (const subtask of CHAIN_OF_TWO) expect(result.finalAnswer).toContain(`answer to: ${subtask.objective}`);
    // The shape is a chain, with no reason, on the result and in one decision event.
    expect(view(result).planShape).toEqual({ shape: "chain" });
    expect(view(result).planShape).not.toHaveProperty("reason");
    const events = decisions(result, "society-plan-shape");
    expect(events.map((event) => event["shape"])).toEqual(["chain"]);
    expect(events[0]).not.toHaveProperty("reason");
  }, 60_000);

  it("with requireChainReason at width 4 the same chain is a malformed plan: the fallback lanes run, and the result says why", async () => {
    const members = recordingMembers();
    const result = await runSociety("Find why the build fails and fix it", CANDIDATES, { societyId: "chain-required" },
      options({
        maxConcurrentSubtasks: 4,
        requireChainReason: true,
        decompositionProvider: scriptedPlanner(REASONLESS_CHAIN),
        workerExecutor: members.workerExecutor,
      }));

    expect(result.planSubstituted).toBe(true);
    const codes = (result.decompositionDiagnostics ?? []).map((diagnostic) => diagnostic.code as string);
    expect(codes).toContain("chain-without-reason");
    expect(codes).toContain("decomposition-substituted");
    expect(result.dispatchedSubtasks.map((subtask) => subtask.objective)).not.toContain(CHAIN_OF_TWO[0]!.objective);
    expect(members.calls.length).toBeGreaterThan(0);
    for (const subtask of CHAIN_OF_TWO) expect(result.finalAnswer ?? "").not.toContain(`answer to: ${subtask.objective}`);
    expect(view(result).planShape).toBeUndefined();
    expect(decisions(result, "society-plan-shape")).toEqual([]);
    expect(result.status).not.toBe("completed");
  }, 60_000);
});
