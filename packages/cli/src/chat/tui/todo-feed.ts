/**
 * todo-feed (W2-04) — the pure logic behind the TUI's plan/todo panel:
 *
 *   ▾ plan 2/5 · ✓ scan repo · ⟳ patch parser · ○ run suite
 *
 * A todo list that can't lie: every step's state comes from task-tree EXECUTION receipt events,
 * never from model prose. Two honest sources fold into one model:
 *  • LIVE — the `SocietyTree` folded from the engine's execution event stream (`plan` creates a
 *    step, `agent.start` flips it running, `agent.end`/`rollup`/`final` settle it). The model can
 *    narrate whatever it wants; this panel only moves when the engine emits an event.
 *  • RESUMED — the durable session record: the persisted task-tree dispatch receipt (the plan +
 *    what actually launched) joined with the persisted background-lane records (per-node terminal
 *    status), so a resumed session re-renders the same checklist with completed steps checked.
 * The Ink shell (components/TodoPanel.tsx) renders this model under the prompt; App.tsx archives
 * the formatted line into the transcript when the turn settles.
 */
import { type DurableRunRecord, type JsonObject } from "@omega/core";
import type { SocietyTree, SocietyTreeNode } from "../../society/contract.js";
import {
  peekChatSession,
  restoreBackgroundTaskRecords,
  restoreTaskTreeReceipts,
  type ChatSessionBackgroundTaskRecord,
} from "../session-controls.js";
import { parseTaskTreeDispatchReceipt } from "../task-tree-continuation-tool.js";

export type TodoStepState = "pending" | "running" | "done" | "failed" | "stale" | "cancelled";
export type TodoStepChange = "added" | "revised";

export interface TodoStep {
  readonly id: string;
  readonly title: string;
  readonly state: TodoStepState;
  readonly change?: TodoStepChange;
}

export interface TodoModel {
  /** live = fed by this turn's execution events; resumed = rebuilt from persisted receipts. */
  readonly source: "live" | "resumed";
  /** A task tree can outlive the foreground turn that dispatched it. */
  readonly background?: true;
  /** Opaque identity of the live receipt generation; never rendered as copy. */
  readonly generation?: string;
  /** Plan/tree root title used to match live right-rail jobs to this plan (never rendered). */
  readonly rootTitle?: string;
  /** Wall-clock start of the live plan tree, preventing earlier ended jobs from closing a fresh plan. */
  readonly startedAt?: number;
  readonly steps: readonly TodoStep[];
  readonly doneCount: number;
  readonly totalCount: number;
}

const STEP_GLYPHS: Record<TodoStepState, string> = {
  pending: "○",
  running: "⟳",
  done: "✓",
  failed: "✗",
  stale: "↻", // launched, but no completion receipt survives (resumable) — never claimed done
  cancelled: "⊘",
};

export function todoStepGlyph(state: TodoStepState): string {
  return STEP_GLYPHS[state];
}

/** The `▾ plan 2/5` head — shared by the live panel and the settled transcript archive. */
export function todoHeadLabel(model: TodoModel, marker: "▾" | "▸" = "▾"): string {
  return `${marker} plan ${model.doneCount}/${model.totalCount}`;
}

const MAX_STEP_TITLE = 36;

/** Two steps of the planner are named for the model; the plan keeps those names, the person reads these. */
const STEP_NAMES: ReadonlyMap<string, string> = new Map([
  ["Map capability stack", "List what Omega can use here"],
  ["Map runtime organs", "Check the parts that run it"],
]);

function stepTitle(raw: string): string {
  const named = raw.replace(/\s+/g, " ").trim();
  const flat = STEP_NAMES.get(named) ?? named;
  return flat.length > MAX_STEP_TITLE ? `${flat.slice(0, MAX_STEP_TITLE - 1)}…` : flat;
}

function finishModel(source: TodoModel["source"], steps: readonly TodoStep[]): TodoModel {
  return {
    source,
    steps,
    doneCount: steps.filter((step) => step.state === "done").length,
    totalCount: steps.length,
  };
}

// ---------------------------------------------------------------------------
// LIVE — fold the execution-event tree (SocietyEvents already folded by fold-tree.ts).
// ---------------------------------------------------------------------------

/**
 * Step state from what the events actually said. A node settles via `rollup`/`final` (status
 * ok/failed); before that, an all-agents-ended node is settled by its agents' own `agent.end`
 * outcomes (also execution events). A planned node nobody started stays honestly pending.
 */
function liveStepState(node: SocietyTreeNode): TodoStepState {
  if (node.status === "ok") return "done";
  if (node.status === "failed") return "failed";
  if (node.agents.length === 0) return "pending";
  const allEnded = node.agents.every((agent) => agent.status !== "running");
  if (!allEnded) return "running";
  return node.agents.some((agent) => agent.status === "failed") ? "failed" : "done";
}

/**
 * The live todo model: the root is the goal, its descendants (in planned order) are the steps.
 * A tree with no decomposition (trivial single-node turn) has no plan to show → undefined.
 */
export function todoModelFromSocietyTree(tree: SocietyTree | undefined): TodoModel | undefined {
  if (tree === undefined || tree.rootId === undefined) return undefined;
  const root = tree.nodes.get(tree.rootId);
  if (root === undefined || root.childIds.length === 0) return undefined;
  const steps: TodoStep[] = [];
  const seen = new Set<string>([tree.rootId]);
  const walk = (ids: readonly string[]): void => {
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const node = tree.nodes.get(id);
      if (node === undefined) continue;
      steps.push({ id, title: stepTitle(node.title), state: liveStepState(node) });
      walk(node.childIds);
    }
  };
  walk(root.childIds);
  if (steps.length === 0) return undefined;
  const rootTitle = root.title.trim();
  return {
    ...finishModel("live", steps),
    ...(rootTitle !== "" ? { rootTitle } : {}),
    ...(tree.startedAt !== undefined ? { startedAt: tree.startedAt } : {}),
  };
}

/** Whether two TodoModels represent identical rendered checklist state. */
export function sameTodoModel(a: TodoModel | undefined, b: TodoModel | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (
    a.source !== b.source ||
    a.background !== b.background ||
    a.generation !== b.generation ||
    a.rootTitle !== b.rootTitle ||
    a.startedAt !== b.startedAt ||
    a.doneCount !== b.doneCount ||
    a.totalCount !== b.totalCount ||
    a.steps.length !== b.steps.length
  ) {
    return false;
  }
  for (let i = 0; i < a.steps.length; i += 1) {
    const left = a.steps[i]!;
    const right = b.steps[i]!;
    if (left.id !== right.id || left.title !== right.title || left.state !== right.state || left.change !== right.change) {
      return false;
    }
  }
  return true;
}

/** After an interrupt nothing is running any more: running steps become cancelled. */
export function cancelRunningTodoSteps(model: TodoModel): TodoModel {
  if (!model.steps.some((step) => step.state === "running")) return model;
  return {
    ...model,
    steps: model.steps.map((step): TodoStep => (step.state === "running" ? { ...step, state: "cancelled" } : step)),
  };
}

/** Mark structural additions and retargeted steps for exactly one render. */
export function annotateTodoChanges(next: TodoModel, previous: TodoModel | undefined): TodoModel {
  if (previous === undefined) return next;
  const priorTitleById = new Map(previous.steps.map((step) => [step.id, step.title]));
  return {
    ...next,
    steps: next.steps.map((step): TodoStep => {
      if (!priorTitleById.has(step.id)) return { ...step, change: "added" };
      if (priorTitleById.get(step.id) !== step.title) return { ...step, change: "revised" };
      return step;
    }),
  };
}

// ---------------------------------------------------------------------------
// RESUMED — rebuild checked state from the durable session record's receipts.
// ---------------------------------------------------------------------------

/** Only the metadata is read; accepting the narrow shape keeps tests free of full-record fixtures. */
export type TodoSessionRecordLike = Pick<DurableRunRecord, "metadata">;

function laneStepState(status: ChatSessionBackgroundTaskRecord["status"]): TodoStepState {
  switch (status) {
    case "done":
      return "done";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    default:
      // "running" from a previous process has no live promise after restart; the restore layer
      // already folds it to "stale" — either way it renders resumable, never running/done.
      return "stale";
  }
}

function nodeIdsOf(receipt: JsonObject, key: "started" | "failed", idField: string): Map<string, string | undefined> {
  const out = new Map<string, string | undefined>();
  const raw = receipt[key];
  if (!Array.isArray(raw)) return out;
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
    const nodeId = (entry as Record<string, unknown>)[idField];
    const taskId = (entry as Record<string, unknown>).taskId;
    if (typeof nodeId === "string") out.set(nodeId, typeof taskId === "string" ? taskId : undefined);
  }
  return out;
}

/**
 * Rebuild the checklist from PERSISTED receipts: the latest task-tree dispatch receipt gives the
 * plan (nodes, launch results); the persisted background-lane records give each launched node's
 * terminal status. No receipt → no panel (never a fabricated checklist).
 */
export function todoModelFromSessionRecord(record: TodoSessionRecordLike | undefined): TodoModel | undefined {
  if (record === undefined) return undefined;
  const full = record as DurableRunRecord; // restore helpers only read .metadata
  const latest = restoreTaskTreeReceipts(full).at(-1);
  if (latest === undefined) return undefined;
  const parsed = parseTaskTreeDispatchReceipt(latest.receipt);
  if (parsed === undefined || parsed.nodes.length === 0) return undefined;

  const started = nodeIdsOf(latest.receipt, "started", "nodeId");
  const failedAtDispatch = nodeIdsOf(latest.receipt, "failed", "nodeId");
  const statusByNode = new Map<string, TodoStepState>();
  const statusByTaskId = new Map<string, TodoStepState>();
  for (const lane of restoreBackgroundTaskRecords(full)) {
    const state = laneStepState(lane.status);
    statusByTaskId.set(lane.id, state);
    if (lane.origin?.source === "dispatch_task_tree" && lane.origin.rootTask === parsed.task) {
      statusByNode.set(lane.origin.node.id, state);
    }
  }

  const steps: TodoStep[] = parsed.nodes.map((node) => {
    const startedTaskId = started.get(node.id);
    const state: TodoStepState =
      statusByNode.get(node.id) ??
      (startedTaskId !== undefined ? statusByTaskId.get(startedTaskId) : undefined) ??
      (failedAtDispatch.has(node.id) ? "failed" : started.has(node.id) ? "stale" : "pending");
    return { id: node.id, title: stepTitle(node.title), state };
  });
  return finishModel("resumed", steps);
}

// ---------------------------------------------------------------------------
// Formatting — one grammar for the anchored line and the settled transcript archive.
// ---------------------------------------------------------------------------

export interface LiveTeamStepLike {
  readonly id: string;
  readonly name: string;
  readonly state: "needs you" | "working" | "waiting" | "done" | "failed" | "stopped" | "stopping";
}

export interface LiveTeamAgentLike {
  readonly id: string;
  readonly partId?: string | undefined;
  readonly name: string;
  readonly task: string;
  readonly end?: string | undefined;
}

export interface LiveTeamJobLike {
  readonly id?: string | undefined;
  readonly kind: "swarm" | "workflow" | "plan" | "agent" | "command";
  readonly name?: string | undefined;
  readonly about?: string | undefined;
  readonly startedAt?: number | undefined;
  readonly endedAt?: number | undefined;
  readonly open?:
    | { readonly board?: number | undefined; readonly group?: string | undefined; readonly agent?: string | undefined }
    | { readonly task: string }
    | undefined;
  readonly numbers: {
    readonly all: number;
    readonly done: number;
    readonly failed: number;
    readonly working: number;
    readonly waiting: number;
    readonly stopped: number;
  };
  readonly steps?: readonly LiveTeamStepLike[] | undefined;
  readonly agents?: (() => Iterable<LiveTeamAgentLike>) | undefined;
}

export interface SyncTodoModelWithJobsOptions {
  /** Active turn board timestamp: jobs belonging to older boards are ignored for this plan. */
  readonly activeBoardStartedAt?: number | undefined;
}

/** Case-folded whitespace-normalized step key that preserves distinct symbols (for example `C++` vs `C#`). */
function normalizedStepKey(text: string): string {
  return text.trim().replace(/\s+/gu, " ").toLowerCase();
}

function todoStateRank(state: TodoStepState): number {
  switch (state) {
    case "pending": return 0;
    case "stale": return 1;
    case "running": return 2;
    case "cancelled": return 3;
    case "failed": return 4;
    case "done": return 5;
  }
}

function teamStepToTodoState(state: LiveTeamStepLike["state"]): TodoStepState {
  switch (state) {
    case "done": return "done";
    case "failed": return "failed";
    case "stopped": return "cancelled";
    case "working":
    case "stopping":
    case "needs you": return "running";
    case "waiting": return "pending";
  }
}

function teamAgentToTodoState(agent: LiveTeamAgentLike): TodoStepState {
  if (agent.end === "done" || agent.end === "unconfirmed") return "done";
  if (agent.end === "failed" || agent.end === "could not") return "failed";
  if (agent.end === "stopped") return "cancelled";
  if (agent.end === "not begun") return "pending";
  return "running";
}

/** Compact fingerprint of live job progress so App re-syncs TodoModel only on real count/state changes, not 1 Hz ticks. */
export function liveJobsProgressKey(jobs: readonly LiveTeamJobLike[]): string {
  const parts: string[] = [];
  for (const job of jobs) {
    if (job.kind === "command") continue;
    const stepKey = job.steps?.map((step) => `${step.id}:${step.state}`).join(",") ?? "";
    parts.push(`${job.id ?? ""}:${job.kind}:${job.numbers.done}/${job.numbers.all}:${job.numbers.failed}:${job.numbers.working}:${job.numbers.stopped}:${stepKey}`);
  }
  return parts.join("|");
}

/**
 * Reconcile a live TodoModel with matching active team jobs shown in the right rail so inline progress
 * (`▾ plan X/Y`, `Plan, X of Y tasks done`) never lags at `0/N` beside live `7/N` right-rail counts,
 * while ignoring unrelated jobs that merely happen to share the same task count.
 */
export function syncTodoModelWithJobs(
  model: TodoModel | undefined,
  jobs: readonly LiveTeamJobLike[],
  options?: SyncTodoModelWithJobsOptions,
): TodoModel | undefined {
  if (model === undefined || model.source !== "live" || jobs.length === 0) return model;
  const activeBoard = options?.activeBoardStartedAt;
  const eligible = jobs.filter((job) => {
    if (job.kind === "command") return false;
    if (model.background === true && job.kind !== "plan") return false;
    if (activeBoard !== undefined && job.open !== undefined) {
      if ("task" in job.open) return false;
      if (job.open.board !== undefined && job.open.board !== activeBoard) return false;
    }
    if (model.startedAt !== undefined && job.endedAt !== undefined && job.endedAt < model.startedAt) {
      return false;
    }
    return true;
  });
  if (eligible.length === 0) return model;

  const modelRootKey = model.rootTitle === undefined ? "" : normalizedStepKey(model.rootTitle);
  const modelTitleCounts = new Map<string, number>();
  for (const step of model.steps) {
    const key = normalizedStepKey(step.title);
    if (key !== "") modelTitleCounts.set(key, (modelTitleCounts.get(key) ?? 0) + 1);
  }
  const ambiguousModelTitles = new Set<string>();
  for (const [key, count] of modelTitleCounts) {
    if (count > 1) ambiguousModelTitles.add(key);
  }

  const stepStateById = new Map<string, TodoStepState>();
  const stepStateByTitle = new Map<string, TodoStepState>();
  const ambiguousJobTitles = new Set<string>();
  const recordCandidate = (map: Map<string, TodoStepState>, key: string, next: TodoStepState): void => {
    if (key === "") return;
    const current = map.get(key);
    if (current === undefined || todoStateRank(next) > todoStateRank(current)) map.set(key, next);
  };
  const recordTitleCandidate = (
    map: Map<string, TodoStepState>,
    owners: Map<string, string>,
    ambiguous: Set<string>,
    key: string,
    ownerId: string,
    next: TodoStepState,
  ): void => {
    if (key === "" || ambiguous.has(key)) return;
    const prevOwner = owners.get(key);
    const prevState = map.get(key);
    if (prevOwner !== undefined && prevOwner !== ownerId && prevState !== undefined && prevState !== next) {
      ambiguous.add(key);
      map.delete(key);
      return;
    }
    owners.set(key, ownerId);
    recordCandidate(map, key, next);
  };

  let matchedDoneFloor = 0;
  for (const job of eligible) {
    const jobNameKey = job.name === undefined ? "" : normalizedStepKey(job.name);
    const jobAboutKey = job.about === undefined ? "" : normalizedStepKey(job.about);
    const titleMatches =
      modelRootKey !== "" && (jobNameKey === modelRootKey || jobAboutKey === modelRootKey);
    const titleConflicts =
      modelRootKey !== "" && (jobNameKey !== "" || jobAboutKey !== "") && !titleMatches;
    if (titleConflicts) continue;

    const jobStepById = new Map<string, TodoStepState>();
    const jobStepByTitle = new Map<string, TodoStepState>();
    const jobTitleOwners = new Map<string, string>();
    const jobAmbiguousTitles = new Set<string>();
    if (job.steps !== undefined) {
      for (const step of job.steps) {
        const mapped = teamStepToTodoState(step.state);
        recordCandidate(jobStepById, step.id, mapped);
        recordTitleCandidate(jobStepByTitle, jobTitleOwners, jobAmbiguousTitles, normalizedStepKey(step.name), step.id, mapped);
      }
    }
    if (job.agents !== undefined) {
      for (const agent of job.agents()) {
        const mapped = teamAgentToTodoState(agent);
        const ownerId = agent.partId ?? agent.id;
        if (agent.partId !== undefined) recordCandidate(jobStepById, agent.partId, mapped);
        recordCandidate(jobStepById, agent.id, mapped);
        recordTitleCandidate(jobStepByTitle, jobTitleOwners, jobAmbiguousTitles, normalizedStepKey(agent.name), ownerId, mapped);
        recordTitleCandidate(jobStepByTitle, jobTitleOwners, jobAmbiguousTitles, normalizedStepKey(agent.task), ownerId, mapped);
      }
    }

    let matchedSteps = 0;
    for (const step of model.steps) {
      if (jobStepById.has(step.id) || jobStepByTitle.has(normalizedStepKey(step.title))) {
        matchedSteps += 1;
      }
    }
    // Never reconcile from an unrelated job that merely happens to have the same task count.
    if (!titleMatches && matchedSteps === 0) continue;

    for (const [id, state] of jobStepById) recordCandidate(stepStateById, id, state);
    for (const title of jobAmbiguousTitles) {
      ambiguousJobTitles.add(title);
      stepStateByTitle.delete(title);
    }
    for (const [title, state] of jobStepByTitle) {
      if (ambiguousJobTitles.has(title)) continue;
      const prev = stepStateByTitle.get(title);
      if (
        prev !== undefined &&
        prev !== state &&
        ((prev === "failed" || prev === "cancelled") !== (state === "failed" || state === "cancelled"))
      ) {
        ambiguousJobTitles.add(title);
        stepStateByTitle.delete(title);
        continue;
      }
      recordCandidate(stepStateByTitle, title, state);
    }

    if (job.steps !== undefined && job.steps.length === model.totalCount) {
      matchedDoneFloor = Math.max(matchedDoneFloor, job.steps.filter((s) => s.state === "done").length);
    }
    if (job.numbers.all === model.totalCount) {
      matchedDoneFloor = Math.max(matchedDoneFloor, job.numbers.done);
    }
  }

  let changed = false;
  const steps = model.steps.map((step): TodoStep => {
    const fromId = stepStateById.get(step.id);
    const titleKey = normalizedStepKey(step.title);
    const fromTitle =
      ambiguousModelTitles.has(titleKey) || ambiguousJobTitles.has(titleKey)
        ? undefined
        : stepStateByTitle.get(titleKey);
    // Exact step id always takes precedence over title matching so another step's success never shadows a failure.
    const candidate = fromId ?? fromTitle;
    if (candidate !== undefined && todoStateRank(candidate) > todoStateRank(step.state)) {
      if (fromId === undefined && (step.state === "failed" || step.state === "cancelled")) {
        return step;
      }
      changed = true;
      return { ...step, state: candidate };
    }
    return step;
  });
  const doneFromSteps = steps.filter((step) => step.state === "done").length;
  const maxPossibleDone = steps.filter((step) => step.state !== "failed" && step.state !== "cancelled").length;
  const doneCount = Math.min(maxPossibleDone, Math.max(doneFromSteps, matchedDoneFloor));
  if (!changed && doneCount === model.doneCount) return model;
  return { ...model, steps, doneCount };
}

export function formatTodoLine(model: TodoModel, marker: "▾" | "▸" = "▾"): string {
  return [todoHeadLabel(model, marker), ...model.steps.map((step) => `${todoStepGlyph(step.state)} ${step.title}`)].join(" · ");
}

/** The settled snapshot archived into the transcript — same grammar, folded marker. */
export function formatTodoArchiveLine(model: TodoModel): string {
  return formatTodoLine(model, "▸");
}

// ---------------------------------------------------------------------------
// Resume loader — thin IO wrapper (injectable record source; never throws).
// ---------------------------------------------------------------------------

export interface LoadResumedTodoModelInput {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  /** Test seam: injected record lister (defaults to the standard on-disk session store). */
  readonly listRecords?: () => Promise<readonly TodoSessionRecordLike[]>;
}

export async function loadResumedTodoModel(input: LoadResumedTodoModelInput): Promise<TodoModel | undefined> {
  try {
    const records = input.listRecords !== undefined
      ? await input.listRecords()
      : await peekChatSession(input.workspaceRoot, input.sessionId);
    const record = records.find((candidate) => candidate.metadata?.chatSessionId === input.sessionId);
    return todoModelFromSessionRecord(record);
  } catch {
    return undefined; // fail-soft: unreadable store → no panel, never a crash or a made-up list
  }
}

/** A live roster is authoritative only inside the controller that owns these receipts. */
interface LiveTodoLane {
  readonly id: string;
  readonly status: string;
  readonly origin?: { readonly source: string; readonly rootTask: string; readonly node: { readonly id: string } };
}

export function todoModelFromLiveTaskTree(receipt: JsonObject | undefined, lanes: readonly LiveTodoLane[]): TodoModel | undefined {
  if (receipt === undefined) return undefined;
  const parsed = parseTaskTreeDispatchReceipt(receipt);
  if (parsed === undefined || parsed.nodes.length === 0) return undefined;
  const started = nodeIdsOf(receipt, "started", "nodeId");
  const failed = nodeIdsOf(receipt, "failed", "nodeId");
  const stateOf = (lane: LiveTodoLane): TodoStepState => {
    switch (lane.status) {
      case "running": return "running";
      case "done": return "done";
      case "failed": return "failed";
      case "cancelled": return "cancelled";
      default: return "stale";
    }
  };
  const steps = parsed.nodes.map((node): TodoStep => {
    const lane = [...lanes].reverse().find(item => item.origin?.source === "dispatch_task_tree"
      && item.origin.rootTask === parsed.task && item.origin.node.id === node.id)
      ?? lanes.find(item => item.id === started.get(node.id));
    return { id: node.id, title: stepTitle(node.title), state: lane !== undefined ? stateOf(lane)
      : failed.has(node.id) ? "failed" : started.has(node.id) ? "stale" : "pending" };
  });
  const rootTitle = parsed.task.trim();
  return { ...finishModel("live", steps), background: true, ...(rootTitle !== "" ? { rootTitle } : {}) };
}

// The optional live feed stays outside the cross-venue controller contract. Managed/demo controllers
// without a local receipt registry keep their existing society/resumed checklist behavior.
interface LiveTaskTreeTodoReader {
  (): TodoModel | undefined;
  retire?: (generation: string) => void;
}
const liveSources = new WeakMap<object, LiveTaskTreeTodoReader>();
export function bindLiveTaskTreeTodoSource(controller: object, read: LiveTaskTreeTodoReader): void {
  liveSources.set(controller, read);
}
export function readLiveTaskTreeTodo(controller: object): TodoModel | undefined {
  return liveSources.get(controller)?.();
}
export function retireLiveTaskTreeTodo(controller: object, model: TodoModel): void {
  if (model.background === true && model.generation !== undefined) liveSources.get(controller)?.retire?.(model.generation);
}


/** Bind continuation lanes to the current dispatch, not an older tree with the same task text. */
export function createLiveTaskTreeTodoReader(
  latest: () => { readonly id: string; readonly receipt: JsonObject; readonly origin?: { readonly sessionId: string; readonly durableRunRecordId: string } } | undefined,
  roster: () => readonly LiveTodoLane[],
  restoredReceiptId?: string,
): LiveTaskTreeTodoReader {
  let currentKey: string | undefined;
  let seen = new Set<string>();
  let owned = new Set<string>();
  const retired = new Set<string>();
  const read: LiveTaskTreeTodoReader = () => {
    const record = latest();
    const lanes = roster();
    // Existing records stay on the App's resumed-receipt path; only a dispatch owned by this
    // runtime can establish a live roster boundary.
    if (record?.id === restoredReceiptId && restoredReceiptId !== undefined) return undefined;
    if (record === undefined) { currentKey = undefined; seen = new Set(lanes.map(lane => lane.id)); owned.clear(); return undefined; }
    const key = [record.id, record.origin?.sessionId ?? "", record.origin?.durableRunRecordId ?? ""].join("\0");
    if (retired.has(key)) return undefined;
    if (key !== currentKey) {
      currentKey = key;
      owned = new Set([...nodeIdsOf(record.receipt, "started", "nodeId").values()].filter((id): id is string => id !== undefined));
      // Lanes that stand before the first one of this dispatch belong to earlier ones, even when their root text and node
      // ids coincide. One tool call can take the whole tree through before anybody looks: those behind the first one are its own.
      const root = parseTaskTreeDispatchReceipt(record.receipt)?.task;
      const first = lanes.findIndex(lane => owned.has(lane.id));
      if (first !== -1 && root !== undefined)
        for (const lane of lanes.slice(first)) if (lane.origin?.source === "dispatch_task_tree" && lane.origin.rootTask === root) owned.add(lane.id);
      seen = new Set(lanes.map(lane => lane.id));
    } else {
      const parsed = parseTaskTreeDispatchReceipt(record.receipt);
      for (const lane of lanes) {
        if (!seen.has(lane.id) && lane.origin?.source === "dispatch_task_tree" && lane.origin.rootTask === parsed?.task) owned.add(lane.id);
        seen.add(lane.id);
      }
    }
    const model = todoModelFromLiveTaskTree(record.receipt, lanes.filter(lane => owned.has(lane.id)));
    return model === undefined ? undefined : { ...model, generation: key };
  };
  read.retire = generation => { retired.add(generation); };
  return read;
}
