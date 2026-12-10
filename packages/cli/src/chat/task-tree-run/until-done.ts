import type { TaskTreeStatus, TaskTreeStatusNode } from "../task-tree-status-tool.js";

/**
 * F-TREE-07 — `/task-tree run|drive --until-done`: keep driving a task tree as its lanes settle, inside a
 * time budget and a step budget, and print one line per node state change while it does.
 *
 * The bounded run waited at most 2 s, stopped after the first wave and printed one block at the end, so a
 * real-model tree read `nodes=0/4 done` and a later drive printed nothing for minutes. This loop never
 * blocks without output: each node state change is a line, each step says what it starts before it runs,
 * a quiet wait or a long step prints a still-working line, and the end is either `done` (every node done)
 * or `not done` with the reason, what is still running and the command that continues it.
 */

export const OMEGA_CHAT_TASK_TREE_UNTIL_DONE_PROTOCOL = "omega-chat-task-tree-until-done/v0" as const;

/** Default `--budget-ms`: 15 minutes. */
export const TASK_TREE_UNTIL_DONE_DEFAULT_BUDGET_MS = 15 * 60_000;
/** Largest `--budget-ms`: 4 hours. */
export const TASK_TREE_UNTIL_DONE_MAX_BUDGET_MS = 4 * 60 * 60_000;
/** Default total steps of one `--until-done` run (`--max-steps`). */
export const TASK_TREE_UNTIL_DONE_DEFAULT_MAX_STEPS = 24;
/** Largest `--max-steps` with `--until-done`. */
export const TASK_TREE_UNTIL_DONE_MAX_STEPS = 100;
/** Default longest single wait for running lanes between checks (`--wait-ms`). */
export const TASK_TREE_UNTIL_DONE_DEFAULT_POLL_MS = 1_000;
/** Largest `--wait-ms` with `--until-done`. */
export const TASK_TREE_UNTIL_DONE_MAX_POLL_MS = 10_000;
/** A still-working line after this long with no other output. */
export const TASK_TREE_UNTIL_DONE_HEARTBEAT_MS = 15_000;

export type TaskTreeUntilDoneStopReason =
  /** Every node is done. The only reason `done` is printed. */
  | "complete"
  /** Nothing else can run: the rest waits for `/merge-task`. */
  | "merge_pending"
  /** A node failed, went stale or was cancelled, so the nodes after it cannot start. */
  | "blocked"
  /** A drive step failed. */
  | "step_failed"
  /** A step ran and no node changed state, or nothing can run and nothing is running. */
  | "stalled"
  /** `--budget-ms` ran out. */
  | "time_budget"
  /** `--max-steps` ran out. */
  | "step_budget"
  /** The operator stopped the command. */
  | "cancelled"
  /** The tree's receipt could not be read. */
  | "tree_unavailable"
  /**
   * `/task-tree run` saved no tree: the planner chose a single path, the run failed, or it was stopped before
   * its tree was saved (lanes it had already started keep running; the `continue` line is then `/tasks`).
   */
  | "not_started";

export interface TaskTreeUntilDoneLimits {
  readonly budgetMs: number;
  readonly maxSteps: number;
  readonly pollMs: number;
}

export interface TaskTreeUntilDoneStepResult {
  readonly ok: boolean;
  /** The drive's stop reason, e.g. `background_started`, `step_failed`. */
  readonly stopReason?: string;
  /** What failed, when something did. */
  readonly detail?: string;
}

export interface TaskTreeUntilDoneNodeRef {
  readonly id: string;
  readonly state: string;
  readonly lane: string;
  readonly taskId?: string;
  readonly reason?: string;
  readonly mergeCommand?: string;
}

export interface TaskTreeUntilDoneOutcome {
  readonly protocol: typeof OMEGA_CHAT_TASK_TREE_UNTIL_DONE_PROTOCOL;
  /** True only when every node of the tree is done. */
  readonly done: boolean;
  readonly stopReason: TaskTreeUntilDoneStopReason;
  readonly detail?: string;
  readonly receiptId?: string;
  readonly elapsedMs: number;
  readonly steps: number;
  readonly budgetMs: number;
  readonly maxSteps: number;
  readonly nodesDone: number;
  readonly nodesTotal: number;
  readonly running: readonly TaskTreeUntilDoneNodeRef[];
  readonly ready: readonly TaskTreeUntilDoneNodeRef[];
  readonly waiting: readonly TaskTreeUntilDoneNodeRef[];
  readonly mergePending: readonly TaskTreeUntilDoneNodeRef[];
  readonly blocked: readonly TaskTreeUntilDoneNodeRef[];
  /** The command that continues the tree, when it is not done. */
  readonly continueCommand?: string;
}

export type TaskTreeUntilDoneEvent =
  | { readonly kind: "node"; readonly elapsedMs: number; readonly node: TaskTreeUntilDoneNodeRef; readonly from?: string }
  | { readonly kind: "step"; readonly elapsedMs: number; readonly index: number; readonly lane: string; readonly nodeIds: readonly string[] }
  | { readonly kind: "working"; readonly elapsedMs: number; readonly activity: string }
  | { readonly kind: "outcome"; readonly elapsedMs: number; readonly outcome: TaskTreeUntilDoneOutcome };

export interface TaskTreeUntilDoneDeps {
  /** The tree's live state: its receipt read against the session's lanes. */
  readonly status: () => TaskTreeStatus | undefined;
  /** One drive step (one advance) of the tree. */
  readonly step: () => Promise<TaskTreeUntilDoneStepResult>;
  /** Waits up to `maxMs` for running lanes; resolves early when they all settle. */
  readonly waitForLanes: (maxMs: number) => Promise<void>;
  readonly emit: (event: TaskTreeUntilDoneEvent) => void;
  readonly signal?: () => AbortSignal | undefined;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly heartbeatMs?: number;
  /** The command that continues this tree, e.g. `/task-tree drive --until-done`. */
  readonly continueCommand: string;
  readonly receiptId?: string;
}

/**
 * Drives the tree until it is done or a limit stops it, emitting one `node` event per state change.
 * `startedAtMs` and `stepsSoFar` let a run count its planning and dispatch against the same budgets.
 */
export async function driveTaskTreeUntilDone(
  deps: TaskTreeUntilDoneDeps,
  limits: TaskTreeUntilDoneLimits,
  startedAtMs: number,
  stepsSoFar = 0,
): Promise<TaskTreeUntilDoneOutcome> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const heartbeatMs = deps.heartbeatMs ?? TASK_TREE_UNTIL_DONE_HEARTBEAT_MS;
  const elapsed = (): number => now() - startedAtMs;
  const seen = new Map<string, string>();
  let lastOutputAt = now();
  let steps = stepsSoFar;
  const emit = (event: TaskTreeUntilDoneEvent): void => {
    lastOutputAt = now();
    deps.emit(event);
  };
  const observe = (status: TaskTreeStatus | undefined): void => {
    for (const node of status?.nodes ?? []) {
      const before = seen.get(node.id);
      if (before === node.state) continue;
      seen.set(node.id, node.state);
      emit({ kind: "node", elapsedMs: elapsed(), node: nodeRef(node), ...(before !== undefined ? { from: before } : {}) });
    }
  };
  const finish = (
    stopReason: TaskTreeUntilDoneStopReason,
    status: TaskTreeStatus | undefined,
    detail?: string,
  ): TaskTreeUntilDoneOutcome => {
    const outcome = taskTreeUntilDoneOutcome({
      stopReason, status, elapsedMs: elapsed(), steps, limits,
      continueCommand: deps.continueCommand,
      ...(detail !== undefined ? { detail } : {}),
      ...(deps.receiptId !== undefined ? { receiptId: deps.receiptId } : {}),
    });
    emit({ kind: "outcome", elapsedMs: outcome.elapsedMs, outcome });
    return outcome;
  };
  const cancelled = (): boolean => deps.signal?.()?.aborted === true;

  for (;;) {
    const status = deps.status();
    if (status === undefined) return finish("tree_unavailable", undefined);
    observe(status);
    if (status.complete) return finish("complete", status);
    if (cancelled()) return finish("cancelled", status);
    const next = nextStep(status);
    if (next !== undefined) {
      if (steps >= limits.maxSteps) return finish("step_budget", status);
      if (elapsed() >= limits.budgetMs) return finish("time_budget", status);
      steps += 1;
      emit({ kind: "step", elapsedMs: elapsed(), index: steps, lane: next.lane, nodeIds: next.nodeIds });
      const before = stateSignature(status);
      const ticker = setInterval(() => {
        emit({ kind: "working", elapsedMs: elapsed(), activity: `step ${steps} still running: ${next.nodeIds.join(", ")} (${next.lane})` });
      }, heartbeatMs);
      ticker.unref?.();
      let result: TaskTreeUntilDoneStepResult;
      try {
        result = await deps.step();
      } catch (error) {
        result = { ok: false, detail: error instanceof Error ? error.message : String(error) };
      } finally {
        clearInterval(ticker);
      }
      const after = deps.status();
      observe(after);
      if (cancelled()) return finish("cancelled", after);
      if (after?.complete === true) return finish("complete", after);
      if (!result.ok || result.stopReason === "step_failed") {
        return finish("step_failed", after, result.detail ?? result.stopReason);
      }
      if (after !== undefined && stateSignature(after) === before) {
        return finish("stalled", after, result.detail ?? (result.stopReason !== undefined ? `the step ended ${result.stopReason} and no node changed state` : undefined));
      }
      continue;
    }
    if (status.runningNodes.length > 0) {
      if (elapsed() >= limits.budgetMs) return finish("time_budget", status);
      const slice = Math.max(1, Math.min(limits.pollMs, limits.budgetMs - elapsed()));
      const waitedFrom = now();
      await deps.waitForLanes(slice);
      // A lane record can read "running" with nothing left to await (restored from an earlier session):
      // never spin; let at least a short time pass per check.
      if (now() - waitedFrom < Math.min(slice, 200)) await sleep(Math.min(slice, 200));
      if (now() - lastOutputAt >= heartbeatMs) {
        emit({ kind: "working", elapsedMs: elapsed(), activity: `still running: ${status.runningNodes.map(nodeLabel).join(", ")}` });
      }
      continue;
    }
    if (status.blockedNodes.length > 0) return finish("blocked", status);
    if (status.mergePendingNodes.length > 0) return finish("merge_pending", status);
    return finish("stalled", status, "no node can run and none is running");
  }
}

/** The outcome for a tree in `status`, for a `--until-done` stop and for the bounded run's honest end lines. */
export function taskTreeUntilDoneOutcome(input: {
  readonly stopReason: TaskTreeUntilDoneStopReason;
  readonly status: TaskTreeStatus | undefined;
  readonly elapsedMs: number;
  readonly steps: number;
  readonly limits: TaskTreeUntilDoneLimits;
  readonly continueCommand: string;
  readonly detail?: string;
  readonly receiptId?: string;
}): TaskTreeUntilDoneOutcome {
  const status = input.status;
  const done = status?.complete === true;
  const mergePending = (status?.mergePendingNodes ?? []).map(nodeRef);
  const blocked = (status?.blockedNodes ?? []).map(nodeRef);
  return {
    protocol: OMEGA_CHAT_TASK_TREE_UNTIL_DONE_PROTOCOL,
    done,
    stopReason: done ? "complete" : input.stopReason === "complete" ? "stalled" : input.stopReason,
    ...(input.detail !== undefined ? { detail: input.detail } : {}),
    ...(input.receiptId !== undefined ? { receiptId: input.receiptId } : {}),
    elapsedMs: input.elapsedMs,
    steps: input.steps,
    budgetMs: input.limits.budgetMs,
    maxSteps: input.limits.maxSteps,
    nodesDone: status?.counts.done ?? 0,
    nodesTotal: status?.counts.total ?? 0,
    running: (status?.runningNodes ?? []).map(nodeRef),
    ready: (status?.nodes ?? []).filter((node) => node.state === "ready").map(nodeRef),
    waiting: (status?.waitingNodes ?? []).map(nodeRef),
    mergePending,
    blocked,
    ...(done ? {} : { continueCommand: continueCommandFor(input.stopReason, input.continueCommand, mergePending, blocked, input.detail, status?.nodes ?? []) }),
  };
}

/** Human lines for one event; the outcome's lines end the command's output. */
export function formatTaskTreeUntilDoneEvent(event: TaskTreeUntilDoneEvent): string {
  const at = `  +${formatSeconds(event.elapsedMs)}`.padEnd(9);
  switch (event.kind) {
    case "node": {
      const change = event.from !== undefined ? `${event.from} -> ${event.node.state}` : event.node.state;
      const task = event.node.taskId !== undefined ? ` (${event.node.taskId})` : "";
      const merge = event.node.state === "merge_pending" && event.node.mergeCommand !== undefined ? ` · ${event.node.mergeCommand}` : "";
      return `${at}${event.node.id}: ${change}${task}${merge}\n`;
    }
    case "step":
      return `${at}step ${event.index}: ${event.lane === "background" ? "starting" : "running"} ${event.nodeIds.join(", ")} (${event.lane})\n`;
    case "working":
      return `${at}${event.activity}\n`;
    case "outcome":
      return `${formatTaskTreeUntilDoneOutcomeLines(event.outcome).join("\n")}\n\n`;
  }
}

/** The end of an `--until-done` run: `done · …` only when every node is done, else `not done · <why> · …` and the state lines. */
export function formatTaskTreeUntilDoneOutcomeLines(outcome: TaskTreeUntilDoneOutcome): string[] {
  const nodes = `${outcome.nodesDone} of ${outcome.nodesTotal} nodes done`;
  const took = `${outcome.steps} step${outcome.steps === 1 ? "" : "s"} · ${formatDuration(outcome.elapsedMs)}`;
  if (outcome.done) {
    return ["", `  done · ${nodes} · ${took}`];
  }
  return [
    "",
    `  not done · ${stopReasonText(outcome)} · ${nodes} · ${took}`,
    ...(outcome.detail !== undefined ? [`    why       ${outcome.detail}`] : []),
    ...taskTreeStateLines(outcome),
  ];
}

/** `running`, `ready`, `waiting`, `merge`, `blocked` and `continue` lines for a tree that is not done. */
export function taskTreeStateLines(outcome: Pick<
  TaskTreeUntilDoneOutcome,
  "running" | "ready" | "waiting" | "mergePending" | "blocked" | "continueCommand"
>): string[] {
  return [
    ...(outcome.running.length > 0 ? [`    running   ${outcome.running.map(nodeLabel).join(", ")}`] : []),
    ...(outcome.running.length > 0 ? ["    note      running lanes keep going in the background; /tasks lists them"] : []),
    ...(outcome.ready.length > 0 ? [`    ready     ${outcome.ready.map((node) => `${node.id} (${node.lane})`).join(", ")}`] : []),
    ...(outcome.waiting.length > 0 ? [`    waiting   ${outcome.waiting.map((node) => node.id).join(", ")}`] : []),
    ...(outcome.mergePending.length > 0
      ? [`    merge     ${outcome.mergePending.map((node) => `${node.id} -> ${node.mergeCommand ?? (node.taskId !== undefined ? `/merge-task ${node.taskId}` : "/tasks")}`).join(", ")}`]
      : []),
    ...(outcome.blocked.length > 0
      ? [`    blocked   ${outcome.blocked.map((node) => `${node.id} (${node.state}${node.taskId !== undefined ? `, ${node.taskId}` : ""}${node.reason !== undefined && node.state === "blocked" ? `: ${node.reason}` : ""})`).join(", ")}`]
      : []),
    ...(outcome.continueCommand !== undefined ? [`    continue  ${outcome.continueCommand}`] : []),
  ];
}

export function formatTaskTreeUntilDoneHeader(input: {
  readonly command: "/task-tree run" | "/task-tree drive";
  readonly route: string;
  readonly limits: TaskTreeUntilDoneLimits;
}): string {
  return `\n  ${input.command} --until-done · route=${input.route} · budget ${formatDuration(input.limits.budgetMs)} · at most ${input.limits.maxSteps} steps\n`;
}

/** A duration as a person reads it: `500ms`, `1.5s`, `90s`, `15m`. */
export function formatDuration(ms: number): string {
  if (ms < 1_000) return `${Math.round(Math.max(0, ms))}ms`;
  if (ms < 120_000) return `${formatSeconds(ms)}`;
  const minutes = Math.round(ms / 6_000) / 10;
  return `${Number.isInteger(minutes) ? minutes.toFixed(0) : minutes.toFixed(1)}m`;
}

function formatSeconds(ms: number): string {
  const seconds = Math.round(Math.max(0, ms) / 100) / 10;
  return `${Number.isInteger(seconds) ? seconds.toFixed(0) : seconds.toFixed(1)}s`;
}

function stopReasonText(outcome: TaskTreeUntilDoneOutcome): string {
  switch (outcome.stopReason) {
    case "time_budget":
      return `the time budget (${formatDuration(outcome.budgetMs)}) ran out`;
    case "step_budget":
      return `the step budget (${outcome.maxSteps} steps) ran out`;
    case "merge_pending":
      return "the rest waits for merge review";
    case "blocked":
      return "a node failed, went stale or was cancelled, so the nodes after it cannot start";
    case "step_failed":
      return "a drive step failed";
    case "cancelled":
      return "you stopped it";
    case "tree_unavailable":
      return "its task-tree receipt could not be read";
    case "not_started":
      return "the run saved no tree";
    case "stalled":
    case "complete":
      return "no node could advance";
  }
}

function continueCommandFor(
  reason: TaskTreeUntilDoneStopReason,
  drive: string,
  mergePending: readonly TaskTreeUntilDoneNodeRef[],
  blocked: readonly TaskTreeUntilDoneNodeRef[],
  detail: string | undefined,
  nodes: readonly TaskTreeStatusNode[],
): string {
  if (reason === "tree_unavailable") return "/task-tree --json";
  if (reason === "merge_pending" && mergePending.length > 0) {
    return `${mergePending.map(mergeCommandOf).join(", ")}, then ${drive}`;
  }
  if (reason === "blocked") {
    const failed = blocked.find((node) => node.taskId !== undefined && (node.state === "failed" || node.state === "stale"));
    return failed !== undefined ? `/task ${failed.taskId} shows why; /resume-task ${failed.taskId}, then ${drive}` : `/task-tree --json shows why; then ${drive}`;
  }
  // F-TREE-08 — two dependencies changed the same lines. Merging one of them leaves the other in conflict
  // with the workspace that now holds the first, so driving again is refused again: every unmerged lane the
  // refusal names goes through /merge-task first, and the lane then starts from the workspace.
  if (detail !== undefined && detail.includes("dependency_base_conflict:")) {
    const named = mergePending.filter((node) => node.taskId !== undefined && detail.includes(`${node.taskId} (`));
    if (named.length > 0) return `${named.map(mergeCommandOf).join(", ")}, then ${drive}`;
  }
  // F-TREE-08 — a dependency's changed files are gone unmerged (its checkout was swept or removed), so driving
  // again is refused the same way, and no command re-runs a done lane (`/resume-task` takes a failed or stale
  // one; a task-tree retry refuses a node that is done). Planning the same task again reuses that done lane.
  // `/merge-task <id>` applies what the lane's artifact recorded; the lane then starts from the workspace.
  const missing = detail !== undefined ? MISSING_DEPENDENCY_WORKTREE.exec(detail)?.[1] : undefined;
  if (missing !== undefined) {
    const commands = missing.split(",").map((taskId) =>
      mergePending.find((node) => node.taskId === taskId)?.mergeCommand ?? `/merge-task ${taskId}`);
    return `${commands.join(", ")}, then ${drive}`;
  }
  // M-A — a merged dependency's new files are not in the workspace: its checkout is gone and its
  // `/merge-task` was `no_changes` (an untracked file's content is never in the artifact's diff). Driving again is
  // refused again, a second merge has nothing to apply, and no command runs a done lane again. `/code <objective>`
  // has the main agent redo that node's work in the workspace; the lane then starts from the workspace, files and all.
  // Lead ruling 255: a lane with a file outside a subfolder workspace is redone by a chat at the repository root,
  // whose `/code` can write there; this chat's `/code` cannot.
  const lost = detail !== undefined ? newFilesMissingLanes(detail) : [];
  if (lost.length > 0) {
    const here = lost.filter((lane) => lane.repositoryRoot === undefined).map((lane) => redoCommandFor(lane, nodes));
    const root = lost.find((lane) => lane.repositoryRoot !== undefined)?.repositoryRoot;
    if (root === undefined) return `${here.join(", ")}, then ${drive}`;
    const there = repositoryRootRedoCommand(root, lost.filter((lane) => lane.repositoryRoot !== undefined).map((lane) => redoCommandFor(lane, nodes)), drive);
    return here.length > 0 ? `${here.join(", ")}, then ${there}` : there;
  }
  return drive;
}

/**
 * Lead ruling 255 — what a chat in a subfolder of its repository cannot write, a chat started at the repository
 * root can: `cd <root> && omega chat, then in that chat <commands>, then in this chat <after>`, e.g.
 * `cd /work/project && omega chat, then in that chat /code Create NOTES.md., then in this chat /task-tree drive --until-done`.
 */
export function repositoryRootRedoCommand(repositoryRoot: string, commands: readonly string[], after?: string): string {
  return [
    `cd ${shellQuotedPath(repositoryRoot)} && omega chat`,
    `in that chat ${commands.join(", ")}`,
    ...(after !== undefined ? [`in this chat ${after}`] : []),
  ].join(", then ");
}

/** A path as one POSIX shell word: as it is when every character is safe, else single-quoted. */
function shellQuotedPath(value: string): string {
  return /^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replace(/'/gu, "'\\''")}'`;
}

/** The lane ids of a `dependency_worktree_missing:<id>[,<id>…]` refusal (`taskTreeLaneBaseFor`). */
const MISSING_DEPENDENCY_WORKTREE = /dependency_worktree_missing:([\w.-]+(?:,[\w.-]+)*)/u;

/**
 * One `<id> (<node>): <n> new file(s) not in the workspace` entry of a `dependency_new_files_missing:` refusal, with
 * `, <k> outside it; paths from the repository root "<root>"` when a file lies outside a subfolder workspace.
 */
const NEW_FILES_MISSING_ENTRY = /([\w.-]+) \(([^()]+)\): \d+ new files? not in the workspace(?:, \d+ outside it; paths from the repository root ("(?:[^"\\]|\\.)*"))?/gu;

/** The lanes, with their nodes, a `dependency_new_files_missing:` refusal names (`taskTreeNewFilesMissingReason`), in its order. */
function newFilesMissingLanes(detail: string): readonly { readonly taskId: string; readonly nodeId: string; readonly repositoryRoot?: string }[] {
  const at = detail.indexOf("dependency_new_files_missing:");
  if (at < 0) return [];
  return [...detail.slice(at).matchAll(NEW_FILES_MISSING_ENTRY)].map((match) => {
    const root = match[3] !== undefined ? jsonString(match[3]) : undefined;
    return { taskId: match[1]!, nodeId: match[2]!, ...(root !== undefined ? { repositoryRoot: root } : {}) };
  });
}

function jsonString(text: string): string | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** `/code <the node's objective>`, on one line: the main agent redoes that node's work in the workspace. */
function redoCommandFor(lane: { readonly taskId: string; readonly nodeId: string }, nodes: readonly TaskTreeStatusNode[]): string {
  const node = nodes.find((candidate) => candidate.id === lane.nodeId) ?? nodes.find((candidate) => candidate.taskId === lane.taskId);
  const objective = node?.objective.replace(/\s+/gu, " ").trim();
  return objective !== undefined && objective.length > 0 ? `/code ${objective}` : `/task ${lane.taskId}`;
}

function mergeCommandOf(node: TaskTreeUntilDoneNodeRef): string {
  return node.mergeCommand ?? (node.taskId !== undefined ? `/merge-task ${node.taskId}` : "/tasks");
}

function nextStep(status: TaskTreeStatus): { readonly lane: string; readonly nodeIds: readonly string[] } | undefined {
  // The drive's own order (task-tree-advance/run.ts): ready background lanes, then a direct node, then society nodes.
  if (status.readyBackgroundNodes.length > 0) return { lane: "background", nodeIds: status.readyBackgroundNodes.map((node) => node.id) };
  if (status.readyDirectNodes.length > 0) return { lane: "direct", nodeIds: [status.readyDirectNodes[0]!.id] };
  if (status.readySocietyNodes.length > 0) return { lane: "society", nodeIds: [status.readySocietyNodes[0]!.id] };
  return undefined;
}

function stateSignature(status: TaskTreeStatus): string {
  return status.nodes.map((node) => `${node.id}=${node.state}:${node.taskId ?? ""}`).join("|");
}

function nodeRef(node: TaskTreeStatusNode): TaskTreeUntilDoneNodeRef {
  return {
    id: node.id,
    state: node.state,
    lane: node.executionLane,
    ...(node.taskId !== undefined ? { taskId: node.taskId } : {}),
    ...(node.reason !== undefined ? { reason: node.reason } : {}),
    ...(node.mergeCommand !== undefined ? { mergeCommand: node.mergeCommand } : {}),
  };
}

function nodeLabel(node: Pick<TaskTreeUntilDoneNodeRef, "id" | "taskId">): string {
  return node.taskId !== undefined ? `${node.id} (${node.taskId})` : node.id;
}
