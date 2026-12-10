import { describe, expect, it } from "vitest";
import type { TaskTreeStatus, TaskTreeStatusNode, TaskTreeStatusNodeState } from "../task-tree-status-tool.js";
import {
  driveTaskTreeUntilDone,
  formatTaskTreeUntilDoneEvent,
  formatTaskTreeUntilDoneOutcomeLines,
  type TaskTreeUntilDoneEvent,
  type TaskTreeUntilDoneStepResult,
} from "./until-done.js";
import { withTaskTreeStillWorking } from "./until-done-command.js";

/** A status with the given node states, shaped like inspectTaskTreeStatus's (only the fields the loop reads). */
function status(states: Readonly<Record<string, readonly [TaskTreeStatusNodeState, "background" | "direct" | "society", string?]>>): TaskTreeStatus {
  const nodes = Object.entries(states).map(([id, [state, executionLane, taskId]]) => ({
    id, title: id, objective: id, role: "researcher", lane: "researcher", executionLane, dependsOn: [], state,
    ...(taskId !== undefined ? { taskId } : {}),
    ...(state === "merge_pending" && taskId !== undefined ? { mergeCommand: `/merge-task ${taskId}` } : {}),
  }) as TaskTreeStatusNode);
  const count = (state: string) => nodes.filter((node) => node.state === state).length;
  const done = count("done");
  return {
    complete: nodes.length > 0 && done === nodes.length,
    counts: {
      total: nodes.length, done, running: count("running"), failed: count("failed"), stale: count("stale"), cancelled: count("cancelled"),
      ready: count("ready"), waiting: count("waiting"), blocked: count("blocked"), mergePending: count("merge_pending"), remaining: nodes.length - done,
    },
    nodes,
    readyBackgroundNodes: nodes.filter((node) => node.state === "ready" && node.executionLane === "background"),
    readyDirectNodes: nodes.filter((node) => node.state === "ready" && node.executionLane === "direct"),
    readySocietyNodes: nodes.filter((node) => node.state === "ready" && node.executionLane === "society"),
    readySocietyParallelTeamRoutes: [],
    runningNodes: nodes.filter((node) => node.state === "running"),
    blockedNodes: nodes.filter((node) => ["blocked", "failed", "stale", "cancelled"].includes(node.state)),
    waitingNodes: nodes.filter((node) => node.state === "waiting"),
    mergePendingNodes: nodes.filter((node) => node.state === "merge_pending"),
  };
}

/** A scripted tree: each call to status() returns the current frame; step() and waits move to the next. */
function scripted(frames: readonly TaskTreeStatus[], steps: readonly TaskTreeUntilDoneStepResult[] = []) {
  let frame = 0;
  let stepIndex = 0;
  const events: TaskTreeUntilDoneEvent[] = [];
  let clock = 0;
  return {
    events,
    lines: () => events.map(formatTaskTreeUntilDoneEvent).join(""),
    deps: {
      status: () => frames[Math.min(frame, frames.length - 1)],
      step: async () => { frame += 1; return steps[stepIndex++] ?? { ok: true, stopReason: "background_started" }; },
      waitForLanes: async (ms: number) => { clock += ms; frame += 1; },
      emit: (event: TaskTreeUntilDoneEvent) => { events.push(event); },
      now: () => clock,
      sleep: async (ms: number) => { clock += ms; },
      heartbeatMs: 60_000,
      continueCommand: "/task-tree drive --until-done",
    },
    advance: (ms: number) => { clock += ms; },
  };
}

const limits = { budgetMs: 60_000, maxSteps: 10, pollMs: 1_000 };

describe("F-TREE-07 driveTaskTreeUntilDone: done only when every node is done; otherwise it says why it stopped", () => {
  it("drives three waves to done and prints one line per node state change, in order", async () => {
    const tree = scripted([
      status({ survey: ["running", "background", "bg-1"], check: ["waiting", "background"], final: ["waiting", "direct"] }),
      status({ survey: ["done", "background", "bg-1"], check: ["ready", "background"], final: ["waiting", "direct"] }),
      status({ survey: ["done", "background", "bg-1"], check: ["running", "background", "bg-2"], final: ["waiting", "direct"] }),
      status({ survey: ["done", "background", "bg-1"], check: ["done", "background", "bg-2"], final: ["ready", "direct"] }),
      status({ survey: ["done", "background", "bg-1"], check: ["done", "background", "bg-2"], final: ["done", "direct", "bg-3"] }),
    ]);
    const outcome = await driveTaskTreeUntilDone(tree.deps, limits, 0, 1);
    expect(outcome).toMatchObject({ done: true, stopReason: "complete", nodesDone: 3, nodesTotal: 3, steps: 3 });
    expect(outcome.continueCommand).toBeUndefined();
    const lines = tree.lines();
    expect(lines).toContain("survey: running -> done (bg-1)");
    expect(lines).toContain("step 2: starting check (background)");
    expect(lines).toContain("check: ready -> running (bg-2)");
    expect(lines).toContain("step 3: running final (direct)");
    expect(lines).toContain("final: ready -> done (bg-3)");
    expect(lines).toMatch(/^ {2}done · 3 of 3 nodes done · 3 steps · /mu);
    // Every line is printed when its change is seen: the order of the events is the order of the waves.
    expect(lines.indexOf("survey: running -> done")).toBeLessThan(lines.indexOf("check: ready -> running"));
  });

  it("the step budget stops it: not done, the running and waiting nodes, and the command that continues", async () => {
    const tree = scripted([
      status({ a: ["ready", "background"], b: ["waiting", "background"] }),
      status({ a: ["running", "background", "bg-1"], b: ["waiting", "background"] }),
      status({ a: ["done", "background", "bg-1"], b: ["ready", "background"] }),
    ]);
    const outcome = await driveTaskTreeUntilDone(tree.deps, { ...limits, maxSteps: 1 }, 0);
    expect(outcome).toMatchObject({ done: false, stopReason: "step_budget", steps: 1, continueCommand: "/task-tree drive --until-done" });
    const end = formatTaskTreeUntilDoneOutcomeLines(outcome).join("\n");
    expect(end).toMatch(/^ {2}not done · the step budget \(1 steps\) ran out · 1 of 2 nodes done/mu);
    expect(end).toMatch(/^ {4}ready {5}b \(background\)$/mu);
    expect(end).toMatch(/^ {4}continue {2}\/task-tree drive --until-done$/mu);
    expect(end).not.toMatch(/^ {2}done · /mu);
  });

  it("the time budget stops a wait on running lanes and names them", async () => {
    const running = status({ a: ["running", "background", "bg-1"], b: ["waiting", "background"] });
    const tree = scripted([running, running, running, running, running]);
    const outcome = await driveTaskTreeUntilDone(tree.deps, { ...limits, budgetMs: 3_000 }, 0);
    expect(outcome).toMatchObject({ done: false, stopReason: "time_budget", running: [{ id: "a", taskId: "bg-1" }], waiting: [{ id: "b" }] });
    expect(formatTaskTreeUntilDoneOutcomeLines(outcome).join("\n")).toMatch(/running {3}a \(bg-1\)/u);
  });

  it("a step that changes no node is a stall, never a loop: it stops with what the step said", async () => {
    const stuck = status({ a: ["ready", "background"] });
    const tree = scripted([stuck, stuck, stuck], [{ ok: true, stopReason: "background_started", detail: "a: dependency_base_conflict:bg-1 (x) + bg-2 (y)" }]);
    const outcome = await driveTaskTreeUntilDone(tree.deps, limits, 0);
    expect(outcome).toMatchObject({ done: false, stopReason: "stalled", steps: 1, detail: "a: dependency_base_conflict:bg-1 (x) + bg-2 (y)" });
    expect(formatTaskTreeUntilDoneOutcomeLines(outcome).join("\n")).toMatch(/why {7}a: dependency_base_conflict/u);
  });

  it("a dependency conflict names each unmerged lane it lists to merge first, never a bare drive that is refused again", async () => {
    const conflict = status({ left: ["merge_pending", "background", "bg-1"], right: ["merge_pending", "background", "bg-2"], join: ["ready", "background"] });
    const tree = scripted([conflict, conflict], [{ ok: false, stopReason: "step_failed", detail: "join: dependency_base_conflict:bg-1 (left) + bg-2 (right)" }]);
    const outcome = await driveTaskTreeUntilDone(tree.deps, limits, 0);
    expect(outcome).toMatchObject({ done: false, stopReason: "step_failed", continueCommand: "/merge-task bg-1, /merge-task bg-2, then /task-tree drive --until-done" });
    // After bg-1's merge the conflict is with the workspace that holds it: only bg-2 is left to merge.
    const afterOne = status({ left: ["done", "background", "bg-1"], right: ["merge_pending", "background", "bg-2"], join: ["ready", "background"] });
    const again = scripted([afterOne, afterOne], [{ ok: true, stopReason: "background_started", detail: "join: dependency_base_conflict:bg-2 (right) + the workspace, which holds the merge of bg-1" }]);
    const second = await driveTaskTreeUntilDone(again.deps, limits, 0);
    expect(second).toMatchObject({ stopReason: "stalled", continueCommand: "/merge-task bg-2, then /task-tree drive --until-done" });
    expect(formatTaskTreeUntilDoneOutcomeLines(second).join("\n")).toMatch(/^ {4}continue {2}\/merge-task bg-2, then \/task-tree drive --until-done$/mu);
  });

  it("a dependency whose changed checkout is gone names its /merge-task, never a bare drive that is refused again (N3)", async () => {
    const gone = status({ draft: ["merge_pending", "background", "bg-1"], check: ["ready", "background"] });
    const tree = scripted([gone, gone], [{ ok: false, stopReason: "step_failed", detail: "check: dependency_worktree_missing:bg-1" }]);
    const outcome = await driveTaskTreeUntilDone(tree.deps, limits, 0);
    expect(outcome).toMatchObject({ done: false, stopReason: "step_failed", continueCommand: "/merge-task bg-1, then /task-tree drive --until-done" });
    const end = formatTaskTreeUntilDoneOutcomeLines(outcome).join("\n");
    expect(end).toMatch(/^ {4}why {7}check: dependency_worktree_missing:bg-1$/mu);
    expect(end).toMatch(/^ {4}continue {2}\/merge-task bg-1, then \/task-tree drive --until-done$/mu);
    // Two gone dependencies, one of them no longer listed as merge-pending: each is named, in the refusal's order.
    const two = status({ a: ["merge_pending", "background", "bg-1"], b: ["done", "background", "bg-3"], c: ["ready", "background"] });
    const again = scripted([two, two], [{ ok: true, stopReason: "background_started", detail: "c: dependency_worktree_missing:bg-1,bg-3" }]);
    const second = await driveTaskTreeUntilDone(again.deps, limits, 0);
    expect(second).toMatchObject({ stopReason: "stalled", continueCommand: "/merge-task bg-1, /merge-task bg-3, then /task-tree drive --until-done" });
  });

  // M-A: a dependency made new files, its checkout is gone and its /merge-task was no_changes, so
  // the workspace lacks them. No command runs a done lane again; /code <its objective> redoes that node's work in the
  // workspace, and the lane then starts from it. Never a bare drive (refused again) and never a re-run of the task.
  it("a dependency whose new files no merge brought back names /code with that node's objective, then the drive (M-A)", async () => {
    const withObjective = (tree: TaskTreeStatus, id: string, objective: string): TaskTreeStatus =>
      ({ ...tree, nodes: tree.nodes.map((node) => node.id === id ? { ...node, objective } : node) });
    const lost = withObjective(status({ draft: ["done", "background", "bg-1"], check: ["ready", "background"] }), "draft", "Create NOTES.md\n  holding the token.");
    const tree = scripted([lost, lost], [{ ok: false, stopReason: "step_failed", detail: "check: dependency_new_files_missing:bg-1 (draft): 1 new file not in the workspace (NOTES.md)" }]);
    const outcome = await driveTaskTreeUntilDone(tree.deps, limits, 0);
    expect(outcome).toMatchObject({ done: false, stopReason: "step_failed", continueCommand: "/code Create NOTES.md holding the token., then /task-tree drive --until-done" });
    const end = formatTaskTreeUntilDoneOutcomeLines(outcome).join("\n");
    expect(end).toMatch(/^ {2}not done · a drive step failed · 1 of 2 nodes done · /mu);
    expect(end).toMatch(/^ {4}why {7}check: dependency_new_files_missing:bg-1 \(draft\): 1 new file not in the workspace \(NOTES\.md\)$/mu);
    expect(end).toMatch(/^ {4}continue {2}\/code Create NOTES\.md holding the token\., then \/task-tree drive --until-done$/mu);
    expect(end).not.toMatch(/\/merge-task|\/task-tree run/u);
    // Two such dependencies: one /code each, in the refusal's order.
    const two = withObjective(withObjective(status({ a: ["done", "background", "bg-1"], b: ["done", "background", "bg-3"], c: ["ready", "background"] }), "a", "Write a.md"), "b", "Write b.md and c.md");
    const again = scripted([two, two], [{ ok: false, stopReason: "step_failed", detail: "c: dependency_new_files_missing:bg-3 (b): 2 new files not in the workspace (b.md, c.md); bg-1 (a): 1 new file not in the workspace (a.md)" }]);
    const second = await driveTaskTreeUntilDone(again.deps, limits, 0);
    expect(second.continueCommand).toBe("/code Write b.md and c.md, /code Write a.md, then /task-tree drive --until-done");
  });

  // Lead ruling 255: `omega chat` in a subfolder of its repository. A /code in this chat cannot write a file outside the
  // subfolder, so a lane with such a file is redone by a chat at the repository root, whose path the refusal prints.
  it("a lost new file outside a subfolder workspace: continue starts a chat at the printed repository root for that lane's /code, then drives here", async () => {
    const withObjective = (tree: TaskTreeStatus, id: string, objective: string): TaskTreeStatus =>
      ({ ...tree, nodes: tree.nodes.map((node) => node.id === id ? { ...node, objective } : node) });
    const lost = withObjective(status({ draft: ["done", "background", "bg-1"], check: ["ready", "background"] }), "draft", "Create NOTES.md\n  holding the token.");
    const reason = "check: dependency_new_files_missing:bg-1 (draft): 1 new file not in the workspace, 1 outside it; paths from the repository root \"/work/project\" (NOTES.md)";
    const tree = scripted([lost, lost], [{ ok: false, stopReason: "step_failed", detail: reason }]);
    const outcome = await driveTaskTreeUntilDone(tree.deps, limits, 0);
    const line = "cd /work/project && omega chat, then in that chat /code Create NOTES.md holding the token., then in this chat /task-tree drive --until-done";
    expect(outcome).toMatchObject({ done: false, stopReason: "step_failed", detail: reason, continueCommand: line });
    const end = formatTaskTreeUntilDoneOutcomeLines(outcome).join("\n");
    expect(end).toContain(`    continue  ${line}`);
    expect(end).not.toMatch(/^ {4}continue {2}\/code /mu);
    // One lane inside the subfolder (its /code runs here), one outside (from the root); a root that needs quoting.
    const two = withObjective(withObjective(status({ a: ["done", "background", "bg-1"], b: ["done", "background", "bg-3"], c: ["ready", "background"] }), "a", "Write a.md"), "b", "Write NOTES.md");
    const mixed = "c: dependency_new_files_missing:bg-1 (a): 1 new file not in the workspace (a.md); bg-3 (b): 1 new file not in the workspace, 1 outside it; paths from the repository root \"/work/my project's\" (NOTES.md)";
    const again = scripted([two, two], [{ ok: false, stopReason: "step_failed", detail: mixed }]);
    expect((await driveTaskTreeUntilDone(again.deps, limits, 0)).continueCommand)
      .toBe("/code Write a.md, then cd '/work/my project'\\''s' && omega chat, then in that chat /code Write NOTES.md, then in this chat /task-tree drive --until-done");
  });

  it("a failed drive step stops it as step_failed with the failure text", async () => {
    const tree = scripted(
      [status({ a: ["ready", "direct"] }), status({ a: ["ready", "direct"] })],
      [{ ok: false, stopReason: "step_failed", detail: "direct runner unavailable" }],
    );
    const outcome = await driveTaskTreeUntilDone(tree.deps, limits, 0);
    expect(outcome).toMatchObject({ done: false, stopReason: "step_failed", detail: "direct runner unavailable" });
  });

  it("everything else done but a coder node waiting for merge review ends merge_pending with its /merge-task", async () => {
    const tree = scripted([status({ draft: ["merge_pending", "background", "bg-1"], check: ["done", "background", "bg-2"] })]);
    const outcome = await driveTaskTreeUntilDone(tree.deps, limits, 0);
    expect(outcome).toMatchObject({ done: false, stopReason: "merge_pending", continueCommand: "/merge-task bg-1, then /task-tree drive --until-done" });
    const end = formatTaskTreeUntilDoneOutcomeLines(outcome).join("\n");
    expect(end).toMatch(/not done · the rest waits for merge review · 1 of 2 nodes done/u);
    expect(end).toMatch(/merge {5}draft -> \/merge-task bg-1/u);
  });

  it("a failed node ends blocked, with how to see why and retry it", async () => {
    const tree = scripted([status({ a: ["failed", "background", "bg-1"], b: ["blocked", "background"] })]);
    const outcome = await driveTaskTreeUntilDone(tree.deps, limits, 0);
    expect(outcome).toMatchObject({ done: false, stopReason: "blocked", continueCommand: "/task bg-1 shows why; /resume-task bg-1, then /task-tree drive --until-done" });
  });

  it("the operator's stop ends it as cancelled at the next check", async () => {
    const controller = new AbortController();
    const running = status({ a: ["running", "background", "bg-1"] });
    const tree = scripted([running, running, running]);
    const outcome = await driveTaskTreeUntilDone({
      ...tree.deps,
      waitForLanes: async () => { controller.abort(); },
      signal: () => controller.signal,
    }, limits, 0);
    expect(outcome).toMatchObject({ done: false, stopReason: "cancelled", running: [{ id: "a" }] });
    expect(formatTaskTreeUntilDoneOutcomeLines(outcome).join("\n")).toMatch(/not done · you stopped it/u);
  });

  it("a long step is never silent: a still-working line every heartbeat while it runs", async () => {
    const frames = [status({ a: ["ready", "society"] }), status({ a: ["done", "society", "bg-1"] })];
    let frame = 0;
    const events: TaskTreeUntilDoneEvent[] = [];
    const outcome = await driveTaskTreeUntilDone({
      status: () => frames[frame]!,
      step: async () => { await new Promise((done) => setTimeout(done, 160)); frame = 1; return { ok: true, stopReason: "complete" }; },
      waitForLanes: async () => undefined,
      emit: (event) => { events.push(event); },
      heartbeatMs: 40,
      continueCommand: "/task-tree drive --until-done",
    }, limits, Date.now());
    expect(outcome.done).toBe(true);
    const working = events.filter((event) => event.kind === "working");
    expect(working.length).toBeGreaterThanOrEqual(2);
    expect(formatTaskTreeUntilDoneEvent(working[0]!)).toMatch(/step 1 still running: a \(society\)/u);
  });

  it("a lane that reads running with nothing to await does not spin: each check lets time pass", async () => {
    const running = status({ a: ["running", "background", "bg-1"] });
    let clock = 0;
    let checks = 0;
    const outcome = await driveTaskTreeUntilDone({
      status: () => running,
      step: async () => ({ ok: true }),
      waitForLanes: async () => { checks += 1; },
      emit: () => undefined,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      continueCommand: "/task-tree drive --until-done",
    }, { ...limits, budgetMs: 1_000 }, 0);
    expect(outcome.stopReason).toBe("time_budget");
    expect(checks).toBeLessThanOrEqual(6);
  });

  it("the bounded run or drive is never silent either: a still-working line every heartbeat while its one call runs, none with --json", async () => {
    const out: string[] = [];
    const io = { stdout: { write: (text: string) => { out.push(text); return true; } } } as never;
    const slow = () => new Promise<string>((done) => setTimeout(() => done("receipt"), 160));
    expect(await withTaskTreeStillWorking({ io }, false, "/task-tree drive", slow, 40)).toBe("receipt");
    expect(out.length).toBeGreaterThanOrEqual(2);
    expect(out[0]).toMatch(/^ {2}\+\d+ms {2}\/task-tree drive still working; it prints its receipt when it stops \(--until-done prints each step\)\n$/u);
    out.length = 0;
    expect(await withTaskTreeStillWorking({ io }, true, "/task-tree run", slow, 40)).toBe("receipt");
    expect(out).toEqual([]);
  });
});
