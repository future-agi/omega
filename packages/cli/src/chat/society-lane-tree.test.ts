/**
 * society-lane-tree.test — the LOCAL society lane store and its four lifecycle hooks.
 *
 * The load-bearing property here is the INVERSION vs. the managed adapter: core treats these four hooks
 * as fail-closed boundaries (a throw rejects the whole tree run), so a local bookkeeping view must never
 * throw out of one. The fail-open cases below are the pin for that.
 *
 * Pure + deterministic: an injected clock, no engine, no network.
 */
import { describe, expect, it } from "vitest";
import type {
  SocietyMemberTaskLifecycleInput,
  SocietyMemberTaskTerminalLifecycleInput,
  SocietyNodeLifecycleInput,
  SocietyNodeTerminalLifecycleInput,
} from "@omega/core";
import {
  createSocietyLaneTree,
  createSocietyLaneTreeHooks,
  formatSocietyLaneRows,
  formatSocietyLaneTreeLine,
  type SocietyLaneTree,
} from "./society-lane-tree.js";

const RUN = "run-1";

function makeClock(startMs = 1_700_000_000_000): () => number {
  let tick = 0;
  return () => startMs + (tick += 1);
}

function nodeInput(overrides: Partial<SocietyNodeLifecycleInput> = {}): SocietyNodeLifecycleInput {
  return { runId: RUN, nodeId: "node-root", goal: "ship the thing", depth: 0, ...overrides };
}

function nodeTerminal(
  overrides: Partial<SocietyNodeTerminalLifecycleInput> = {}
): SocietyNodeTerminalLifecycleInput {
  return { ...nodeInput(), outcome: "succeeded", evidenceSummary: "assembled", ...overrides };
}

function memberInput(overrides: Partial<SocietyMemberTaskLifecycleInput> = {}): SocietyMemberTaskLifecycleInput {
  return {
    runId: RUN,
    nodeId: "node-root",
    taskId: "task-1",
    subtaskId: "subtask-1",
    objective: "research the problem",
    assignee: "researcher",
    depth: 0,
    ...overrides,
  };
}

function memberTerminal(
  overrides: Partial<SocietyMemberTaskTerminalLifecycleInput> = {}
): SocietyMemberTaskTerminalLifecycleInput {
  return { ...memberInput(), outcome: "completed", evidenceSummary: "found it", ...overrides };
}

describe("society lane tree", () => {
  it("records all four lifecycle boundaries as parented lanes", () => {
    const tree = createSocietyLaneTree({ clock: makeClock() });
    const hooks = createSocietyLaneTreeHooks(tree);

    hooks.beforeNode(nodeInput());
    hooks.beforeMemberTask(memberInput());
    hooks.beforeMemberTask(memberInput({ taskId: "task-2", subtaskId: "subtask-2", objective: "implement", assignee: "implementer" }));
    expect(tree.summary()).toMatchObject({ total: 3, running: 3, nodes: 1, members: 2 });

    hooks.afterMemberTask(memberTerminal());
    hooks.afterMemberTask(memberTerminal({ taskId: "task-2", subtaskId: "subtask-2", outcome: "failed", evidenceSummary: "no artifact" }));
    hooks.afterNode(nodeTerminal());

    expect(tree.summary()).toMatchObject({ total: 3, running: 0, succeeded: 2, failed: 1, stale: 0, degraded: false });

    // Member lanes hang off the node lane that owns them, and rows come back depth-first.
    const rows = tree.rows();
    expect(rows.map((row) => [row.lane.kind, row.indent])).toEqual([
      ["node", 0],
      ["member", 1],
      ["member", 1],
    ]);
    const [nodeLane, memberLane] = [rows[0]!.lane, rows[1]!.lane];
    expect(memberLane.parentKey).toBe(nodeLane.key);
    expect(memberLane.assignee).toBe("researcher");
    expect(memberLane.evidenceSummary).toBe("found it");
    expect(nodeLane.finishedAt).toBeGreaterThan(nodeLane.startedAt);
  });

  it("keys lanes by runId so concurrent runs sharing a nodeId do not collide", () => {
    const tree = createSocietyLaneTree({ clock: makeClock() });
    const hooks = createSocietyLaneTreeHooks(tree);
    hooks.beforeNode(nodeInput());
    hooks.beforeNode(nodeInput({ runId: "run-2" }));
    expect(tree.summary().total).toBe(2);
    expect(new Set(tree.lanes().map((lane) => lane.key)).size).toBe(2);
  });

  it("terminalizes on the cancel path and keeps the first terminal outcome", () => {
    const tree = createSocietyLaneTree({ clock: makeClock() });
    const hooks = createSocietyLaneTreeHooks(tree);
    hooks.beforeNode(nodeInput());
    hooks.beforeMemberTask(memberInput());

    hooks.afterMemberTask(memberTerminal({ outcome: "canceled", evidenceSummary: "aborted" }));
    hooks.afterNode(nodeTerminal({ outcome: "canceled", evidenceSummary: "aborted" }));
    expect(tree.summary()).toMatchObject({ running: 0, canceled: 2 });

    // Core settles members "canceled" idempotently — a second settle must not rewrite the real reason.
    hooks.afterMemberTask(memberTerminal({ outcome: "completed", evidenceSummary: "late success" }));
    expect(tree.lanes().find((lane) => lane.kind === "member")?.status).toBe("canceled");
    expect(tree.lanes().find((lane) => lane.kind === "member")?.evidenceSummary).toBe("aborted");
  });

  it("FAILS OPEN: a throwing store degrades the tree instead of rejecting the society run", () => {
    const failing: SocietyLaneTree = {
      ...createSocietyLaneTree({ clock: makeClock() }),
      openNode() { throw new Error("lane store exploded"); },
      openMemberTask() { throw new Error("lane store exploded"); },
      settleNode() { throw new Error("lane store exploded"); },
      settleMemberTask() { throw new Error("lane store exploded"); },
    };
    const hooks = createSocietyLaneTreeHooks(failing);

    // Every boundary must return normally. A throw here would kill delegations that work today, and on
    // the abort path would turn a clean cancel into an unhandled rejection.
    expect(() => hooks.beforeNode(nodeInput())).not.toThrow();
    expect(() => hooks.beforeMemberTask(memberInput())).not.toThrow();
    expect(() => hooks.afterMemberTask(memberTerminal({ outcome: "canceled" }))).not.toThrow();
    expect(() => hooks.afterNode(nodeTerminal({ outcome: "canceled" }))).not.toThrow();

    expect(failing.degradedReason()).toContain("lane store exploded");
    expect(failing.summary().degraded).toBe(true);
  });

  it("FAILS OPEN: the hooks return void, so core can never await a rejected handle", () => {
    const failing: SocietyLaneTree = {
      ...createSocietyLaneTree({ clock: makeClock() }),
      openNode() { throw new Error("boom"); },
    };
    const hooks = createSocietyLaneTreeHooks(failing);
    expect(hooks.beforeNode(nodeInput())).toBeUndefined();
  });

  it("FAILS OPEN: a throwing origin getter degrades nothing and still records the lane", () => {
    const tree = createSocietyLaneTree({ clock: makeClock() });
    const hooks = createSocietyLaneTreeHooks(tree, () => { throw new Error("no session"); });
    expect(() => hooks.beforeNode(nodeInput())).not.toThrow();
    expect(tree.summary().total).toBe(1);
    expect(tree.lanes()[0]?.origin).toBeUndefined();
  });

  it("reads the receipt origin lazily, so a lane traces to the turn that opened it", () => {
    const tree = createSocietyLaneTree({ clock: makeClock() });
    let origin = { sessionId: "s1", durableRunRecordId: "r1", controllerRunId: "c1" };
    const hooks = createSocietyLaneTreeHooks(tree, () => origin);

    hooks.beforeNode(nodeInput());
    // `/resume` moves the session on mid-flight; the NEXT lane must carry the new identity.
    origin = { sessionId: "s2", durableRunRecordId: "r2", controllerRunId: "c2" };
    hooks.beforeMemberTask(memberInput());

    expect(tree.lanes()[0]?.origin?.sessionId).toBe("s1");
    expect(tree.lanes()[1]?.origin?.sessionId).toBe("s2");
  });

  it("writes open lanes stale at exit, leaving settled lanes and offering no resume affordance", () => {
    const tree = createSocietyLaneTree({ clock: makeClock() });
    const hooks = createSocietyLaneTreeHooks(tree);
    hooks.beforeNode(nodeInput());
    hooks.beforeMemberTask(memberInput());
    hooks.beforeMemberTask(memberInput({ taskId: "task-2", subtaskId: "subtask-2" }));
    hooks.afterMemberTask(memberTerminal());

    tree.markStaleForExit();

    expect(tree.summary()).toMatchObject({ running: 0, stale: 2, succeeded: 1 });
    const settled = tree.lanes().find((lane) => lane.laneId === "task-1");
    expect(settled?.status).toBe("succeeded");
    for (const lane of tree.lanes()) expect(lane.finishedAt).toBeDefined();

    // A late cancel settle arriving after exit cannot reopen or rewrite a terminal lane.
    hooks.afterNode(nodeTerminal({ outcome: "canceled" }));
    expect(tree.lanes().find((lane) => lane.kind === "node")?.status).toBe("stale");

    // A society member is not independently resumable: the row must not imply /resume-task.
    const rendered = formatSocietyLaneRows(tree.rows()).join("\n");
    expect(rendered).toContain("stale");
    expect(rendered).not.toMatch(/resume/i);
  });

  it("summarizes counts for a status line and says so when degraded", () => {
    const tree = createSocietyLaneTree({ clock: makeClock() });
    expect(formatSocietyLaneTreeLine(tree.summary())).toBe("");

    const hooks = createSocietyLaneTreeHooks(tree);
    hooks.beforeNode(nodeInput());
    hooks.beforeMemberTask(memberInput());
    hooks.afterMemberTask(memberTerminal());
    expect(formatSocietyLaneTreeLine(tree.summary())).toBe("2 lanes, 1 running, 1 done");

    tree.markDegraded("beforeNode: boom");
    expect(formatSocietyLaneTreeLine(tree.summary())).toContain("tree degraded");
  });

  it("bounds the store by evicting settled lanes, never a running one", () => {
    const tree = createSocietyLaneTree({ clock: makeClock(), maxLanes: 2 });
    const hooks = createSocietyLaneTreeHooks(tree);
    hooks.beforeNode(nodeInput());
    hooks.afterNode(nodeTerminal());
    hooks.beforeMemberTask(memberInput());
    hooks.beforeMemberTask(memberInput({ taskId: "task-2", subtaskId: "subtask-2" }));

    expect(tree.summary()).toMatchObject({ total: 2, running: 2 });
    expect(tree.lanes().every((lane) => lane.kind === "member")).toBe(true);
  });
});
