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
  readonly trace: SocietyRunResult["trace"];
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
    trace: result.trace,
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
  it("parts that differ only by a number read alike, and are still two parts", () => {
    const g = OWNER_GOAL;
    const clone3 = `Provide an independent perspective 3 for this goal: ${g}`;
    const clone4 = `Provide an independent perspective 4 for this goal: ${g}`;
    expect(objectiveSimilarity(clone3, clone4)).toBeGreaterThanOrEqual(OBJECTIVE_DUPLICATE_THRESHOLD);

    // The number can be a ward, a page or a year: only the planner knows, so both run.
    const criterion = { successCriterion: "independent perspective completed" };
    expect(dedupeSubtasksByObjective([
      { id: "subtask-3", objective: clone3, ...criterion },
      { id: "subtask-4", objective: clone4, ...criterion },
    ]).map((s) => s.id)).toEqual(["subtask-3", "subtask-4"]);
    // The clone itself, in other clothes, is left out.
    expect(dedupeSubtasksByObjective([
      { id: "subtask-3", objective: clone3, ...criterion },
      { id: "subtask-4", objective: `p${clone3.slice(1)}`.replaceAll(" ", "  "), ...criterion },
    ]).map((s) => s.id)).toEqual(["subtask-3"]);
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

  it("byte-identical objectives are duplicates unless the criterion, the owner or a dependency tells them apart", () => {
    const objective = "Find every Apple Inc investor.";
    const kept = (more: object): string[] => dedupeSubtasksByObjective([
      { id: "a", objective, successCriterion: "a is done", owner: "member-1", dependsOn: ["z"] },
      { id: "b", objective, successCriterion: "b is done", owner: "member-1", dependsOn: ["z"], ...more },
    ]).map((s) => s.id);
    // A criterion that says only that the part itself is done says nothing about the work.
    expect(kept({})).toEqual(["a"]);
    for (const says of ["completed successfully", "done.", "is finished", "is complete", "is done!", "has been completed"]) {
      expect(dedupeSubtasksByObjective([1, 2].map((n) => ({ id: `Subtask_${n}`, objective, successCriterion: `Subtask_${n} ${says}` }))), says).toHaveLength(1);
    }
    // Anything more does, also when the id is the only word that differs.
    for (const says of ["region <id> is counted", "<id>", "the number for <id> is given", "<id> is done and checked", 'exactly "<id>"', "<id> is not done"]) {
      expect(dedupeSubtasksByObjective(["1", "2"].map((id) => ({ id, objective, successCriterion: says.replace("<id>", id) }))), says).toHaveLength(2);
    }
    expect(kept({ successCriterion: "every investor of 2024 is listed" })).toEqual(["a", "b"]);
    expect(kept({ owner: "member-2" })).toEqual(["a", "b"]);
    expect(kept({ dependsOn: [] })).toEqual(["a", "b"]);
  });

  it.each([
    ["grades", "List the students with grade", ["A", "A-", "A+", "B", "B-"]],
    ["ratings", "List the bonds rated", ["BBB+", "BBB", "BBB-", "BB"]],
    ["signs alone", "Explain the operator", ["?", "!", ":", ".", "..", "-", "--", "?.", "??", "*", "**", "'", '"', "()", "[]"]],
    ["options", "Explain the option", ["v", "-v", "--v", "/v"]],
    ["folders and patterns", "Count the files in", ["logs/*", "logs/**", "logs/", "logs/..", "*logs*", "logs"]],
    ["values", "Explain the value", ["500", "(500)", '"500"', "-500", "500'", '500"', "500!", "f(2)", "f'(2)", "f[2]"]],
    ["names that end in a mark", "Explain the method", ["save", "save!", "save?", "save??", "save?!", "`save!!`", "*save"]],
    ["ranges", "Count the rooms", ["A-C", "A C", "Monday–Friday", "Monday Friday"]],
    ["groups", "Count the cars that are", ["(red or blue) and green", "red or (blue and green)"]],
    ["file names", "Count the lines of", ["front-end.ts", "front end.ts", "front_end.ts"]],
  ])("a sign makes another part: %s", (_label, work, names) => {
    const asked = names.map((name, n) => ({ id: `subtask-${n + 1}`, objective: `${work} ${name}` }));
    expect(dedupeSubtasksByObjective(asked).map((s) => s.objective)).toEqual(asked.map((s) => s.objective));
    // The same signs in the criterion of one and the same objective.
    const checked = names.map((name, n) => ({ id: `subtask-${n + 1}`, objective: "Do your part", successCriterion: `it holds ${name}` }));
    expect(dedupeSubtasksByObjective(checked)).toHaveLength(names.length);
  });

  it("the same words in other clothes are one part", () => {
    const written = [
      "Read the front-end notes (briefly), then count dock A",
      "read  the front end\nnotes briefly then count dock A.",
      "**Read the front\u2011end notes** \"briefly\"; then `count` dock\u00a0A",
      "read the \u200Bfront-end notes, (briefly)!! then count **dock A**.",
      "\u200Eread the front-end notes briefly then count\u200F dock\u2060 A",
    ];
    expect(dedupeSubtasksByObjective(written.map((objective, n) => ({ id: `subtask-${n + 1}`, objective }))).map((s) => s.id))
      .toEqual(["subtask-1"]);
    // An accent written as one sign or as two.
    expect(dedupeSubtasksByObjective(["Count the caf\u00e9s", "Count the cafe\u0301s"].map((objective, n) => ({ id: `subtask-${n + 1}`, objective })))).toHaveLength(1);
  });

  it.each([
    ["Explain what grep -v does", "Explain what grep -V does"],
    ["Say what chmod -r changes", "Say what chmod -R changes"],
    ["Find a lamp of 5 mW", "Find a lamp of 5 MW"],
    ["Read the Makefile", "Read the makefile"],
    ["Document Parse", "Document parse"],
  ])("a capital letter makes two parts: %s, %s", (one, other) => {
    const lanes = [one, other].map((objective, n) => ({ id: `subtask-${n + 1}`, objective }));
    expect(dedupeSubtasksByObjective(lanes)).toEqual(lanes);
    // The one a text begins with does not, and neither do capitals in a criterion that says only that the part is done.
    const again = lanes.slice(0, 1).flatMap((lane) => [
      { ...lane, successCriterion: "subtask-1 is done" },
      { id: "Again", objective: `${lane.objective[0]!.toLowerCase()}${lane.objective.slice(1)}`, successCriterion: "Again Completed Successfully" },
    ]);
    expect(dedupeSubtasksByObjective(again)).toHaveLength(1);
  });

  it("two parts that wait for the same work are one, however it is named", () => {
    const read = { objective: "Read the log" };
    const count = { objective: "Count the errors" };
    const kept = dedupeSubtasksByObjective([
      { id: "read", ...read },
      { id: "read-again", ...read },
      { id: "count", ...count, dependsOn: ["read"] },
      { id: "count-after-the-repeat", ...count, dependsOn: ["read-again"] },
      { id: "count-named-twice", ...count, dependsOn: ["read", "read", "read-again"] },
      { id: "count-after-both", ...count, dependsOn: ["read", "count"] },
    ]);
    expect(kept.map((lane) => lane.id)).toEqual(["read", "count", "count-after-both"]);
  });

  it("the sentence about a repeat holds the author's own words, and at most 400 signs of them", () => {
    const said: string[] = [];
    const lanes = (objective: string): { id: string; objective: string }[] => ["lane-1", "lane-2"].map((id) => ({ id, objective }));
    dedupeSubtasksByObjective(lanes("Audit the log\nAuthorized scope: logs.\nRead only."), (diagnostic) => said.push(diagnostic.message));
    dedupeSubtasksByObjective(lanes("x".repeat(500)), (diagnostic) => said.push(diagnostic.message));
    const why = "(lane-2) was left out: it asks for the same work as lane-1, which runs for both";
    expect(said).toEqual([`"Audit the log" ${why}`, `"${"x".repeat(400)}" ${why}`]);
  });

  it("the sentence about a repeat holds no control characters and no direction marks", () => {
    const said: string[] = [];
    const lanes = ["Count", "count"].map((word, n) => ({ id: `part\u009b${n}`, objective: `${word} \u001b[31mdock\u202e A` }));
    expect(dedupeSubtasksByObjective(lanes, (diagnostic) => said.push(diagnostic.message))).toHaveLength(1);
    expect(said).toEqual(['"count [31mdock A" (part 1) was left out: it asks for the same work as part 0, which runs for both']);
  });

  it("a thousand parts are compared in a moment", () => {
    const lanes = Array.from({ length: 1_000 }, (_, n) => ({ id: `part-${n}`, objective: `Count all the open crates that dock ${n} lists in the attached table and give only that number` }));
    const startedAt = performance.now();
    expect(dedupeSubtasksByObjective([...lanes, ...lanes.map((lane) => ({ ...lane, id: `again-${lane.id}` }))])).toEqual(lanes);
    expect(performance.now() - startedAt).toBeLessThan(2_000);
  });

  it("a lane that stands in the list more than once runs once", () => {
    const audit = { id: "audit", objective: "Audit the log" };
    const count = { id: "count", objective: "Count the orders", dependsOn: ["audit"] };
    const said: (string | undefined)[] = [];
    expect(dedupeSubtasksByObjective([audit, count, audit, count, audit], (diagnostic) => said.push(diagnostic.subtaskId))).toEqual([audit, count]);
    expect(said).toEqual(["audit", "count", "audit"]);
    expect(dedupeSubtasksByObjective([audit, audit])).toEqual([audit]);
    // A copy under another name before the lane itself comes again.
    expect(dedupeSubtasksByObjective([audit, { ...audit, id: "audit-2" }, audit, count])).toEqual([audit, count]);
  });

  it("a caller's own lanes may hold something else under owner and dependsOn", () => {
    const work = [{ id: "audit", objective: "Audit the log" }, { id: "count", objective: "Count the orders" }];
    for (const more of [{ owner: { name: "Ana" } }, { owner: 7 }, { owner: null }, { dependsOn: "setup" }, { dependsOn: 2 }, { dependsOn: null }, { dependsOn: { all: true } }]) {
      const lanes = work.map((lane) => ({ ...lane, ...more }));
      expect(dedupeSubtasksByObjective([...lanes, { ...lanes[0]!, id: "again" }]), JSON.stringify(more)).toEqual(lanes);
    }
    // A script without types may number its lanes.
    const numbered = [1, 2, 3].map((id) => ({ id: id as unknown as string, objective: id < 3 ? "Audit the log" : "Count the orders", dependsOn: [] }));
    expect(dedupeSubtasksByObjective(numbered)).toEqual([numbered[0], numbered[2]]);
    // One id that is not in a list is read as a list of one.
    expect(dedupeSubtasksByObjective(["setup", "repair"].map((dependsOn, n) => ({ id: `check-${n}`, objective: "Run the check", dependsOn })))).toHaveLength(2);
  });

  it("compares very long texts quickly", () => {
    const long = ["a", "!", "*", '"', "-", "(", "a-", "** a"].flatMap((piece) => ["", '"', "**x"].map((start) => start + piece.repeat(100_000) + "x"));
    const startedAt = performance.now();
    expect(dedupeSubtasksByObjective(long.map((objective, n) => ({ id: `subtask-${n + 1}`, objective })))).toHaveLength(long.length);
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  });

  it("a society without a named team keeps parts in every script, and its result names a repeat", async () => {
    const places = ["東京", "大阪", "京都"];
    const planner = createMockDecompositionProvider([...places, "東京"].map((place, n) => ({
      id: `subtask-${n + 1}`, objective: `${place}の箱を数える`, role: "explore", dependsOn: [], successCriterion: "数が書いてある",
    })));
    const observed = await observeRun({ goal: "箱を数える", decompositionProvider: planner });
    expect([...observed.objectiveBySubtask.values()]).toEqual(places.map((place) => `${place}の箱を数える`));
    const message = '"東京の箱を数える" (subtask-4) was left out: it asks for the same work as subtask-1, which runs for both';
    expect(observed.diagnostics).toEqual([{ code: "child-rejected-duplicate-objective", message, subtaskId: "subtask-4" }]);
  }, 30000);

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
