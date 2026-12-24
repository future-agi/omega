/**
 * tb-task-decomposition.test.ts
 *
 * Falsifiable tests using an injected FAKE model (no spend).
 *
 * Test matrix:
 * (1) Multi-step task → mode:"society", correct dependsOn ordering + roles
 * (2) Simple atomic task → mode:"single" (negative — wise, no over-decomposition)
 * (3) Dispatch plan respects dependencies (wave ordering via orchestration plan)
 * (4) Model abstain/error → mode:"single" fail-closed (negative)
 * (5) Determinism: same fake → same decomposition + plan (same fingerprint)
 */

import { describe, expect, it } from "vitest";
import {
  decomposeTbTask,
  planSocietyDispatch,
  OMEGA_TB_TASK_DECOMPOSITION_PROTOCOL,
  type TbTaskDecomposition,
  type TbTaskDecompositionSociety,
  type OrderedSubtask,
  type DecompositionDiagnostic,
} from "./tb-task-decomposition.js";
import { rowsWithOwnIds } from "./planned-row-ids.js";
import type { ModelProvider, ModelRequest, ModelResponse } from "./types.js";

// ---------------------------------------------------------------------------
// Test helpers: deterministic fake model providers
// ---------------------------------------------------------------------------

/** A fake model that always returns the given text response. */
function makeFakeModel(responseText: string, id = "fake-model"): ModelProvider {
  return {
    id,
    supports: ["text"],
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      return { content: responseText };
    },
  };
}

/** A fake model that always throws (simulates network/provider error). */
function makeErrorModel(message = "provider error"): ModelProvider {
  return {
    id: "error-model",
    supports: ["text"],
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      throw new Error(message);
    },
  };
}

/** A fake model that returns empty string (abstain). */
function makeAbstainModel(): ModelProvider {
  return {
    id: "abstain-model",
    supports: ["text"],
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      return { content: "" };
    },
  };
}

/** A fake model that returns non-JSON garbage. */
function makeGarbageModel(): ModelProvider {
  return {
    id: "garbage-model",
    supports: ["text"],
    async generate(_request: ModelRequest): Promise<ModelResponse> {
      return { content: "I cannot help with that request." };
    },
  };
}

// The canonical multi-step society response used across tests for determinism.
const MULTI_STEP_SOCIETY_RESPONSE = JSON.stringify({
  mode: "society",
  rationale: "The task requires exploration, implementation, and testing across multiple files.",
  subtasks: [
    {
      id: "subtask-1",
      objective: "Explore the project structure, read relevant files, and identify entry points.",
      role: "explore",
      dependsOn: [],
      successCriterion: "Project layout understood and key files identified.",
    },
    {
      id: "subtask-2",
      objective: "Implement the requested feature in the identified source files.",
      role: "implement",
      dependsOn: ["subtask-1"],
      successCriterion: "Feature code written and syntactically correct.",
    },
    {
      id: "subtask-3",
      objective: "Write and run tests to verify the feature works correctly.",
      role: "test",
      dependsOn: ["subtask-2"],
      successCriterion: "All tests pass with exit code 0.",
    },
    {
      id: "subtask-4",
      objective: "Package the final deliverable and write the output file.",
      role: "package",
      dependsOn: ["subtask-3"],
      successCriterion: "Output file present and well-formed.",
    },
  ],
});

// ---------------------------------------------------------------------------
// Test (1): Multi-step task decomposes with correct ordering + roles
// ---------------------------------------------------------------------------

describe("decomposeTbTask — multi-step task", () => {
  it("returns mode:society with ordered subtasks when given a genuine multi-step instruction", async () => {
    const instruction =
      "Build a CLI tool that reads a JSON config file, validate it, then run the tests, and finally package the binary.";

    const model = makeFakeModel(MULTI_STEP_SOCIETY_RESPONSE);
    const result = await decomposeTbTask({ taskInstruction: instruction, model });

    expect(result.mode).toBe("society");
    const society = result as TbTaskDecompositionSociety;
    expect(society.subtasks.length).toBe(4);

    // Roles match
    const roles = society.subtasks.map((s) => s.role);
    expect(roles).toEqual(["explore", "implement", "test", "package"]);

    // IDs are correct
    const ids = society.subtasks.map((s) => s.id);
    expect(ids).toEqual(["subtask-1", "subtask-2", "subtask-3", "subtask-4"]);

    // Dependency ordering: each subtask depends on the one before it
    expect(society.subtasks[0]!.dependsOn).toEqual([]);
    expect(society.subtasks[1]!.dependsOn).toEqual(["subtask-1"]);
    expect(society.subtasks[2]!.dependsOn).toEqual(["subtask-2"]);
    expect(society.subtasks[3]!.dependsOn).toEqual(["subtask-3"]);

    // Rationale is present
    expect(typeof society.rationale).toBe("string");
    expect(society.rationale.length).toBeGreaterThan(0);

    // Each subtask has a success criterion
    for (const subtask of society.subtasks) {
      expect(typeof subtask.successCriterion).toBe("string");
      expect(subtask.successCriterion.length).toBeGreaterThan(0);
    }
  });

  it("respects explicit complexity signals to trigger decomposition", async () => {
    // A relatively short instruction that alone might look atomic but has complexity signals.
    const instruction = "Create a web server and run integration tests.";
    const model = makeFakeModel(MULTI_STEP_SOCIETY_RESPONSE);

    // Without signals: short dual-verb, might or might not trigger heuristic.
    // With multi-step signal: must call model + get society.
    const result = await decomposeTbTask({
      taskInstruction: instruction,
      complexitySignals: ["multi-step", "pipeline"],
      model,
    });

    // The model returns society regardless, so result must be society.
    expect(result.mode).toBe("society");
  });
});

// ---------------------------------------------------------------------------
// Test (2): Simple atomic task → mode:"single" (negative / no over-decomposition)
// ---------------------------------------------------------------------------

describe("decomposeTbTask — simple atomic task", () => {
  it("returns mode:single for a clearly atomic one-objective task", async () => {
    const instruction = "Print the current working directory.";

    // Even if model were called and returned society, the heuristic short-circuits.
    // But we provide a model that would return single to ensure consistency.
    const model = makeFakeModel(JSON.stringify({ mode: "single" }));
    const result = await decomposeTbTask({ taskInstruction: instruction, model });

    expect(result.mode).toBe("single");
  });

  it("does not decompose a simple file read task", async () => {
    const instruction = "Read the contents of config.json and print it.";
    const model = makeFakeModel(JSON.stringify({ mode: "single" }));
    const result = await decomposeTbTask({ taskInstruction: instruction, model });

    expect(result.mode).toBe("single");
  });

  it("stays single even when model returns single for a borderline instruction", async () => {
    const instruction = "List all .ts files in the src directory.";
    const model = makeFakeModel(JSON.stringify({ mode: "single" }));
    const result = await decomposeTbTask({ taskInstruction: instruction, model });

    expect(result.mode).toBe("single");
  });

  it("does not decompose when no model is provided (no model = fail-closed = single)", async () => {
    // A multi-step sounding task but no model injected → must default to single.
    const instruction =
      "Build the project, run all tests, fix failures, and generate the coverage report.";
    const result = await decomposeTbTask({ taskInstruction: instruction });

    expect(result.mode).toBe("single");
  });
});

// ---------------------------------------------------------------------------
// Test (3): Dispatch plan respects dependencies
// ---------------------------------------------------------------------------

describe("planSocietyDispatch — dependency ordering", () => {
  it("produces execution waves that respect the dependsOn graph", async () => {
    const model = makeFakeModel(MULTI_STEP_SOCIETY_RESPONSE);
    const instruction =
      "Build X, write tests, make them pass, then package the result.";

    const decomposition = await decomposeTbTask({ taskInstruction: instruction, model });
    expect(decomposition.mode).toBe("society");

    const society = decomposition as TbTaskDecompositionSociety;
    const dispatchPlan = planSocietyDispatch(society);

    expect(dispatchPlan.protocol).toBe(OMEGA_TB_TASK_DECOMPOSITION_PROTOCOL);
    expect(dispatchPlan.decomposition).toBe(society);

    // Waves: the chain subtask-1 → subtask-2 → subtask-3 → subtask-4 means 4 waves.
    const { waves } = dispatchPlan;
    expect(waves.length).toBe(4);
    expect(waves[0]).toEqual(["subtask-1"]);
    expect(waves[1]).toEqual(["subtask-2"]);
    expect(waves[2]).toEqual(["subtask-3"]);
    expect(waves[3]).toEqual(["subtask-4"]);

    // Orchestration plan is populated and structurally sound.
    const { orchestrationPlan } = dispatchPlan;
    expect(orchestrationPlan.protocol).toBe("omega-agent-orchestration-plan/v0");
    expect(orchestrationPlan.workItems.length).toBe(4);
    expect(orchestrationPlan.tasks.length).toBe(4);
    expect(orchestrationPlan.commitments.length).toBe(4);

    // Each work item's dependsOn in the plan matches the subtask's dependsOn.
    for (const subtask of society.subtasks) {
      const workItem = orchestrationPlan.workItems.find((wi) => wi.id === subtask.id);
      expect(workItem).toBeDefined();
      // dependsOn in orchestration work item is a sorted string array (unique-strings sorts).
      expect([...workItem!.dependsOn].sort()).toEqual([...subtask.dependsOn].sort());
    }
  });

  it("produces parallel waves when subtasks have no inter-dependencies", () => {
    // Fan-out: 3 independent subtasks, then a combiner.
    const parallelSociety: TbTaskDecompositionSociety = {
      mode: "society",
      rationale: "Parallel exploration of three independent modules.",
      subtasks: [
        {
          id: "subtask-1",
          objective: "Explore module A.",
          role: "explore",
          dependsOn: [],
          successCriterion: "Module A explored.",
        },
        {
          id: "subtask-2",
          objective: "Explore module B.",
          role: "explore",
          dependsOn: [],
          successCriterion: "Module B explored.",
        },
        {
          id: "subtask-3",
          objective: "Explore module C.",
          role: "explore",
          dependsOn: [],
          successCriterion: "Module C explored.",
        },
        {
          id: "subtask-4",
          objective: "Implement the unified interface.",
          role: "implement",
          dependsOn: ["subtask-1", "subtask-2", "subtask-3"],
          successCriterion: "Interface implementation complete.",
        },
      ],
    };

    const dispatchPlan = planSocietyDispatch(parallelSociety);

    // Wave 0: subtasks 1, 2, 3 (all independent).
    // Wave 1: subtask 4 (waits for all three).
    expect(dispatchPlan.waves.length).toBe(2);
    expect([...dispatchPlan.waves[0]!].sort()).toEqual(["subtask-1", "subtask-2", "subtask-3"]);
    expect(dispatchPlan.waves[1]).toEqual(["subtask-4"]);
  });
});

// ---------------------------------------------------------------------------
// Test (4): Model abstain/error → fail-closed (mode:"single")
// ---------------------------------------------------------------------------

describe("decomposeTbTask — fail-closed on model errors", () => {
  const MULTI_STEP_INSTRUCTION =
    "Build a Python package, write unit tests, make them all pass, then publish to PyPI.";

  it("returns mode:single when model throws (network/provider error)", async () => {
    const result = await decomposeTbTask({
      taskInstruction: MULTI_STEP_INSTRUCTION,
      model: makeErrorModel("connection refused"),
    });
    expect(result.mode).toBe("single");
  });

  it("returns mode:single when model returns empty string (abstain)", async () => {
    const result = await decomposeTbTask({
      taskInstruction: MULTI_STEP_INSTRUCTION,
      model: makeAbstainModel(),
    });
    expect(result.mode).toBe("single");
  });

  it("returns mode:single when model returns non-JSON garbage", async () => {
    const result = await decomposeTbTask({
      taskInstruction: MULTI_STEP_INSTRUCTION,
      model: makeGarbageModel(),
    });
    expect(result.mode).toBe("single");
  });

  it("returns mode:single when model returns invalid subtask references (dependency points to unknown id)", async () => {
    const badResponse = JSON.stringify({
      mode: "society",
      rationale: "Multi-step task.",
      subtasks: [
        {
          id: "subtask-1",
          objective: "Step 1.",
          role: "explore",
          dependsOn: [],
          successCriterion: "Done.",
        },
        {
          id: "subtask-2",
          objective: "Step 2.",
          role: "implement",
          dependsOn: ["subtask-99"], // unknown id → invalid
          successCriterion: "Done.",
        },
      ],
    });

    const result = await decomposeTbTask({
      taskInstruction: MULTI_STEP_INSTRUCTION,
      model: makeFakeModel(badResponse),
    });
    expect(result.mode).toBe("single");
  });

  it("returns mode:single when society has only 1 subtask (no benefit from decomposition)", async () => {
    const singleSubtaskResponse = JSON.stringify({
      mode: "society",
      rationale: "Just one thing to do.",
      subtasks: [
        {
          id: "subtask-1",
          objective: "Do the thing.",
          role: "implement",
          dependsOn: [],
          successCriterion: "Thing done.",
        },
      ],
    });

    const result = await decomposeTbTask({
      taskInstruction: MULTI_STEP_INSTRUCTION,
      model: makeFakeModel(singleSubtaskResponse),
    });
    // 1 subtask → no benefit → treated as single
    expect(result.mode).toBe("single");
  });

  it("says why a one-subtask plan is not a society: a society plan needs 2 or more", async () => {
    const plan = (subtasks: readonly { id: string; objective: string }[]) => JSON.stringify({
      mode: "society",
      subtasks: subtasks.map(({ id, objective }) => ({ id, objective, role: "explore", dependsOn: [], successCriterion: `${id} done` })),
    });
    const run = async (response: string) => {
      const diagnostics: DecompositionDiagnostic[] = [];
      const result = await decomposeTbTask({
        taskInstruction: MULTI_STEP_INSTRUCTION,
        preferDecomposition: true,
        model: makeFakeModel(response),
        onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
      });
      return { result, diagnostics };
    };

    const given = await run(plan([{ id: "q", objective: "What is the capital of Australia?" }]));
    expect(given.result.mode).toBe("single");
    expect(given.diagnostics).toEqual([
      { code: "plan-too-small", message: "plan had 1 subtask (q); a society plan needs 2 or more", subtaskId: "q" },
    ]);

    // A plan that shrank to one subtask says so too, after the rejection that shrank it.
    const shrunk = await run(plan([
      { id: "a", objective: "Audit the release log" },
      { id: "b", objective: "Audit the release log" },
    ]));
    expect(shrunk.result.mode).toBe("single");
    expect(shrunk.diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["child-rejected-duplicate-objective", "plan-too-small"]);
    expect(shrunk.diagnostics[1]!.message).toBe("plan had 1 subtask (a) after 1 was rejected; a society plan needs 2 or more");

    // Two subtasks are a society, and nothing is said.
    const two = await run(plan([
      { id: "q", objective: "What is the capital of Australia?" },
      { id: "r", objective: "Check the answer against an atlas" },
    ]));
    expect(two.result.mode).toBe("society");
    expect(two.diagnostics).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Test (5): Determinism — same fake model → same decomposition + plan
// ---------------------------------------------------------------------------

describe("decomposeTbTask + planSocietyDispatch — determinism", () => {
  it("produces identical decompositions for the same input and fake model", async () => {
    const instruction =
      "Build X, write tests, make them pass, then package the result.";
    const model = makeFakeModel(MULTI_STEP_SOCIETY_RESPONSE, "deterministic-fake");

    const [result1, result2] = await Promise.all([
      decomposeTbTask({ taskInstruction: instruction, model }),
      decomposeTbTask({ taskInstruction: instruction, model }),
    ]);

    expect(result1.mode).toBe("society");
    expect(result2.mode).toBe("society");

    const s1 = result1 as TbTaskDecompositionSociety;
    const s2 = result2 as TbTaskDecompositionSociety;

    // Same subtask count, ids, roles, dependencies
    expect(s1.subtasks.length).toBe(s2.subtasks.length);
    for (let i = 0; i < s1.subtasks.length; i++) {
      const a = s1.subtasks[i] as OrderedSubtask;
      const b = s2.subtasks[i] as OrderedSubtask;
      expect(a.id).toBe(b.id);
      expect(a.role).toBe(b.role);
      expect(a.objective).toBe(b.objective);
      expect(a.dependsOn).toEqual(b.dependsOn);
      expect(a.successCriterion).toBe(b.successCriterion);
    }
    expect(s1.rationale).toBe(s2.rationale);
  });

  it("produces identical dispatch plans (same orchestration fingerprint) for the same decomposition object", async () => {
    const instruction =
      "Build X, write tests, make them pass, then package the result.";
    const model = makeFakeModel(MULTI_STEP_SOCIETY_RESPONSE, "deterministic-fake");

    // Decompose once, then plan twice from the SAME decomposition object.
    // This is the correct determinism invariant: planSocietyDispatch is a pure function
    // of its input decomposition. The orchestration plan uses createdAt = nowIso()
    // internally, so different wall-clock calls will differ; we fix the input, not the clock.
    const decomposition = (await decomposeTbTask({ taskInstruction: instruction, model })) as TbTaskDecompositionSociety;

    const plan1 = planSocietyDispatch(decomposition);
    const plan2 = planSocietyDispatch(decomposition);

    // Waves are always deterministic (pure topological sort of the subtasks array).
    expect(plan1.waves).toEqual(plan2.waves);

    // The decomposition reference is shared.
    expect(plan1.decomposition).toBe(plan2.decomposition);

    // Work item ids and dependency graphs are identical.
    expect(plan1.orchestrationPlan.workItems.length).toBe(plan2.orchestrationPlan.workItems.length);
    for (let i = 0; i < plan1.orchestrationPlan.workItems.length; i++) {
      expect(plan1.orchestrationPlan.workItems[i]!.id).toBe(plan2.orchestrationPlan.workItems[i]!.id);
      expect(plan1.orchestrationPlan.workItems[i]!.dependsOn).toEqual(plan2.orchestrationPlan.workItems[i]!.dependsOn);
    }
  });

  it("produces stable waves and work-item ids across calls (fingerprint varies with nowIso but structure is deterministic)", () => {
    // Note: createAgentOrchestrationPlan uses nowIso() internally for createdAt,
    // which means the fingerprint and planId WILL differ between two separate calls
    // made at different milliseconds. This is expected and correct behavior for the
    // orchestration primitive. What IS deterministic is:
    // - waves (pure topological sort, no time dependency)
    // - work item ids (come from the subtask ids, not from nowIso)
    // - work item dependsOn (come from the subtask dependsOn)
    // - work item count, task count, commitment count

    const society: TbTaskDecompositionSociety = {
      mode: "society",
      rationale: "Fixed rationale for stability test.",
      subtasks: [
        { id: "subtask-1", objective: "Obj 1.", role: "explore", dependsOn: [], successCriterion: "Done 1." },
        { id: "subtask-2", objective: "Obj 2.", role: "implement", dependsOn: ["subtask-1"], successCriterion: "Done 2." },
        { id: "subtask-3", objective: "Obj 3.", role: "test", dependsOn: ["subtask-2"], successCriterion: "Done 3." },
      ],
    };

    const p1 = planSocietyDispatch(society);
    const p2 = planSocietyDispatch(society);

    // Waves are purely topological — always deterministic.
    expect(p1.waves).toEqual(p2.waves);
    expect(p1.waves.length).toBe(3);

    // Work item ids match the subtask ids.
    const p1Ids = p1.orchestrationPlan.workItems.map((wi) => wi.id);
    const p2Ids = p2.orchestrationPlan.workItems.map((wi) => wi.id);
    expect(p1Ids).toEqual(p2Ids);
    expect(p1Ids).toEqual(["subtask-1", "subtask-2", "subtask-3"]);

    // Work item dependency graphs are identical.
    for (let i = 0; i < p1.orchestrationPlan.workItems.length; i++) {
      expect(p1.orchestrationPlan.workItems[i]!.dependsOn).toEqual(
        p2.orchestrationPlan.workItems[i]!.dependsOn
      );
    }

    // The plan structure (count of tasks, commitments) is deterministic.
    expect(p1.orchestrationPlan.workItems.length).toBe(p2.orchestrationPlan.workItems.length);
    expect(p1.orchestrationPlan.tasks.length).toBe(p2.orchestrationPlan.tasks.length);
    expect(p1.orchestrationPlan.commitments.length).toBe(p2.orchestrationPlan.commitments.length);
  });
});

// ---------------------------------------------------------------------------
// Additional: planSocietyDispatch — structural guarantees
// ---------------------------------------------------------------------------

describe("planSocietyDispatch — structural guarantees", () => {
  const FIXED_SOCIETY: TbTaskDecompositionSociety = {
    mode: "society",
    rationale: "A build→test→fix pipeline.",
    subtasks: [
      {
        id: "subtask-1",
        objective: "Run the build.",
        role: "implement",
        dependsOn: [],
        successCriterion: "Build exits 0.",
      },
      {
        id: "subtask-2",
        objective: "Run the test suite.",
        role: "test",
        dependsOn: ["subtask-1"],
        successCriterion: "All tests pass.",
      },
      {
        id: "subtask-3",
        objective: "Fix any test failures.",
        role: "fix",
        dependsOn: ["subtask-2"],
        successCriterion: "No test failures remain.",
      },
    ],
  };

  it("includes one orchestration work item per subtask", () => {
    const plan = planSocietyDispatch(FIXED_SOCIETY);
    expect(plan.orchestrationPlan.workItems.length).toBe(FIXED_SOCIETY.subtasks.length);
  });

  it("includes one orchestration task (delegate) per subtask", () => {
    const plan = planSocietyDispatch(FIXED_SOCIETY);
    expect(plan.orchestrationPlan.tasks.length).toBe(FIXED_SOCIETY.subtasks.length);
  });

  it("includes one commitment per subtask", () => {
    const plan = planSocietyDispatch(FIXED_SOCIETY);
    expect(plan.orchestrationPlan.commitments.length).toBe(FIXED_SOCIETY.subtasks.length);
  });

  it("embeds subtask role in work item metadata", () => {
    const plan = planSocietyDispatch(FIXED_SOCIETY);
    for (const subtask of FIXED_SOCIETY.subtasks) {
      const workItem = plan.orchestrationPlan.workItems.find((wi) => wi.id === subtask.id);
      expect(workItem).toBeDefined();
      expect(workItem!.metadata?.["role"]).toBe(subtask.role);
    }
  });

  it("orchestration plan protocol is correct", () => {
    const plan = planSocietyDispatch(FIXED_SOCIETY);
    expect(plan.orchestrationPlan.protocol).toBe("omega-agent-orchestration-plan/v0");
  });

  it("dispatch plan protocol is the TB decomposition protocol", () => {
    const plan = planSocietyDispatch(FIXED_SOCIETY);
    expect(plan.protocol).toBe(OMEGA_TB_TASK_DECOMPOSITION_PROTOCOL);
  });

  it("waves are in topological order (dependency before dependent)", () => {
    const plan = planSocietyDispatch(FIXED_SOCIETY);
    // For a chain: 3 waves, each with one subtask.
    expect(plan.waves.length).toBe(3);
    expect(plan.waves[0]).toContain("subtask-1");
    expect(plan.waves[1]).toContain("subtask-2");
    expect(plan.waves[2]).toContain("subtask-3");
  });
});

describe("rowsWithOwnIds", () => {
  const plan = (...rows: readonly [id: unknown, ...dependsOn: unknown[]][]) =>
    rowsWithOwnIds(rows.map(([id, ...dependsOn], place) => ({ id, dependsOn, objective: `part ${place}` })));
  const read = (planned: ReturnType<typeof plan>) =>
    planned.rows.map((row) => { const { id, dependsOn } = row as { id: unknown; dependsOn: unknown[] }; return [id, ...dependsOn]; });

  it("gives back a plan whose ids are all different as it is", () => {
    const rows = [{ id: "a" }, { id: "b", dependsOn: ["a"] }, null, "text", { objective: "no id" }, { objective: "no id" }];
    expect(rowsWithOwnIds(rows).rows).toBe(rows);
    expect(rowsWithOwnIds(rows).writtenIds.size).toBe(0);
  });
  it("reads a dependency that is no text without throwing", () => {
    const odd = [{ toString: 1, valueOf: 1 }, Object.create(null), null, 7];
    const rows = [{ id: "a" }, { id: "a" }, { id: "b", dependsOn: ["a", ...odd] }];
    expect(rowsWithOwnIds(rows).rows[2]).toEqual({ id: "b", dependsOn: ["a", "a-2", ...odd] });
  });

  it("gives a repeated id an id that no other part has", () => {
    const planned = plan(["a"], ["a-2"], ["a"], ["a"]);
    expect(read(planned)).toEqual([["a"], ["a-2"], ["a-3"], ["a-4"]]);
    expect([...planned.writtenIds]).toEqual([["a-3", "a"], ["a-4", "a"]]);
  });

  it("lets a part wait for all the parts before it that have the id it waits for", () => {
    expect(read(plan(["a"], ["b", "a"], ["a", "a"], ["c", "a", "b"]))).toEqual([["a"], ["b", "a"], ["a-2", "a"], ["c", "a", "a-2", "b"]]);
  });

  it("closes no circle in a plan where a part waits for a later one", () => {
    // The second "a" waits for "c", so "c" must not wait for it.
    expect(read(plan(["a"], ["a", "c"], ["c", "a"]))).toEqual([["a"], ["a-2", "c"], ["c", "a"]]);
  });

  it("runs both parts of a plan of any society, and says so", async () => {
    const diagnostics: DecompositionDiagnostic[] = [];
    const part = (objective: string) => ({ id: "subtask-1", objective, role: "explore", dependsOn: [] });
    const decomposition = await decomposeTbTask({
      taskInstruction: "Count both docks and then compare them step by step",
      preferDecomposition: true,
      model: {
        id: "scripted", supports: ["text"], billing: "free",
        generate: async () => ({ content: JSON.stringify({ mode: "society", subtasks: [part("Count dock A"), part("Count dock B")] }) }),
      },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    expect(decomposition).toMatchObject({ mode: "society", subtasks: [
      { id: "subtask-1", objective: "Count dock A" }, { id: "subtask-1-2", objective: "Count dock B" },
    ] });
    expect(diagnostics).toEqual([{
      code: "child-rejected-duplicate-id", message: "subtask id subtask-1 was already used; this part runs as subtask-1-2",
      subtaskId: "subtask-1", runsAs: "subtask-1-2",
    }]);
  });

  it("does not count a part that runs under an id of its own as rejected", async () => {
    const diagnostics: DecompositionDiagnostic[] = [];
    const part = (objective: string, role = "explore") => ({ id: "subtask-1", objective, role, dependsOn: [] });
    const decomposition = await decomposeTbTask({
      taskInstruction: "Count both docks and then compare them step by step",
      preferDecomposition: true,
      minimumSubtasks: 3,
      model: {
        id: "scripted", supports: ["text"], billing: "free",
        generate: async () => ({ content: JSON.stringify({ mode: "society", subtasks: [
          part("Count dock A"), part("Count dock B"), { ...part("Count dock C", "no-such-role"), id: "subtask-3" },
        ] }) }),
      },
      onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
    });
    expect(decomposition).toEqual({ mode: "single" });
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["child-rejected-duplicate-id", "child-rejected-unknown-role", "plan-too-small"]);
    expect(diagnostics.at(-1)?.message).toBe("plan had 2 subtasks after 1 was rejected; a society plan needs 3 or more");
  });
});
