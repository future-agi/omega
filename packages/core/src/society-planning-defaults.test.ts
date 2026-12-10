/**
 * How a society plans, through the public SDK (audit F-L07-09 and L07-M8).
 *
 *  - Given a model and no `decompositionProvider`, the society plans with that model (the audit's p1a: it
 *    used to ask no planner and run template lanes built from the goal, reporting `completed`).
 *  - A one-subtask plan runs as one lane (p5: it used to be replaced by two template lanes); a plan smaller
 *    than `minimumSubtasks` is still replaced.
 *  - When the runtime substitutes its own lanes, the result says so at top level: `planSubstituted: true`
 *    and a `partial` status, never `completed`. The fallback emits exactly `minimumSubtasks` lanes (1 to 3).
 *  - A quoted exact success criterion is checked against the member's artifact by default; the opt-out is
 *    `checkQuotedCriteria: false`.
 *  - `delegate_to_society` puts `planSubstituted` on its answer, and, without a verifier, names each lane whose
 *    output lacks the quoted text of its criterion (verify HIGH-4: it used to blame machine verification, with
 *    no verifier installed, and list the lane as a completed member).
 *
 * Zero spend: scripted models and executors only.
 */
import { describe, expect, it } from "vitest";

import {
  createCapabilityScorerProvider,
  createDelegateSocietyTool,
  createMockDecompositionProvider,
  runSociety,
  type JsonObject,
  type SocietyCandidate,
  type ToolExecutionContext
} from "./index.js";
import { createMockEmergenceProvider, functionModel } from "./testing.js";

const CANDIDATES: readonly SocietyCandidate[] = [
  { id: "ana", name: "Ana", capabilities: "gathers facts from primary sources" },
  { id: "cy", name: "Cy", capabilities: "checks claims for errors and gaps" },
  { id: "bo", name: "Bo", capabilities: "implements and writes code" }
];
const GOAL = "Compare SQLite and Postgres write concurrency, then write a recommendation";
const PLANNER_PLAN = JSON.stringify({
  mode: "society",
  subtasks: [
    { id: "a", objective: "Measure SQLite writer concurrency", role: "explore", dependsOn: [], successCriterion: "numbers with sources" },
    { id: "b", objective: "Measure Postgres writer concurrency", role: "explore", dependsOn: [], successCriterion: "numbers with sources" },
    { id: "c", objective: "Write the recommendation", role: "package", dependsOn: ["a", "b"], successCriterion: "one recommendation" }
  ]
});
const QUESTION = { id: "q", objective: "What is the capital of Australia?", role: "explore", dependsOn: [], successCriterion: "names one city" };

describe("a society given a model but no decompositionProvider", () => {
  it("plans with that model and runs the model's plan (p1a)", async () => {
    const plannerCalls: string[] = [];
    const model = functionModel({
      id: "worker-and-planner",
      respond: (request) => {
        // The society planner since SOC-T2-EMERGE (the Terminal-Bench planner before it).
        if (request.agent.id === "society-goal-planner" || request.agent.id === "tb-decomposition-planner") {
          plannerCalls.push(request.agent.id);
          return PLANNER_PLAN;
        }
        return `answer from ${request.agent.id}`;
      }
    });
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "plans-with-worker" }, {
      workerProvider: model,
      emergenceProvider: createCapabilityScorerProvider(),
      maxPeerRounds: 0
    });

    expect(plannerCalls).toHaveLength(1);
    expect(result.dispatchedSubtasks.map((subtask) => subtask.id)).toEqual(["a", "b", "c"]);
    expect((result.decompositionDiagnostics ?? []).map((diagnostic) => diagnostic.code)).not.toContain("decomposition-substituted");
    expect(result.planSubstituted).toBeUndefined();
    expect(result.status).toBe("completed");
  });
});

describe("a one-subtask plan", () => {
  it("runs as one lane instead of being replaced (p5)", async () => {
    const executed: string[] = [];
    const result = await runSociety("Answer the question", CANDIDATES, { societyId: "one-lane" }, {
      decompositionProvider: createMockDecompositionProvider([QUESTION]),
      emergenceProvider: createCapabilityScorerProvider(),
      maxPeerRounds: 0,
      workerExecutor: async ({ subtaskId }) => { executed.push(subtaskId); return "Canberra"; }
    });

    expect(executed).toEqual(["q"]);
    expect(result.dispatchedSubtasks).toEqual([{ id: "q", objective: QUESTION.objective }]);
    expect(result.decompositionDiagnostics ?? []).toEqual([]);
    expect(result.status).toBe("completed");
  });

  it("runs as one lane under decompositionAuthority \"fixed\" too", async () => {
    const executed: string[] = [];
    const result = await runSociety("Answer the question", CANDIDATES, { societyId: "one-fixed-lane" }, {
      decompositionProvider: createMockDecompositionProvider([QUESTION]),
      decompositionAuthority: "fixed",
      emergenceProvider: createCapabilityScorerProvider(),
      maxPeerRounds: 0,
      workerExecutor: async ({ subtaskId }) => { executed.push(subtaskId); return "Canberra"; }
    });
    expect(executed).toEqual(["q"]);
    expect(result.status).toBe("completed");
  });

  it("is still replaced when minimumSubtasks asks for more, and the result says so at top level", async () => {
    const result = await runSociety("Answer the question", CANDIDATES, { societyId: "too-small" }, {
      decompositionProvider: createMockDecompositionProvider([QUESTION]),
      emergenceProvider: createCapabilityScorerProvider(),
      minimumSubtasks: 2,
      maxPeerRounds: 0,
      workerExecutor: async ({ subtaskId }) => `work for ${subtaskId}`
    });
    const diagnostics = result.decompositionDiagnostics ?? [];
    expect(diagnostics.map((diagnostic) => diagnostic.code)).toEqual(["plan-too-small", "decomposition-substituted"]);
    expect(diagnostics[0]!.message).toBe("plan had 1 subtask (q); a society plan needs 2 or more");
    expect(result.planSubstituted).toBe(true);
    expect(result.status).toBe("partial");
    expect(result.dispatchedSubtasks.map((subtask) => subtask.id)).toEqual(["subtask-1", "subtask-2"]);
  });
});

describe("when the runtime substitutes its own lanes", () => {
  const unusablePlanner = { id: "unusable-planner", supports: ["text"] as const, async generate() { return { content: "no plan here" }; } };

  it("an executor-only society (no model to plan with) reports planSubstituted and partial, never completed", async () => {
    const result = await runSociety(GOAL, CANDIDATES, { societyId: "no-planner" }, {
      emergenceProvider: createCapabilityScorerProvider(),
      maxPeerRounds: 0,
      workerExecutor: async ({ subtaskId }) => `work for ${subtaskId}`
    });
    expect(result.planSubstituted).toBe(true);
    expect(result.status).toBe("partial");
    expect((result.subtaskExecution ?? []).every((lane) => lane.state === "done")).toBe(true);
  });

  it("emits exactly minimumSubtasks fallback lanes: 1 by default, 2 or 3 when asked (L07-M8)", async () => {
    const lanes = async (minimumSubtasks?: number) => (await runSociety(GOAL, CANDIDATES, { societyId: `fallback-${minimumSubtasks ?? "default"}` }, {
      decompositionProvider: unusablePlanner,
      emergenceProvider: createCapabilityScorerProvider(),
      maxPeerRounds: 0,
      ...(minimumSubtasks !== undefined ? { minimumSubtasks } : {}),
      workerExecutor: async ({ subtaskId }) => `work for ${subtaskId}`
    })).dispatchedSubtasks;

    const one = await lanes();
    expect(one).toHaveLength(1);
    expect(one[0]!.objective).toContain(`Produce the single final deliverable for: ${GOAL}.`);
    expect((await lanes(2)).map((lane) => lane.objective.split(" ")[0])).toEqual(["Gather", "Assemble"]);
    expect((await lanes(3)).map((lane) => lane.objective.split(" ")[0])).toEqual(["Gather", "Audit", "Assemble"]);
  });

  it("delegate_to_society puts planSubstituted on its answer", async () => {
    const tool = createDelegateSocietyTool({
      workerProvider: { id: "worker", supports: ["text"], billing: "free", async generate() { return { content: "ok" }; } },
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: unusablePlanner,
      workerExecutor: async ({ subtaskId }) => `work for ${subtaskId}`,
      maxPeerRounds: 0,
      approval: { mode: "never" }
    });
    const answer = await tool.execute!({ task: GOAL } as JsonObject, {} as ToolExecutionContext) as JsonObject;
    expect(answer["planSubstituted"]).toBe(true);
    expect((answer["substitutedSocietyIds"] as string[]).length).toBeGreaterThan(0);
    expect(answer["ok"]).toBe(false);
    expect(String(answer["answerConstraint"])).toContain("the runtime ran its own fallback lanes");
  });
});

describe("a quoted exact success criterion", () => {
  const CRITERION = 'names the city, exactly "Canberra"';
  const plan = createMockDecompositionProvider([{ ...QUESTION, successCriterion: CRITERION }]);
  const run = (answer: string, extra: { checkQuotedCriteria?: boolean } = {}) =>
    runSociety("Answer the question", CANDIDATES, { societyId: `criterion-${answer}` }, {
      decompositionProvider: plan,
      emergenceProvider: createCapabilityScorerProvider(),
      maxPeerRounds: 0,
      workerExecutor: async () => answer,
      ...extra
    });

  it("is checked against the member's artifact by default", async () => {
    const wrong = await run("Sydney");
    expect(wrong.status).toBe("partial");
    expect(wrong.subtaskExecution?.[0]?.state).toBe("degraded");
    expect(wrong.criterionChecks).toEqual([{
      subtaskId: "q", assignee: wrong.subtaskExecution![0]!.assignee, attempt: 1, successCriterion: CRITERION,
      claims: ["Canberra"], missing: ["Canberra"], satisfied: false
    }]);

    const right = await run("The capital is Canberra.");
    expect(right.status).toBe("completed");
    expect(right.criterionChecks?.[0]).toMatchObject({ claims: ["Canberra"], missing: [], satisfied: true });
  });

  it("is not checked with checkQuotedCriteria: false", async () => {
    const unchecked = await run("Sydney", { checkQuotedCriteria: false });
    expect(unchecked.status).toBe("completed");
    expect(unchecked.criterionChecks).toBeUndefined();
  });

  it("is not read from apostrophes: a prose criterion with possessives quotes nothing (verify MEDIUM-1)", async () => {
    const prose = await runSociety("Name the book", CANDIDATES, { societyId: "criterion-apostrophes" }, {
      decompositionProvider: createMockDecompositionProvider([{ ...QUESTION, successCriterion: "gives the author's exact title from the book's cover" }]),
      emergenceProvider: createCapabilityScorerProvider(),
      maxPeerRounds: 0,
      workerExecutor: async () => "The title is Dune."
    });
    expect(prose.status).toBe("completed");
    expect(prose.criterionChecks).toBeUndefined();
  });

  it("delegate_to_society names the lane that missed it, with no verifier installed, and does not count it as completed", async () => {
    const tool = createDelegateSocietyTool({
      workerProvider: { id: "worker", supports: ["text"], billing: "free", async generate() { return { content: "ok" }; } },
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: createMockDecompositionProvider([
        { id: "a", objective: "Read the manifest", role: "explore", dependsOn: [], successCriterion: 'names exactly "package.json"' },
        { id: "b", objective: "Read the lockfile", role: "explore", dependsOn: [], successCriterion: 'names exactly "pnpm-lock.yaml"' }
      ]),
      workerExecutor: async ({ subtaskId }) => (subtaskId === "a" ? "I read package.json" : "I read the lock file"),
      maxPeerRounds: 0,
      defaultDepth: 0,
      approval: { mode: "never" }
    });
    const answer = await tool.execute!({ task: "Inspect the repository's package files" } as JsonObject, {} as ToolExecutionContext) as JsonObject;

    expect(answer["ok"]).toBe(false);
    const constraint = String(answer["answerConstraint"]);
    expect(constraint).toContain(
      'This delegation did NOT succeed: 1 member lane did not contain the quoted text its success criterion requires: b (missing "pnpm-lock.yaml").'
    );
    expect(constraint).toContain("No criterion verifier was installed");
    expect(constraint).not.toContain("machine-verified");
    expect(answer["completedMemberCount"]).toBe(1);
    const members = answer["completedMemberResults"] as JsonObject[];
    expect(members.map((member) => [member["subtaskId"], member["status"]])).toEqual([["a", "succeeded"], ["b", "criterion_unmet"]]);
    expect(members[1]!["missing"]).toEqual(["pnpm-lock.yaml"]);
    expect((answer["criterionChecks"] as JsonObject[]).map((check) => [check["subtaskId"], check["satisfied"], check["missing"]]))
      .toEqual([["a", true, []], ["b", false, ["pnpm-lock.yaml"]]]);
  });

  it("delegate_to_society names the failed lane first and then the lane that missed its criterion (re-verify LOW-N3)", async () => {
    const tool = createDelegateSocietyTool({
      workerProvider: { id: "worker", supports: ["text"], billing: "free", async generate() { return { content: "ok" }; } },
      emergenceProvider: createMockEmergenceProvider(),
      decompositionProvider: createMockDecompositionProvider([
        { id: "a", objective: "Read the manifest", role: "explore", dependsOn: [], successCriterion: 'names exactly "package.json"' },
        { id: "b", objective: "Read the lockfile", role: "explore", dependsOn: [], successCriterion: 'names exactly "pnpm-lock.yaml"' }
      ]),
      workerExecutor: async ({ subtaskId }) => {
        if (subtaskId === "a") throw new Error("disk gone");
        return "I read the lock file";
      },
      maxPeerRounds: 0,
      defaultDepth: 0,
      approval: { mode: "never" }
    });
    const answer = await tool.execute!({ task: "Inspect the repository's package files" } as JsonObject, {} as ToolExecutionContext) as JsonObject;

    expect(answer["ok"]).toBe(false);
    const constraint = String(answer["answerConstraint"]);
    // At c1cc26894 the failed lane was named and the lane that missed its quoted text was not.
    expect(constraint).toContain(
      "This delegation did NOT succeed: 1 member lane failed: a (disk gone). " +
      '1 member lane did not contain the quoted text its success criterion requires: b (missing "pnpm-lock.yaml"). ' +
      "No criterion verifier was installed, so this is a literal check of the members' own output."
    );
    expect(constraint).not.toContain("machine-verified");
    const members = answer["completedMemberResults"] as JsonObject[];
    expect(members.map((member) => [member["subtaskId"], member["status"]])).toEqual([["a", "failed"], ["b", "criterion_unmet"]]);
  });
});
