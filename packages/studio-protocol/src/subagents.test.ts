import { describe, expect, it } from "vitest";
import {
  STUDIO_COMPONENT_SCHEMAS, STUDIO_SUBAGENT_EVENT_KIND, STUDIO_SUBAGENT_TASK_CHARS, studioSubagentTree, validateStudioJsonSchema,
  type StudioSubagent, type StudioSubagentEvent
} from "./index.js";

// A run's subagents as a tree, folded from the `studio.subagent` events of its log: one node per session (a spawn the
// supervisor or the spawn tool made or refused), its own spawns nested under it by parent session id, each with its
// status, task (cut to 200 characters), profile, times and, for a refusal, its code and message.

const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const DEPTH = "Subagent not started: this spawn would be depth 3, past the limit of 2. Set maxDepth higher, or Infinity, to allow deeper chains.";

function event(phase: StudioSubagentEvent["phase"], at: number, fields: Partial<StudioSubagentEvent>): StudioSubagentEvent {
  return {
    phase, sessionId: null, subagentRunId: null, parentSessionId: null, task: null, profileName: null, runtime: null,
    at: new Date(Date.UTC(2026, 0, 1, 0, 0, 0, at)).toISOString(), durationMs: null, exitCode: null, code: null, message: null, childRunId: null,
    ...fields
  };
}

const flat = (nodes: readonly StudioSubagent[], depth = 0): Array<{ readonly depth: number; readonly node: StudioSubagent }> =>
  nodes.flatMap((node) => [{ depth, node }, ...flat(node.children, depth + 1)]);

const events: StudioSubagentEvent[] = [
  event("started", 0, { sessionId: "s_a", subagentRunId: "r_a", task: "Read the refund numbers", profileName: "Numbers", runtime: "shell" }),
  event("started", 5, { sessionId: "s_b", subagentRunId: "r_b", task: "Read the refund policy", profileName: "Policy", runtime: "omega", childRunId: "run_child_b" }),
  event("started", 10, { sessionId: "s_g", subagentRunId: "r_g", parentSessionId: "s_b", task: "Check one clause", profileName: "Clause", runtime: "shell" }),
  event("refused", 12, {
    sessionId: "s_x", parentSessionId: "s_g", task: "Go one level deeper", profileName: "Clause", runtime: "shell", code: "subagent_depth_limit", message: DEPTH
  }),
  event("finished", 300, { subagentRunId: "r_g", durationMs: 290, exitCode: 0 }),
  event("finished", 400, { subagentRunId: "r_a", durationMs: 400, exitCode: 0 }),
  event("finished", 450, { subagentRunId: "r_b", durationMs: 445, exitCode: 0 })
];

describe("studioSubagentTree", () => {
  it("folds two finished children, a nested grandchild and a refused spawn into a tree with their statuses", () => {
    const tree = studioSubagentTree(events, false);
    const rows = flat(tree);
    expect(rows.map(({ depth, node }) => [depth, node.sessionId, node.status])).toEqual([
      [0, "s_a", "finished"],
      [0, "s_b", "finished"],
      [1, "s_g", "finished"],
      [2, "s_x", "refused"]
    ]);
    const b = tree[1]!;
    expect(b).toMatchObject({ profileName: "Policy", runtime: "omega", task: "Read the refund policy", durationMs: 445, childRunId: "run_child_b" });
    expect(b.startedAt).toBe("2026-01-01T00:00:00.005Z");
    expect(b.endedAt).toBe("2026-01-01T00:00:00.450Z");
    expect(tree[0]!.childRunId).toBeNull();
  });

  it("the refused entry carries its code and message and has no start", () => {
    const refused = flat(studioSubagentTree(events, false)).find(({ node }) => node.status === "refused")!.node;
    expect(refused).toMatchObject({
      sessionId: "s_x", parentSessionId: "s_g", code: "subagent_depth_limit", message: DEPTH, task: "Go one level deeper", profileName: "Clause",
      startedAt: null, durationMs: null, children: []
    });
    expect(refused.endedAt).toBe("2026-01-01T00:00:00.012Z");
  });

  it("answers the OpenAPI shape", () => {
    const tree = studioSubagentTree(events, false);
    for (const node of tree) {
      expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioSubagent" }, node, document)).toEqual([]);
    }
  });

  it("each terminal kind gives its status, and an open session is running while the run is live and interrupted after", () => {
    const kinds = ["failed", "timed_out", "cancelled"] as const;
    const list = kinds.flatMap((phase, index) => [
      event("started", index, { sessionId: `s_${phase}`, subagentRunId: `r_${phase}`, task: phase }),
      event(phase, 100 + index, { subagentRunId: `r_${phase}`, durationMs: 100, exitCode: phase === "failed" ? 2 : null })
    ]);
    list.push(event("started", 50, { sessionId: "s_open", subagentRunId: "r_open", task: "open" }));
    expect(studioSubagentTree(list, true).map((node) => node.status)).toEqual(["failed", "timed_out", "cancelled", "running"]);
    expect(studioSubagentTree(list, false).map((node) => node.status)).toEqual(["failed", "timed_out", "cancelled", "interrupted"]);
    expect(studioSubagentTree(list, false)[0]!.exitCode).toBe(2);
  });

  it("a run without subagent events has an empty tree", () => {
    expect(studioSubagentTree([], false)).toEqual([]);
  });

  it("keeps 200 characters of a task, and a session whose parent is unknown is a root", () => {
    const long = "x".repeat(STUDIO_SUBAGENT_TASK_CHARS + 50);
    const [node] = studioSubagentTree([event("started", 0, { sessionId: "s", subagentRunId: "r", parentSessionId: "s_missing", task: long })], true);
    expect(node!.task).toHaveLength(STUDIO_SUBAGENT_TASK_CHARS);
    expect(node!.parentSessionId).toBe("s_missing");
  });

  it("a session spawned by the tool without a supervisor session is keyed by its run id", () => {
    const tree = studioSubagentTree([
      event("started", 0, { subagentRunId: "r_tool", task: "tool spawn", profileName: "Tool" }),
      event("finished", 10, { subagentRunId: "r_tool", durationMs: 10, exitCode: 0 })
    ], false);
    expect(tree.map((node) => [node.id, node.sessionId, node.status])).toEqual([["r_tool", null, "finished"]]);
  });

  it("a repeated session id keeps both sessions, the second keyed by its run id", () => {
    const tree = studioSubagentTree([
      event("started", 0, { sessionId: "s_same", subagentRunId: "r_1", task: "first" }),
      event("started", 1, { sessionId: "s_same", subagentRunId: "r_2", task: "second" }),
      event("finished", 10, { subagentRunId: "r_2", durationMs: 9, exitCode: 0 }),
      event("failed", 11, { subagentRunId: "r_1", durationMs: 11, exitCode: 1 })
    ], false);
    expect(tree.map((node) => [node.id, node.sessionId, node.task, node.status])).toEqual([["s_same", "s_same", "first", "failed"], ["r_2", null, "second", "finished"]]);
  });

  it("an end with no recorded start is a node of its own with no start", () => {
    const [node] = studioSubagentTree([event("failed", 5, { subagentRunId: "r_early", durationMs: 0, exitCode: 1, runtime: "shell" })], false);
    expect(node).toMatchObject({ id: "r_early", status: "failed", startedAt: null, endedAt: "2026-01-01T00:00:00.005Z", exitCode: 1 });
  });

  it("names the Studio event kind", () => {
    expect(STUDIO_SUBAGENT_EVENT_KIND).toBe("studio.subagent");
  });
});
