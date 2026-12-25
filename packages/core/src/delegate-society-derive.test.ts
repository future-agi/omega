import { describe, expect, it } from "vitest";
import { collectDecompositionDiagnostics, completedMemberResults, deriveCandidates, deriveSuccessCriteria, executedLanes } from "./delegate-society-derive.js";
import type { NodeResult } from "./society-tree.js";

const msg = (from: string, subtaskId: string | undefined, content: string, intent = "response") => ({
  kind: "agent.message.sent", message: { intent, from: { id: from }, content, ...(subtaskId !== undefined ? { metadata: { subtaskId } } : {}) }
});
const node = (societyId: string, events: unknown[], extra: Record<string, unknown> = {}, subs: Array<[string, NodeResult]> = []): NodeResult =>
  ({ runResult: { societyId, trace: { events }, ...extra }, subResults: new Map(subs) }) as unknown as NodeResult;

describe("deriveCandidates / deriveSuccessCriteria", () => {
  it("one candidate per role, capitalised, with unique ids even for repeated roles", () => {
    const c = deriveCandidates(["writer", "writer", ""]);
    expect(c.map((x) => x.name)).toEqual(["Writer", "Writer", ""]);
    expect(new Set(c.map((x) => x.id)).size).toBe(3);
    expect(deriveCandidates([])).toEqual([]);
  });
  it("criteria: first three unique salient tokens, punctuation stripped, with a fallback", () => {
    expect(deriveSuccessCriteria("Build the API, build it FAST and test it well")).toEqual(["build", "the", "api"]);
    expect(deriveSuccessCriteria("a is to")).toEqual(["task-complete"]);
    expect(deriveSuccessCriteria("")).toEqual(["task-complete"]);
  });
});

describe("completedMemberResults / executedLanes", () => {
  const root = node("s1", [
    msg("m1", "t1", "all good"),
    msg("m2", "t2", "worker-error:t2:m2:rate limited"),
    msg("m3", "t3", "executor-error:t3:m3:   "),
    msg("m4", undefined, "no subtask"),
    msg("m5", "t5", "ignored", "request"),
    msg("m1", "t1", "all good again")
  ], { dispatchedSubtasks: [{ id: "t1", objective: "first" }, { id: "t2", objective: "second" }] },
  [["child", node("s2", [msg("m9", "t1", "child ok")], { dispatchedSubtasks: [{ id: "t1", objective: "child first" }] })]]);

  it("lists succeeded and failed responses once per (society, member, subtask), with the reported error", () => {
    const r = completedMemberResults(root);
    expect(r).toContainEqual({ societyId: "s1", memberId: "m1", subtaskId: "t1", status: "succeeded" });
    expect(r).toContainEqual({ societyId: "s1", memberId: "m2", subtaskId: "t2", status: "failed", error: "rate limited" });
    expect(r).toContainEqual({ societyId: "s1", memberId: "m3", subtaskId: "t3", status: "failed", error: "the member's work failed before producing an artifact" });
    expect(r.filter((x) => x["memberId"] === "m1")).toHaveLength(1);
    expect(r.some((x) => x["memberId"] === "m4" || x["memberId"] === "m5")).toBe(false);
    expect(r.some((x) => x["societyId"] === "s2")).toBe(true);
  });
  it("executedLanes drops failed lanes, and resolves objectives per society (same id, different work)", () => {
    const lanes = executedLanes(root);
    expect(lanes).toContainEqual({ societyId: "s1", subtaskId: "t1", objective: "first" });
    expect(lanes).toContainEqual({ societyId: "s2", subtaskId: "t1", objective: "child first" });
    expect(lanes.some((l) => l.subtaskId === "t2" || l.subtaskId === "t3")).toBe(false);
  });
  it("a lane the run never recorded resolves to undefined, never a guess", () => {
    const lanes = executedLanes(node("s", [msg("m", "zz", "ok")]));
    expect(lanes).toEqual([{ societyId: "s", subtaskId: "zz", objective: undefined }]);
  });
});

describe("collectDecompositionDiagnostics", () => {
  it("walks sub-societies and keeps optional subtaskId only when present", () => {
    const root = node("s1", [], { decompositionDiagnostics: [{ code: "child-rejected-duplicate-objective", message: "dup", subtaskId: "t2" }] },
      [["c", node("s2", [], { decompositionDiagnostics: [
        { code: "child-rejected-unknown-role", message: "who" },
        { code: "child-rejected-duplicate-id", message: "again", subtaskId: "t3", runsAs: "t3-2" },
      ] })]]);
    expect(collectDecompositionDiagnostics(root)).toEqual([
      { societyId: "s1", code: "child-rejected-duplicate-objective", message: "dup", subtaskId: "t2" },
      { societyId: "s2", code: "child-rejected-unknown-role", message: "who" },
      { societyId: "s2", code: "child-rejected-duplicate-id", message: "again", subtaskId: "t3", runsAs: "t3-2" },
    ]);
    expect(collectDecompositionDiagnostics(node("s", []))).toEqual([]);
  });
});
