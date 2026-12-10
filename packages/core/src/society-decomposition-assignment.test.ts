/**
 * society-decomposition-assignment.test.ts
 *
 * RED-FIRST regression proof for the three root causes behind the owner's real
 * run ("create vc list of all Apple inc investors" → near-identical subtasks,
 * failed members, no useful result). Every test in this file FAILS on the code
 * as it stood before the fix.
 *
 * R1 — the non-society fallback synthesized N lanes that each embedded the WHOLE
 *      parent goal verbatim, with a CONSTANT successCriterion, lanes 3+ being
 *      literal clones distinguished only by an integer.
 *      (society-runtime.ts:1669-1694 before the fix)
 * R2 — the runtime advertised "manager, researcher, implementer, critic" while the
 *      parser validated "explore|implement|test|fix|package|review". The sets were
 *      DISJOINT, so ONE unmatched role silently downgraded the WHOLE plan to
 *      {mode:"single"} — which then fell into R1.
 *      (society-runtime.ts:1643 vs tb-task-decomposition.ts:255-257/302/310-312)
 * R3 — contract-net bids were `cost = memberIndex + 1`, so members[0] won EVERY
 *      subtask of EVERY task and the rest of the roster never received work.
 *      (society-runtime.ts:1766-1786 before the fix)
 *
 * Zero spend: fixture providers only, no live model.
 */

import { describe, it, expect } from "vitest";
import {
  decomposeTbTask,
  normalizeSubtaskRole,
  subtaskRoleAffinity,
  objectiveSimilarity,
  dedupeSubtasksByObjective,
  OBJECTIVE_DUPLICATE_THRESHOLD,
  SUBTASK_ROLES,
} from "./tb-task-decomposition.js";
import type { DecompositionDiagnostic } from "./tb-task-decomposition.js";
import {
  runSociety,
  selectBid,
  createMockDecompositionProvider,
  createRecordedWorkerProvider,
} from "./society-runtime.js";
import type { SocietyBid, SocietyCandidate, SocietyMemberEvent } from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";
import type { ModelProvider, ModelResponse } from "./types.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** The owner's real prompt. */
const OWNER_GOAL = "create vc list of all Apple inc investors";

/** The roster the runtime actually forms — the vocabulary it advertises. */
const ROSTER_ROLES = ["manager", "researcher", "implementer", "critic"] as const;

const FOUR_CANDIDATES: readonly SocietyCandidate[] = [
  { id: "agent-alpha", name: "Alpha", capabilities: "manage integrate assemble deliver" },
  { id: "agent-beta", name: "Beta", capabilities: "research gather information explore sources" },
  { id: "agent-gamma", name: "Gamma", capabilities: "implement write build compile" },
  { id: "agent-delta", name: "Delta", capabilities: "critic review verify audit validate" },
];

const FOUR_ROLES = ROSTER_ROLES.map((name) => ({
  name,
  description: `${name} role for the delegated society`,
  required: true,
}));

/** A model provider that returns one fixed text body, whatever it is asked. */
function fixtureModel(body: string): ModelProvider {
  return {
    id: "fixture-decomposition-model",
    supports: ["text"] as const,
    async generate(): Promise<ModelResponse> {
      return { content: body };
    },
  };
}

/** A worker provider that always answers, for any subtask id. */
const ANY_SUBTASK_WORKER = createRecordedWorkerProvider([]);

const TERMINATION = {
  maxRounds: 12,
  maxMessages: 200,
  maxWallClockMs: 60_000,
  maxStallRounds: 4,
} as const;

interface ObservedRun {
  /** subtaskId → assignee memberId */
  readonly assigneeBySubtask: Map<string, string>;
  /** subtaskId → objective as dispatched */
  readonly objectiveBySubtask: Map<string, string>;
  /** subtaskId → successCriterion as dispatched */
  readonly criterionBySubtask: Map<string, string>;
  readonly diagnostics: readonly DecompositionDiagnostic[];
}

/**
 * Run a society and capture what each member was ACTUALLY told to do.
 * `member.assigned` gives assignee+objective; the worker executor gives the
 * success criterion from the dispatched subtask contract.
 */
async function observeRun(options: {
  readonly goal: string;
  readonly decompositionProvider?: ModelProvider;
  readonly minimumSubtasks?: number;
}): Promise<ObservedRun> {
  const assigneeBySubtask = new Map<string, string>();
  const objectiveBySubtask = new Map<string, string>();
  const criterionBySubtask = new Map<string, string>();

  const result = await runSociety(
    options.goal,
    FOUR_CANDIDATES,
    { societyId: "decomp-assignment-test", tenantId: "test-tenant" },
    {
      roles: FOUR_ROLES,
      emergenceProvider: createMockEmergenceProvider(),
      ...(options.decompositionProvider !== undefined
        ? { decompositionProvider: options.decompositionProvider }
        : {}),
      workerProvider: ANY_SUBTASK_WORKER,
      assignmentPolicy: "contract-net",
      maxPeerRounds: 0,
      ...(options.minimumSubtasks !== undefined ? { minimumSubtasks: options.minimumSubtasks } : {}),
      termination: TERMINATION,
      onMemberEvent(event: SocietyMemberEvent) {
        if (event.kind === "member.assigned") {
          assigneeBySubtask.set(event.subtaskId, event.memberId);
          objectiveBySubtask.set(event.subtaskId, event.objective);
        }
      },
      workerExecutor: async (input) => {
        criterionBySubtask.set(input.subtaskId, input.context.subtask.successCriterion);
        return `artifact for ${input.subtaskId}`;
      },
    }
  );

  return {
    assigneeBySubtask,
    objectiveBySubtask,
    criterionBySubtask,
    diagnostics: result.decompositionDiagnostics ?? [],
  };
}

/** Content words of the goal, minus stopwords — used to check criteria are task-derived. */
function goalContentTokens(goal: string): string[] {
  const STOP = new Set(["a", "an", "the", "of", "all", "for", "to", "and", "this", "goal"]);
  return goal
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((t) => t.length > 1 && !STOP.has(t));
}

// ---------------------------------------------------------------------------
// R2 — role vocabulary: ONE source of truth, never a silent whole-plan discard
// ---------------------------------------------------------------------------

describe("R2 — advertised roles and validated roles are the same set", () => {
  it("every role the runtime advertises to the planner normalizes to a canonical role", () => {
    // These are the four roles the society roster advertises. Before the fix
    // NONE of them were accepted by the validator ("implementer" !== "implement").
    for (const role of ROSTER_ROLES) {
      const normalized = normalizeSubtaskRole(role);
      expect(normalized, `roster role "${role}" must map into the validated vocabulary`).toBeDefined();
      expect(SUBTASK_ROLES).toContain(normalized!);
    }
  });

  it("canonical roles are their own normal form", () => {
    for (const role of SUBTASK_ROLES) {
      expect(normalizeSubtaskRole(role)).toBe(role);
    }
  });

  it("a plan written in the ADVERTISED vocabulary is accepted, not silently discarded", async () => {
    // This is the exact payload shape the live planner returns when told the
    // available roles are manager/researcher/implementer/critic.
    const body = JSON.stringify({
      mode: "society",
      rationale: "vc-list research needs sourcing, drafting and an independent check",
      subtasks: [
        {
          id: "subtask-1",
          objective: "Identify every institutional and venture holder of Apple Inc from filings.",
          role: "researcher",
          dependsOn: [],
          successCriterion: "Holder list extracted from at least two filings.",
        },
        {
          id: "subtask-2",
          objective: "Draft the investor table with stake size and source URL per row.",
          role: "implementer",
          dependsOn: ["subtask-1"],
          successCriterion: "Table drafted with a source per row.",
        },
        {
          id: "subtask-3",
          objective: "Challenge the table for stale filings, duplicates and missing holders.",
          role: "critic",
          dependsOn: ["subtask-2"],
          successCriterion: "Every disputed row is resolved or flagged.",
        },
      ],
    });

    const result = await decomposeTbTask({
      taskInstruction: `Society goal: ${OWNER_GOAL}`,
      preferDecomposition: true,
      model: fixtureModel(body),
    });

    // BEFORE THE FIX: {mode:"single"} — the whole plan thrown away, no log.
    expect(result.mode).toBe("society");
    if (result.mode !== "society") return;
    expect(result.subtasks.map((s) => s.role)).toEqual(["explore", "implement", "review"]);
    expect(result.subtasks.map((s) => s.id)).toEqual(["subtask-1", "subtask-2", "subtask-3"]);
  });

  it("an unmappable role rejects ONLY that child, with a logged reason", async () => {
    const diagnostics: DecompositionDiagnostic[] = [];
    const body = JSON.stringify({
      mode: "society",
      rationale: "mixed plan",
      subtasks: [
        {
          id: "subtask-1",
          objective: "Collect Apple Inc 13F filings for the last four quarters.",
          role: "researcher",
          dependsOn: [],
          successCriterion: "Four quarters of filings collected.",
        },
        {
          id: "subtask-2",
          objective: "Consult the oracle about market vibes.",
          role: "sorcerer",
          dependsOn: [],
          successCriterion: "Vibes consulted.",
        },
        {
          id: "subtask-3",
          objective: "Publish the consolidated investor table as the final answer.",
          role: "package",
          dependsOn: ["subtask-2"],
          successCriterion: "Final table published.",
        },
      ],
    });

    const result = await decomposeTbTask({
      taskInstruction: `Society goal: ${OWNER_GOAL}`,
      preferDecomposition: true,
      model: fixtureModel(body),
      onDiagnostic: (d) => diagnostics.push(d),
    });

    // BEFORE THE FIX: the single bad role collapsed the whole thing to "single".
    expect(result.mode).toBe("society");
    if (result.mode !== "society") return;
    expect(result.subtasks.map((s) => s.id)).toEqual(["subtask-1", "subtask-3"]);

    // The rejection is LOGGED, never silent.
    const rejection = diagnostics.find((d) => d.code === "child-rejected-unknown-role");
    expect(rejection).toBeDefined();
    expect(rejection!.subtaskId).toBe("subtask-2");
    expect(rejection!.message).toContain("sorcerer");

    // A dependency on the rejected child is dropped, also logged — not fail-closed.
    expect(result.subtasks.find((s) => s.id === "subtask-3")!.dependsOn).toEqual([]);
    expect(diagnostics.some((d) => d.code === "dependency-dropped")).toBe(true);
  });

  it("a dependency on an id that was never in the plan still fails closed", async () => {
    const body = JSON.stringify({
      mode: "society",
      rationale: "broken graph",
      subtasks: [
        { id: "subtask-1", objective: "Collect filings.", role: "researcher", dependsOn: [], successCriterion: "done" },
        { id: "subtask-2", objective: "Draft the table.", role: "implementer", dependsOn: ["subtask-99"], successCriterion: "done" },
      ],
    });
    const result = await decomposeTbTask({
      taskInstruction: `Society goal: ${OWNER_GOAL}`,
      preferDecomposition: true,
      model: fixtureModel(body),
    });
    expect(result.mode).toBe("single");
  });
});

// ---------------------------------------------------------------------------
// R1 — the fallback must not emit near-identical lanes
// ---------------------------------------------------------------------------

describe("R1 — fallback lanes are materially different or there is only one", () => {
  it("objectiveSimilarity catches the clone shape the old fallback produced", () => {
    const g = OWNER_GOAL;
    const clone3 = `Provide an independent perspective 3 for this goal: ${g}`;
    const clone4 = `Provide an independent perspective 4 for this goal: ${g}`;
    expect(objectiveSimilarity(clone3, clone4)).toBeGreaterThanOrEqual(OBJECTIVE_DUPLICATE_THRESHOLD);

    // The old clones also shared one CONSTANT criterion — nothing distinguished them.
    const deduped = dedupeSubtasksByObjective([
      { id: "subtask-3", objective: clone3, successCriterion: "independent perspective completed" },
      { id: "subtask-4", objective: clone4, successCriterion: "independent perspective completed" },
    ]);
    expect(deduped.map((s) => s.id)).toEqual(["subtask-3"]);
  });

  it("the dedupe guard does NOT drop lanes that only share boilerplate", () => {
    // Real fan-out lanes carry identical scope/policy boilerplate, so their
    // objectives overlap heavily — but each has its own falsifiable criterion.
    const boilerplate = "\nAuthorized scope: scope.\nShared-workspace mutation lane: execute serially and do not change resources outside the authorized scope.";
    const lanes = [
      { id: "lane-1", objective: `Complete bounded lane 1 for build auth module${boilerplate}`, successCriterion: 'tool output contains exactly "lane-1-evidence"' },
      { id: "lane-2", objective: `Complete bounded lane 2 for build auth module${boilerplate}`, successCriterion: 'tool output contains exactly "lane-2-evidence"' },
    ];
    expect(objectiveSimilarity(lanes[0]!.objective, lanes[1]!.objective)).toBeGreaterThanOrEqual(OBJECTIVE_DUPLICATE_THRESHOLD);
    expect(dedupeSubtasksByObjective(lanes).map((s) => s.id)).toEqual(["lane-1", "lane-2"]);
  });

  it("byte-identical objectives are always duplicates, whatever the criterion says", () => {
    const kept = dedupeSubtasksByObjective([
      { id: "a", objective: "Find every Apple Inc investor.", successCriterion: "criterion one" },
      { id: "b", objective: "Find every Apple Inc investor.", successCriterion: "a completely different criterion" },
    ]);
    expect(kept.map((s) => s.id)).toEqual(["a"]);
  });

  it("no-decomposition-model run: lanes differ from each other AND criteria come from the task", async () => {
    const observed = await observeRun({ goal: OWNER_GOAL, minimumSubtasks: 3 });

    const objectives = [...observed.objectiveBySubtask.values()];
    expect(objectives.length).toBeGreaterThan(1);

    // (a) materially different from each other
    for (let i = 0; i < objectives.length; i++) {
      for (let j = i + 1; j < objectives.length; j++) {
        expect(
          objectiveSimilarity(objectives[i]!, objectives[j]!),
          `lanes ${i} and ${j} are near-identical`
        ).toBeLessThan(OBJECTIVE_DUPLICATE_THRESHOLD);
      }
    }

    // (b) no lane is a verbatim copy of the parent goal, and each lane says
    //     something of its own once the goal text is removed.
    const remainders = new Set<string>();
    for (const objective of objectives) {
      expect(objective.trim()).not.toBe(OWNER_GOAL);
      const remainder = objective.toLowerCase().split(OWNER_GOAL.toLowerCase()).join(" ").replace(/\s+/g, " ").trim();
      expect(remainder.split(" ").length).toBeGreaterThan(5);
      remainders.add(remainder);
    }
    expect(remainders.size).toBe(objectives.length);

    // (c) BEFORE THE FIX every criterion was a constant string ("recommendation
    //     supported by concrete evidence") that fits every task equally.
    const tokens = goalContentTokens(OWNER_GOAL);
    const criteria = [...observed.criterionBySubtask.values()];
    expect(criteria.length).toBeGreaterThan(1);
    for (const criterion of criteria) {
      const lower = criterion.toLowerCase();
      expect(
        tokens.some((t) => lower.includes(t)),
        `successCriterion is not derived from the task: ${criterion}`
      ).toBe(true);
    }
  }, 30000);

  it("asked for more lanes than it has distinct work, the fallback collapses instead of cloning", async () => {
    const observed = await observeRun({ goal: OWNER_GOAL, minimumSubtasks: 6 });

    const objectives = [...observed.objectiveBySubtask.values()];
    // BEFORE THE FIX: 6 lanes, four of them "Provide an independent perspective N".
    expect(objectives.length).toBeLessThanOrEqual(3);
    expect(new Set(objectives).size).toBe(objectives.length);
    expect(observed.diagnostics.some((d) => d.code === "fallback-lanes-collapsed")).toBe(true);
  }, 30000);
});

// ---------------------------------------------------------------------------
// R3 — bids reflect fitness, work spreads across the roster
// ---------------------------------------------------------------------------

describe("R3 — contract-net awards by fitness, not array position", () => {
  it("subtaskRoleAffinity relates the roster vocabulary to the subtask vocabulary", () => {
    expect(subtaskRoleAffinity("explore", "researcher")).toBe(1);
    expect(subtaskRoleAffinity("implement", "implementer")).toBe(1);
    expect(subtaskRoleAffinity("review", "critic")).toBe(1);
    expect(subtaskRoleAffinity("explore", "critic")).toBe(0);
  });

  it("selectBid tie-break spreads work: the least-loaded equal bidder wins", () => {
    const bids: readonly SocietyBid[] = [
      { agentId: "agent-alpha", cost: 1, confidence: 0.5, subtaskId: "subtask-1" },
      { agentId: "agent-beta", cost: 1, confidence: 0.5, subtaskId: "subtask-1" },
    ];
    // No load information → unchanged behavior (first wins).
    expect(selectBid(bids).agentId).toBe("agent-alpha");
    // Alpha already holds work → beta wins the exact tie.
    // BEFORE THE FIX selectBid took no load argument and alpha won forever.
    const awardedLoad = new Map([["agent-alpha", 2], ["agent-beta", 0]]);
    expect(selectBid(bids, { awardedLoad }).agentId).toBe("agent-beta");
  });

  it("a multi-lane run distributes work across more than one member", async () => {
    const observed = await observeRun({ goal: OWNER_GOAL, minimumSubtasks: 3 });
    const assignees = new Set(observed.assigneeBySubtask.values());
    // BEFORE THE FIX: cost = memberIndex + 1 → members[0] owned all three.
    expect(observed.assigneeBySubtask.size).toBeGreaterThan(1);
    expect(assignees.size).toBeGreaterThan(1);
  }, 30000);
});

// ---------------------------------------------------------------------------
// END-TO-END, fixture provider only: the owner's actual prompt
// ---------------------------------------------------------------------------

describe("end-to-end (fixture provider): 'create vc list of all Apple inc investors'", () => {
  it("produces distinct lanes, none a copy of the parent goal, spread over the roster", async () => {
    // The planner answers in the vocabulary the runtime ADVERTISES. Before the
    // fix this whole plan was discarded (R2) and replaced by clones (R1) that
    // all went to members[0] (R3).
    const planner = createMockDecompositionProvider([
      {
        id: "subtask-1",
        objective: "Pull Apple Inc 13F/13G filings and extract every institutional and venture holder with stake size.",
        role: "researcher",
        dependsOn: [],
        successCriterion: "Holders extracted from filings, each with a stake figure and a source URL.",
      },
      {
        id: "subtask-2",
        objective: "Assemble the extracted holders into one investor table sorted by stake, deduplicated by legal entity.",
        role: "implementer",
        dependsOn: ["subtask-1"],
        successCriterion: "One table, sorted by stake, no duplicate legal entities.",
      },
      {
        id: "subtask-3",
        objective: "Challenge the table for stale quarters, missing venture holders and misattributed entities.",
        role: "critic",
        dependsOn: ["subtask-2"],
        successCriterion: "Each disputed Apple holder row is resolved or explicitly flagged.",
      },
    ]);

    const observed = await observeRun({ goal: OWNER_GOAL, decompositionProvider: planner });

    const objectives = [...observed.objectiveBySubtask.values()];

    // The plan SURVIVED (R2). Three lanes, not a single-agent downgrade.
    expect(objectives.length).toBe(3);

    // (a) materially different from each other
    for (let i = 0; i < objectives.length; i++) {
      for (let j = i + 1; j < objectives.length; j++) {
        expect(objectiveSimilarity(objectives[i]!, objectives[j]!)).toBeLessThan(OBJECTIVE_DUPLICATE_THRESHOLD);
      }
    }

    // (b) not verbatim copies of the parent goal
    for (const objective of objectives) {
      expect(objective.trim()).not.toBe(OWNER_GOAL);
      expect(objective.toLowerCase()).not.toContain(OWNER_GOAL.toLowerCase());
    }

    // (c) work distributed across more than one member
    const assignees = new Set(observed.assigneeBySubtask.values());
    expect(assignees.size).toBeGreaterThan(1);
  }, 30000);
});
