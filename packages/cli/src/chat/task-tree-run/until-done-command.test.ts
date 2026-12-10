import { describe, expect, it } from "vitest";
import type { JsonObject } from "@omega/core";
import type { ChatBackgroundTask } from "../background-tasks.js";
import { OMEGA_CHAT_TASK_DISPATCH_PROTOCOL } from "../task-tree-dispatch-tool.js";
import { originForTaskPlanNode } from "../task-tree-dispatch/receipts.js";
import type { ChatTaskTreeReceiptRecord } from "../task-tree-receipts-tool.js";
import { createTaskTreeSlashCommand } from "../task-tree-surface.js";
import type {
  TaskTreeOperatorDriveReceipt,
  TaskTreeOperatorRunReceipt,
  TaskTreeSlashCommandInput,
} from "../task-tree-surface/types.js";
import { OMEGA_CHAT_TASK_PLAN_PROTOCOL, TaskTreeCancelledError, type ChatTaskPlanNode } from "../task-tree-tool.js";

/**
 * F-TREE-07 — the end lines a bounded `/task-tree run` or `/task-tree drive` (no `--until-done`) adds to its
 * printed receipt describe the tree that command ran or drove, and name the command that really continues it.
 */

const AT = "2026-10-24T00:00:00.000Z";

const planNode = (id: string, dependsOn: readonly string[], role: ChatTaskPlanNode["role"], lane: ChatTaskPlanNode["lane"]): ChatTaskPlanNode => ({
  id, title: id, objective: `Do ${id}`, role, lane, dependsOn, successCriteria: ["ok"], expectedEvidence: ["evidence"],
});

function treeReceipt(id: string, rootTask: string, nodes: readonly ChatTaskPlanNode[]): ChatTaskTreeReceiptRecord {
  const dispatch: JsonObject = {
    ok: true, protocol: OMEGA_CHAT_TASK_DISPATCH_PROTOCOL, planProtocol: OMEGA_CHAT_TASK_PLAN_PROTOCOL, mode: "tree", task: rootTask, rationale: "r",
    nodes: nodes.map((node) => ({ ...node, dependsOn: [...node.dependsOn], successCriteria: [...node.successCriteria], expectedEvidence: [...node.expectedEvidence] })) as unknown as JsonObject[],
  };
  return { id, protocol: "omega-chat-task-tree-receipt/v0", tool: "dispatch_task_tree", createdAt: AT, turn: 1, runId: `run-${id}`, task: rootTask, nodeCount: nodes.length, receipt: dispatch };
}

function lane(taskId: string, rootTask: string, node: ChatTaskPlanNode, status: ChatBackgroundTask["status"], changed = false): ChatBackgroundTask {
  const origin = originForTaskPlanNode(rootTask, node);
  const worktree = changed ? { path: `/tmp/${taskId}`, branch: `omega/${taskId}`, baseRef: "HEAD", createdAt: AT, status: " M README.md", diffStat: " README.md | 2 +-" } : undefined;
  const scope = node.lane === "coder" ? "all" as const : "read-only" as const;
  return {
    id: taskId, target: node.lane, task: node.objective, status, startedAt: AT, carriedTurns: 1, promise: Promise.resolve(), origin,
    ...(worktree !== undefined ? { worktree } : {}),
    ...(status === "done" || status === "failed"
      ? {
          completedAt: AT,
          result: status === "done" ? "done" : "failed",
          artifact: { id: `artifact-${taskId}`, taskId, agent: node.lane, scope, task: node.objective, result: "done", createdAt: AT, carriedTurns: 1, origin, ...(worktree !== undefined ? { worktree } : {}) },
        }
      : {}),
  };
}

const EXECUTION = { chatTurnQueued: false, providerCalls: true, usesExistingToolRuntime: true, startsBackgroundLanes: true, mayUseSociety: true, mayUseElasticSociety: true } as const;
const SAFETY = { commandOnly: true, commandsNotExecutedByShell: true, usesToolRuntime: true, directShell: false, directWrites: false, mayStartBackgroundWork: true, downstreamApprovalsStillApply: true, liveNetwork: false } as const;

function runReceipt(task: string, fields: { ok: boolean; persistedReceipts: readonly string[]; error?: string; result?: unknown }): TaskTreeOperatorRunReceipt {
  return {
    ok: fields.ok, protocol: "omega-chat-task-tree-operator-run/v0", mode: "operator-run", command: "/task-tree run", task, route: "elastic",
    tool: "run_task_tree", toolAvailable: true, persistedReceipts: fields.persistedReceipts, receiptCount: 1, nextActions: [],
    ...(fields.error !== undefined ? { error: fields.error } : {}), ...(fields.result !== undefined ? { result: fields.result } : {}),
    execution: EXECUTION, safety: SAFETY,
  };
}

function driveReceipt(result: unknown): TaskTreeOperatorDriveReceipt {
  return {
    ok: true, protocol: "omega-chat-task-tree-operator-drive/v0", mode: "operator-drive", command: "/task-tree drive", selector: { latest: true },
    route: "elastic", tool: "drive_task_tree", toolAvailable: true, resultId: "drive-1", result, receiptCount: 1, nextActions: [],
    execution: { chatTurnQueued: false, providerCalls: true, usesExistingToolRuntime: true, mayStartBackgroundLanes: true, mayRunDirectNodes: true, mayUseSociety: true, mayUseElasticSociety: true },
    safety: SAFETY,
  } as TaskTreeOperatorDriveReceipt;
}

async function runCommand(line: string, input: Omit<TaskTreeSlashCommandInput, "io" | "json">): Promise<string> {
  const out: string[] = [];
  const command = createTaskTreeSlashCommand({ ...input, io: { stdout: { write: (text: string) => { out.push(text); return true; } } } as never, json: false });
  await command.run(line, { pendingTurnInput: undefined } as never);
  return out.join("");
}

const EARLIER = "Read the README";
const earlierNodes = [planNode("a", [], "researcher", "researcher"), planNode("b", ["a"], "researcher", "researcher")];

describe("F-TREE-07 a bounded /task-tree run describes only the tree it started", () => {
  it("a run that saved no tree, after an earlier tree finished, says not done and never prints the earlier tree's done line", async () => {
    const out = await runCommand("/task-tree run Check the README wording again", {
      getReceipts: () => [treeReceipt("tasktree-1", EARLIER, earlierNodes)],
      getBackgroundTasks: () => [lane("bg-1", EARLIER, earlierNodes[0]!, "done"), lane("bg-2", EARLIER, earlierNodes[1]!, "done")],
      runTaskTree: async (request) => ({ receipt: runReceipt(request.task, { ok: false, persistedReceipts: [], error: "Task-tree planning was cancelled before a plan was produced." }) }),
    });
    expect(out).toMatch(/task-tree run: not started/u);
    expect(out).toMatch(/^ {4}not done {2}this run saved no tree$/mu);
    expect(out).toMatch(/^ {4}continue {2}ask it as a normal turn$/mu);
    expect(out).not.toMatch(/\/task-tree run <task> again/u);
    expect(out).not.toMatch(/^\s+done\s+2 of 2 nodes done/mu);
  });

  it("a run that saved no tree, after an earlier tree that still runs, does not offer to drive that earlier tree", async () => {
    const out = await runCommand("/task-tree run Check the README wording again", {
      getReceipts: () => [treeReceipt("tasktree-1", EARLIER, earlierNodes)],
      getBackgroundTasks: () => [lane("bg-1", EARLIER, earlierNodes[0]!, "running")],
      runTaskTree: async (request) => ({ receipt: runReceipt(request.task, { ok: true, persistedReceipts: [], result: { ok: true, stopReason: "single_path" } }) }),
    });
    expect(out).toMatch(/^ {4}not done {2}this run saved no tree · stopped: single_path$/mu);
    expect(out).toMatch(/^ {4}continue {2}ask it as a normal turn$/mu);
    expect(out).not.toMatch(/\/task-tree drive --until-done|\/task-tree run <task> again/u);
    expect(out).not.toMatch(/0 of 2 nodes done/u);
  });

  // N1 (SOC-T1-CLI repair check, lead ruling 196): Esc after dispatch throws TaskTreeCancelledError("dispatch"|"drive")
  // naming the lanes that had started; the run saves no receipt, and only the stop's message reaches it (`error`).
  const stoppedRun = (error: string) => async (request: { task: string }) => ({
    receipt: runReceipt(request.task, { ok: false, persistedReceipts: [], error }),
  });

  it("a run stopped after dispatch with a lane still running says it saved no tree and continues with /tasks, never a re-run that starts a second copy", async () => {
    for (const stop of [new TaskTreeCancelledError("drive", ["bg-4"]), new TaskTreeCancelledError("dispatch", ["bg-4", "bg-5"])]) {
      const out = await runCommand("/task-tree run Check the README wording again", {
        getReceipts: () => [treeReceipt("tasktree-1", EARLIER, earlierNodes)],
        getBackgroundTasks: () => [lane("bg-1", EARLIER, earlierNodes[0]!, "done"), lane("bg-2", EARLIER, earlierNodes[1]!, "done")],
        runTaskTree: stoppedRun(stop.message),
      });
      expect(out).toContain(stop.message);
      expect(out).toMatch(/^ {4}not done {2}this run saved no tree$/mu);
      expect(out).toMatch(/^ {4}continue {2}\/tasks$/mu);
      expect(out).not.toMatch(/started no tree/u);
      expect(out).not.toMatch(/\/task-tree run <task> again/u);
      expect(out).not.toMatch(/^\s+done\s+2 of 2 nodes done/mu);
    }
  });

  it("a run stopped before any lane started may be asked as a normal turn: nothing of it ran", async () => {
    for (const stop of [new TaskTreeCancelledError("planning"), new TaskTreeCancelledError("dispatch", [])]) {
      const out = await runCommand("/task-tree run Check the README wording again", {
        getReceipts: () => [],
        getBackgroundTasks: () => [],
        runTaskTree: stoppedRun(stop.message),
      });
      expect(out).toMatch(/^ {4}not done {2}this run saved no tree$/mu);
      expect(out).toMatch(/^ {4}continue {2}ask it as a normal turn$/mu);
      // Lead ruling 217 (ruling 196 widened): no remedy line points at running the task again.
      expect(out).not.toMatch(/\/task-tree run <task> again/u);
    }
  });

  // A run raises TaskTreeCancelledError("drive", []) only after its dispatch started lanes (task-tree-run/run.ts hands
  // the signal to the drive in its startedCount > 0 branch): every lane it started had settled when the stop landed.
  // Lead ruling 217 widens ruling 196: their results are in /tasks, and running the task again would redo them, so
  // this stop continues with /tasks too (SOC-T1-CLI-b verify H-A; this test flipped).
  it("a run whose lanes started and settled before the stop continues with /tasks, never a re-run, bounded and --until-done", async () => {
    const stop = new TaskTreeCancelledError("drive", []);
    const task = "Check the README wording again";
    const settled = [lane("bg-4", task, planNode("a", [], "researcher", "researcher"), "done")];
    const bounded = await runCommand(`/task-tree run ${task}`, {
      getReceipts: () => [],
      getBackgroundTasks: () => settled,
      runTaskTree: stoppedRun(stop.message),
    });
    expect(bounded).toContain("Nothing it started is still running.");
    expect(bounded).toMatch(/^ {4}not done {2}this run saved no tree$/mu);
    expect(bounded).toMatch(/^ {4}continue {2}\/tasks$/mu);
    expect(bounded).not.toMatch(/ask it as a normal turn|\/task-tree run <task> again/u);
    const untilDone = await runCommand(`/task-tree run ${task} --until-done`, {
      getReceipts: () => [],
      getBackgroundTasks: () => settled,
      runTaskTree: stoppedRun(stop.message),
      driveTaskTree: async () => { throw new Error("a run that saved no tree is never driven"); },
    });
    expect(untilDone).toMatch(/^ {2}not done · the run saved no tree · /mu);
    expect(untilDone).toMatch(/^ {4}continue {2}\/tasks$/mu);
    expect(untilDone).not.toMatch(/ask it as a normal turn|\/task-tree run <task> again/u);
  });

  it("--until-done stopped after dispatch with a lane still running: not done, the stop on its why line, continue /tasks", async () => {
    const stop = new TaskTreeCancelledError("drive", ["bg-4"]);
    const out = await runCommand("/task-tree run Check the README wording again --until-done", {
      getReceipts: () => [treeReceipt("tasktree-1", EARLIER, earlierNodes)],
      getBackgroundTasks: () => [lane("bg-1", EARLIER, earlierNodes[0]!, "done"), lane("bg-2", EARLIER, earlierNodes[1]!, "done")],
      runTaskTree: stoppedRun(stop.message),
      driveTaskTree: async () => { throw new Error("a run that saved no tree is never driven"); },
    });
    expect(out).toMatch(/^ {2}not done · the run saved no tree · /mu);
    expect(out).toMatch(new RegExp(`^ {4}why {7}${stop.message.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`, "mu"));
    expect(out).toMatch(/^ {4}continue {2}\/tasks$/mu);
    expect(out).not.toMatch(/did not start a tree|\/task-tree run <task> again/u);
  });

  it("a run that persisted its own tree describes that tree, not the earlier one", async () => {
    const NEW = "Reword the README";
    const newNodes = [planNode("draft", [], "researcher", "researcher"), planNode("check", ["draft"], "researcher", "researcher")];
    const out = await runCommand(`/task-tree run ${NEW}`, {
      getReceipts: () => [treeReceipt("tasktree-1", EARLIER, earlierNodes), treeReceipt("tasktree-2", NEW, newNodes)],
      getBackgroundTasks: () => [
        lane("bg-1", EARLIER, earlierNodes[0]!, "done"), lane("bg-2", EARLIER, earlierNodes[1]!, "done"), lane("bg-3", NEW, newNodes[0]!, "running"),
      ],
      runTaskTree: async (request) => ({ receipt: runReceipt(request.task, { ok: true, persistedReceipts: ["tasktree-2"], result: { ok: true, stopReason: "drive_waiting_or_running" } }) }),
    });
    expect(out).toMatch(/^ {4}not done {2}0 of 2 nodes done · stopped: drive_waiting_or_running$/mu);
    expect(out).toMatch(/^ {4}running {3}draft \(bg-3\)$/mu);
    expect(out).toMatch(/^ {4}continue {2}\/task-tree drive --until-done$/mu);
    expect(out).not.toMatch(/^\s+done\s+2 of 2 nodes done/mu);
  });
});

describe("F-TREE-07 a bounded /task-tree drive names the command that continues it", () => {
  const TREE = "Write and check NOTE.md";
  const draft = planNode("draft", [], "coder", "coder");
  const sum = planNode("sum", ["draft"], "researcher", "researcher");
  const receipts = () => [treeReceipt("tasktree-9", TREE, [draft, sum])];

  it("a drive that stops at merge review says to merge first (the drive's merge_pending, as the run's drive_merge_pending)", async () => {
    const out = await runCommand("/task-tree drive", {
      getReceipts: receipts,
      getBackgroundTasks: () => [lane("bg-1", TREE, draft, "done", true), lane("bg-2", TREE, sum, "done")],
      driveTaskTree: async () => ({ receipt: driveReceipt({ ok: true, stopReason: "merge_pending" }) }),
    });
    expect(out).toMatch(/^ {4}not done {2}1 of 2 nodes done · stopped: merge_pending$/mu);
    expect(out).toMatch(/^ {4}merge {5}draft -> \/merge-task bg-1$/mu);
    expect(out).toMatch(/^ {4}continue {2}\/merge-task bg-1, then \/task-tree drive --until-done$/mu);
  });

  it("a drive that stops blocked on a failed lane says how to see why and retry it (the drive's blocked)", async () => {
    const out = await runCommand("/task-tree drive", {
      getReceipts: receipts,
      getBackgroundTasks: () => [lane("bg-1", TREE, draft, "failed")],
      driveTaskTree: async () => ({ receipt: driveReceipt({ ok: true, stopReason: "blocked" }) }),
    });
    expect(out).toMatch(/stopped: blocked$/mu);
    expect(out).toMatch(/^ {4}continue {2}\/task bg-1 shows why; \/resume-task bg-1, then \/task-tree drive --until-done$/mu);
  });

  it("a drive whose lane start was refused for a dependency conflict names both merges, not a drive that is refused again", async () => {
    const left = planNode("left", [], "coder", "coder");
    const right = planNode("right", [], "coder", "coder");
    const join = planNode("join", ["left", "right"], "reviewer", "coder");
    const reason = "dependency_base_conflict:bg-1 (left) + bg-2 (right)";
    const out = await runCommand("/task-tree drive", {
      getReceipts: () => [treeReceipt("tasktree-5", TREE, [left, right, join])],
      getBackgroundTasks: () => [lane("bg-1", TREE, left, "done", true), lane("bg-2", TREE, right, "done", true)],
      driveTaskTree: async () => ({
        receipt: driveReceipt({
          ok: false, stopReason: "step_failed",
          steps: [{ index: 1, phase: "background", result: { ok: false, phase: "background", result: { ok: false, startedCount: 0, failedCount: 1, failed: [{ nodeId: "join", title: "join", lane: "coder", reason }] } } }],
        }),
      }),
    });
    expect(out).toMatch(/^ {4}ready {5}join \(background\)$/mu);
    expect(out).toMatch(/^ {4}continue {2}\/merge-task bg-1, \/merge-task bg-2, then \/task-tree drive --until-done$/mu);
  });

  it("a drive whose lane start was refused because a dependency's checkout is gone names that lane's /merge-task, not a drive that is refused again (N3)", async () => {
    const check = planNode("check", ["draft"], "reviewer", "coder");
    const out = await runCommand("/task-tree drive", {
      getReceipts: () => [treeReceipt("tasktree-6", TREE, [draft, check])],
      getBackgroundTasks: () => [lane("bg-1", TREE, draft, "done", true)],
      driveTaskTree: async () => ({
        receipt: driveReceipt({
          ok: false, stopReason: "step_failed",
          steps: [{ index: 1, phase: "background", result: { ok: false, phase: "background", result: { ok: false, startedCount: 0, failedCount: 1, failed: [{ nodeId: "check", title: "check", lane: "coder", reason: "dependency_worktree_missing:bg-1" }] } } }],
        }),
      }),
    });
    expect(out).toMatch(/^ {4}merge {5}draft -> \/merge-task bg-1$/mu);
    expect(out).toMatch(/^ {4}continue {2}\/merge-task bg-1, then \/task-tree drive --until-done$/mu);
  });

  it("a drive whose lane start was refused because a merged dependency's new files are not in the workspace names /code with that node's objective, then the drive (M-A)", async () => {
    const check = planNode("check", ["draft"], "reviewer", "coder");
    const reason = "dependency_new_files_missing:bg-1 (draft): 1 new file not in the workspace (NOTE.md)";
    const merged: ChatBackgroundTask = {
      ...lane("bg-1", TREE, draft, "done"),
      artifact: {
        id: "artifact-bg-1", taskId: "bg-1", agent: "coder", scope: "all", task: draft.objective, result: "done", createdAt: AT, carriedTurns: 1,
        origin: originForTaskPlanNode(TREE, draft),
        worktree: { path: "/tmp/gone-bg-1", branch: "omega/bg-1", baseRef: "HEAD", createdAt: AT, status: "?? NOTE.md" },
        mergeReceipts: [{ id: "merge-bg-1-2", artifactId: "artifact-bg-1", taskId: "bg-1", mergedAt: AT, turn: 2, status: "no_changes", edits: [] }],
      },
    };
    const out = await runCommand("/task-tree drive", {
      getReceipts: () => [treeReceipt("tasktree-7", TREE, [draft, check])],
      getBackgroundTasks: () => [merged],
      driveTaskTree: async () => ({
        receipt: driveReceipt({
          ok: false, stopReason: "step_failed",
          steps: [{ index: 1, phase: "background", result: { ok: false, phase: "background", result: { ok: false, startedCount: 0, failedCount: 1, failed: [{ nodeId: "check", title: "check", lane: "coder", reason }] } } }],
        }),
      }),
    });
    expect(out).toMatch(/^ {4}not done {2}1 of 2 nodes done · stopped: step_failed$/mu);
    expect(out).toMatch(/^ {4}ready {5}check \(background\)$/mu);
    expect(out).toMatch(/^ {4}continue {2}\/code Do draft, then \/task-tree drive --until-done$/mu);
    expect(out).not.toMatch(/^\s+done\s{2}/mu);
  });

  it("the bounded drive after a refusal for a new file outside a subfolder workspace names the chat at the repository root for that /code", async () => {
    const check = planNode("check", ["draft"], "reviewer", "coder");
    const reason = "dependency_new_files_missing:bg-1 (draft): 1 new file not in the workspace, 1 outside it; paths from the repository root \"/work/project\" (NOTE.md)";
    const merged: ChatBackgroundTask = {
      ...lane("bg-1", TREE, draft, "done"),
      artifact: {
        id: "artifact-bg-1", taskId: "bg-1", agent: "coder", scope: "all", task: draft.objective, result: "done", createdAt: AT, carriedTurns: 1,
        origin: originForTaskPlanNode(TREE, draft),
        worktree: { path: "/tmp/gone-bg-1", branch: "omega/bg-1", baseRef: "HEAD", createdAt: AT, status: "?? NOTE.md" },
        mergeReceipts: [{ id: "merge-bg-1-2", artifactId: "artifact-bg-1", taskId: "bg-1", mergedAt: AT, turn: 2, status: "no_changes", edits: [] }],
      },
    };
    const out = await runCommand("/task-tree drive", {
      getReceipts: () => [treeReceipt("tasktree-7", TREE, [draft, check])],
      getBackgroundTasks: () => [merged],
      driveTaskTree: async () => ({
        receipt: driveReceipt({
          ok: false, stopReason: "step_failed",
          steps: [{ index: 1, phase: "background", result: { ok: false, phase: "background", result: { ok: false, startedCount: 0, failedCount: 1, failed: [{ nodeId: "check", title: "check", lane: "coder", reason }] } } }],
        }),
      }),
    });
    expect(out).toMatch(/^ {4}not done {2}1 of 2 nodes done · stopped: step_failed$/mu);
    expect(out).toMatch(/^ {4}continue {2}cd \/work\/project && omega chat, then in that chat \/code Do draft, then in this chat \/task-tree drive --until-done$/mu);
    expect(out).not.toMatch(/^ {4}continue {2}\/code /mu);
  });
});
