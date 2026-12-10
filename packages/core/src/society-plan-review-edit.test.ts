import { describe, expect, it } from "vitest";
import { SocietyPlanRejectedError, societyPlanReviewEventMetadata, validateEditedSocietyPlan } from "./society-plan-review.js";
import { createMockDecompositionProvider, runSociety } from "./society-runtime.js";
import { createMockEmergenceProvider } from "./testing/mock-emergence.js";

const lane = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, objective: `do ${id}`, role: "explore", dependsOn: [] as string[], successCriterion: `${id} done`, ...over }) as never;

describe("validateEditedSocietyPlan", () => {
  it("returns the lanes in dependency order and copies them", () => {
    const input = [lane("c", { dependsOn: ["b"] }), lane("b", { dependsOn: ["a"] }), lane("a")];
    const out = validateEditedSocietyPlan(input);
    expect(out.map((s) => s.id)).toEqual(["a", "b", "c"]);
    expect(out[0]).not.toBe(input[2]);
  });

  it.each([
    ["no lanes", [], /at least one subtask/],
    ["an empty id", [lane(" ")], /non-empty id/],
    ["a duplicate id", [lane("a"), lane("a")], /duplicate subtask id "a"/],
    ["an unknown role", [lane("a", { role: "wizard" })], /unknown role "wizard"/],
    ["no objective", [lane("a", { objective: "  " })], /needs an objective/],
    ["no success criterion", [lane("a", { successCriterion: "" })], /needs a successCriterion/],
    ["an unknown dependency", [lane("a", { dependsOn: ["ghost"] })], /unknown subtask "ghost"/],
    ["a self dependency", [lane("a", { dependsOn: ["a"] })], /unknown subtask "a"/],
    ["a cycle", [lane("a", { dependsOn: ["b"] }), lane("b", { dependsOn: ["a"] })], /dependency cycle among "a", "b"/]
  ])("rejects %s with a RangeError that names it", (_label, lanes, message) => {
    expect(() => validateEditedSocietyPlan(lanes as never)).toThrow(RangeError);
    expect(() => validateEditedSocietyPlan(lanes as never)).toThrow(message);
  });
});

describe("plan review through a real run", () => {
  const CANDIDATES = [
    { id: "ana", name: "Ana", capabilities: "research gather information explore planning" },
    { id: "bo", name: "Bo", capabilities: "implement write code build execute" },
    { id: "cy", name: "Cy", capabilities: "test verify validate critic review" }
  ];
  const ROLES = [
    { name: "researcher", description: "research planning", required: true },
    { name: "implementer", description: "implement write code", required: true },
    { name: "critic", description: "test verify validate", required: true }
  ];
  const base = (reviewPlan: never) => ({
    roles: ROLES,
    emergenceProvider: createMockEmergenceProvider(),
    decompositionProvider: createMockDecompositionProvider([
      { id: "one", objective: "first", role: "explore", dependsOn: [], successCriterion: "done" },
      { id: "two", objective: "second", role: "implement", dependsOn: ["one"], successCriterion: "done" }
    ]),
    workerExecutor: async ({ subtaskId }: { subtaskId: string }) => `ran ${subtaskId}`,
    maxPeerRounds: 0,
    reviewPlan
  });

  it("an edit replaces the plan before anything runs, and the audit metadata says what changed", async () => {
    const ran: string[] = [];
    const result = await runSociety("g", CANDIDATES, { societyId: "edited" }, {
      ...base((async ({ subtasks }: { subtasks: readonly { id: string }[] }) => ({ decision: "edit", reason: "drop the second lane", subtasks: [lane("only", { objective: "just this" })] , _: subtasks.length })) as never),
      workerExecutor: async ({ subtaskId }: { subtaskId: string }) => { ran.push(subtaskId); return `ran ${subtaskId}`; }
    } as never);
    expect(ran).toEqual(["only"]);
    expect(result.planReview).toMatchObject({ decision: "edit", reason: "drop the second lane", proposedSubtaskIds: ["one", "two"], dispatchedSubtaskIds: ["only"] });
    expect(societyPlanReviewEventMetadata(result.planReview!)).toEqual({
      kind: "plan-review", decision: "edit", reason: "drop the second lane", proposedSubtaskIds: ["one", "two"], dispatchedSubtaskIds: ["only"]
    });
  });

  it("a reject runs nothing and throws SocietyPlanRejectedError carrying the record and the trace", async () => {
    let ran = 0;
    const error = await runSociety("g", CANDIDATES, { societyId: "rejected" }, {
      ...base((() => ({ decision: "reject", reason: "too risky" })) as never),
      workerExecutor: async () => { ran += 1; return "x"; }
    } as never).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SocietyPlanRejectedError);
    const rejected = error as SocietyPlanRejectedError;
    expect(rejected.message).toBe("Society plan rejected by reviewPlan: too risky. Nothing was dispatched.");
    expect(rejected.planReview).toMatchObject({ decision: "reject", proposedSubtaskIds: ["one", "two"], dispatchedSubtaskIds: [] });
    expect(rejected.trace.events.length).toBeGreaterThan(0);
    expect(ran).toBe(0);
    expect(societyPlanReviewEventMetadata(rejected.planReview)).toEqual({ kind: "plan-review", decision: "reject", reason: "too risky", proposedSubtaskIds: ["one", "two"], dispatchedSubtaskIds: [] });
  });

  it("an edit that breaks the rules is refused before any lane runs", async () => {
    let ran = 0;
    await expect(runSociety("g", CANDIDATES, { societyId: "bad-edit" }, {
      ...base((() => ({ decision: "edit", subtasks: [lane("a", { dependsOn: ["ghost"] })] })) as never),
      workerExecutor: async () => { ran += 1; return "x"; }
    } as never)).rejects.toThrow(/unknown subtask "ghost"/);
    expect(ran).toBe(0);
  });
});
