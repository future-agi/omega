/**
 * society-lane-tree — the TUI's own LOCAL lane tree for society runs.
 *
 * A society run already streams a live crew tree (`foldSocietyEvent`), but that fold is a RENDERING of
 * the event stream: it exists only while a panel is mounted, it is keyed by the event stream's own node
 * ids, and it carries no per-lane lifecycle truth (when a lane was dispatched, whether it settled, why).
 * This module records the LANES themselves off the four core lifecycle boundaries
 * (`beforeNode`/`afterNode`/`beforeMemberTask`/`afterMemberTask`), so `/status` and `society_status` can
 * answer "what lanes are open right now, under which parent, and how did they end" without a panel.
 *
 * FAIL-OPEN — the load-bearing inversion vs. the managed adapter. Core documents these four hooks as
 * load-bearing: `beforeNode` is awaited BEFORE a node may dispatch, and a throw REJECTS THE WHOLE TREE
 * RUN (society-tree.ts). The managed adapter wants exactly that — it fails closed so a node can never
 * dispatch without a durable row. This store is a local convenience view, so the same throw would be a
 * pure regression: a bookkeeping bug would kill delegations that work today, and a write that throws on
 * the abort path would turn a clean Esc cancel into an unhandled rejection. Every hook therefore catches
 * everything, marks the tree DEGRADED, and returns normally. A degraded tree under-reports; it never
 * changes what the society does.
 *
 * The writes are synchronous and in-memory by design: `beforeNode` blocks dispatch, so anything slower
 * than a Map write would tax every node in the tree.
 *
 * Society members are NOT independently resumable — a lane is a view of an in-process run, not a
 * detached background task. Lanes still open at shutdown are marked `stale` (the same terminal honesty
 * `background-runtime` leaves after a crash), but a stale lane deliberately offers NO resume affordance.
 *
 * @module society-lane-tree
 */

import type {
  SocietyMemberTaskLifecycleInput,
  SocietyMemberTaskTerminalLifecycleInput,
  SocietyNodeLifecycleInput,
  SocietyNodeTerminalLifecycleInput,
} from "@omega/core";
import type { ChatTaskTreeReceiptOrigin } from "./task-tree-receipts/types.js";

/** A node lane is a society NODE (a whole-and-part); a member lane is one member/subtask execution. */
export type SocietyLaneKind = "node" | "member";

/**
 * `stale` is local-only: the process ended while the lane was still open. The other five are the core
 * terminal outcomes, normalized across the node (`succeeded`) and member (`completed`) spellings.
 */
export type SocietyLaneStatus = "running" | "succeeded" | "failed" | "canceled" | "stale";

export interface SocietyLane {
  /** `runId:laneId` — runId-qualified so concurrent delegate calls (and deterministic test idGens) cannot collide. */
  readonly key: string;
  readonly kind: SocietyLaneKind;
  readonly runId: string;
  /** For a member lane this is the OWNING node; for a node lane it is the node itself. */
  readonly nodeId: string;
  /** The lane's own identity: the nodeId for a node lane, the node-scoped taskId for a member lane. */
  readonly laneId: string;
  readonly parentKey?: string;
  readonly goal: string;
  readonly assignee?: string;
  readonly dependencies?: readonly string[];
  /** Zero-based depth of the owning society node, as reported by core. */
  readonly depth: number;
  readonly status: SocietyLaneStatus;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly evidenceSummary?: string;
  /** The controller identity captured when the lane opened, so lanes trace to their turn across `/resume`. */
  readonly origin?: ChatTaskTreeReceiptOrigin;
}

export interface SocietyLaneTreeSummary {
  readonly total: number;
  readonly running: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly canceled: number;
  readonly stale: number;
  readonly nodes: number;
  readonly members: number;
  /** True once any hook swallowed a failure — the tree is under-reporting and says so. */
  readonly degraded: boolean;
}

/** One lane positioned for display: `indent` is distance from its display root, not core's node depth. */
export interface SocietyLaneRow {
  readonly lane: SocietyLane;
  readonly indent: number;
}

export interface SocietyLaneTree {
  /** All lanes in the order they opened. */
  readonly lanes: () => readonly SocietyLane[];
  /** Parent-child ordered rows (depth-first from each root), for indented rendering. */
  readonly rows: () => readonly SocietyLaneRow[];
  readonly summary: () => SocietyLaneTreeSummary;
  /** The first swallowed hook failure, kept for diagnosis. Presence ⇒ `summary().degraded`. */
  readonly degradedReason: () => string | undefined;
  /** Records that a hook swallowed a failure. First reason wins; the tree is now under-reporting. */
  readonly markDegraded: (reason: string) => void;
  /**
   * Process-exit contract: every lane still open is terminalized `stale`. Mirrors the background-lane
   * exit path, minus the resume affordance — a society member cannot be resumed on its own.
   */
  readonly markStaleForExit: (at?: number) => void;
  readonly openNode: (input: SocietyNodeLifecycleInput, origin?: ChatTaskTreeReceiptOrigin) => void;
  readonly settleNode: (input: SocietyNodeTerminalLifecycleInput) => void;
  readonly openMemberTask: (input: SocietyMemberTaskLifecycleInput, origin?: ChatTaskTreeReceiptOrigin) => void;
  readonly settleMemberTask: (input: SocietyMemberTaskTerminalLifecycleInput) => void;
}

/** The four core lifecycle hooks, in the shape `DelegateSocietyOptions`/`RunSocietyTreeOptions` accept. */
export interface SocietyLaneTreeHooks {
  readonly beforeNode: (input: SocietyNodeLifecycleInput) => void;
  readonly afterNode: (input: SocietyNodeTerminalLifecycleInput) => void;
  readonly beforeMemberTask: (input: SocietyMemberTaskLifecycleInput) => void;
  readonly afterMemberTask: (input: SocietyMemberTaskTerminalLifecycleInput) => void;
}

export interface CreateSocietyLaneTreeOptions {
  readonly clock?: () => number;
  /** Bound so a long session cannot grow the store without limit; oldest SETTLED lanes are dropped first. */
  readonly maxLanes?: number;
}

/** Enough to hold a very wide run's lanes; far past what any surface renders. */
const DEFAULT_MAX_LANES = 10_000;

function laneKey(runId: string, laneId: string): string {
  return `${runId}:${laneId}`;
}

export function createSocietyLaneTree(options: CreateSocietyLaneTreeOptions = {}): SocietyLaneTree {
  const clock = options.clock ?? Date.now;
  const maxLanes = Math.max(1, options.maxLanes ?? DEFAULT_MAX_LANES);
  const lanes = new Map<string, SocietyLane>();
  let degradedReason: string | undefined;

  const evict = (): void => {
    if (lanes.size <= maxLanes) return;
    for (const [key, lane] of lanes) {
      if (lanes.size <= maxLanes) break;
      // Never evict an open lane: a running lane is the only kind a surface must not lose.
      if (lane.status !== "running") lanes.delete(key);
    }
  };

  const open = (lane: SocietyLane): void => {
    const existing = lanes.get(lane.key);
    // Idempotent: a re-entered boundary must not reopen a settled lane or restart its clock.
    if (existing !== undefined) return;
    lanes.set(lane.key, lane);
    evict();
  };

  const settle = (
    key: string,
    status: SocietyLaneStatus,
    evidenceSummary: string | undefined,
    fallback: () => SocietyLane
  ): void => {
    const existing = lanes.get(key) ?? fallback();
    // Idempotent terminalization: the first terminal outcome wins (core settles members "canceled"
    // idempotently on the abort path, so a second settle must not rewrite the real reason).
    if (existing.status !== "running" && lanes.has(key)) return;
    lanes.set(key, {
      ...existing,
      status,
      finishedAt: clock(),
      ...(evidenceSummary !== undefined && evidenceSummary.length > 0 ? { evidenceSummary } : {}),
    });
    evict();
  };

  return {
    lanes: () => [...lanes.values()],
    rows: () => orderLaneRows([...lanes.values()]),
    summary: () => summarizeLanes([...lanes.values()], degradedReason !== undefined),
    degradedReason: () => degradedReason,
    markDegraded(reason) { degradedReason ??= reason; },
    markStaleForExit(at) {
      const finishedAt = at ?? clock();
      for (const [key, lane] of lanes) {
        if (lane.status !== "running") continue;
        lanes.set(key, { ...lane, status: "stale", finishedAt });
      }
    },
    openNode(input, origin) {
      open({
        key: laneKey(input.runId, input.nodeId),
        kind: "node",
        runId: input.runId,
        nodeId: input.nodeId,
        laneId: input.nodeId,
        ...(input.parentId !== undefined ? { parentKey: laneKey(input.runId, input.parentId) } : {}),
        goal: input.goal,
        depth: input.depth,
        status: "running",
        startedAt: clock(),
        ...(origin !== undefined ? { origin } : {}),
      });
    },
    settleNode(input) {
      const key = laneKey(input.runId, input.nodeId);
      settle(key, input.outcome === "succeeded" ? "succeeded" : input.outcome, input.evidenceSummary, () => ({
        key,
        kind: "node",
        runId: input.runId,
        nodeId: input.nodeId,
        laneId: input.nodeId,
        ...(input.parentId !== undefined ? { parentKey: laneKey(input.runId, input.parentId) } : {}),
        goal: input.goal,
        depth: input.depth,
        status: "running",
        startedAt: clock(),
      }));
    },
    openMemberTask(input, origin) {
      open({
        key: laneKey(input.runId, input.taskId),
        kind: "member",
        runId: input.runId,
        nodeId: input.nodeId,
        laneId: input.taskId,
        parentKey: laneKey(input.runId, input.nodeId),
        goal: input.objective,
        ...(input.assignee !== undefined ? { assignee: input.assignee } : {}),
        ...(input.dependencies !== undefined ? { dependencies: [...input.dependencies] } : {}),
        depth: input.depth,
        status: "running",
        startedAt: clock(),
        ...(origin !== undefined ? { origin } : {}),
      });
    },
    settleMemberTask(input) {
      const key = laneKey(input.runId, input.taskId);
      settle(key, input.outcome === "completed" ? "succeeded" : input.outcome, input.evidenceSummary, () => ({
        key,
        kind: "member",
        runId: input.runId,
        nodeId: input.nodeId,
        laneId: input.taskId,
        parentKey: laneKey(input.runId, input.nodeId),
        goal: input.objective,
        ...(input.assignee !== undefined ? { assignee: input.assignee } : {}),
        depth: input.depth,
        status: "running",
        startedAt: clock(),
      }));
    },
  };
}

/**
 * Bind a lane tree to the four core lifecycle boundaries.
 *
 * Every hook is total: it catches synchronous throws AND returns without a promise, so core's
 * `await options.beforeNode?.(input)` can neither reject nor observe a rejected handle. `getOrigin` is
 * read PER INVOCATION (not snapshotted) because the controller's session identity is mutable — `/resume`
 * switches it, and a snapshot would stamp every later lane with a dead turn.
 */
export function createSocietyLaneTreeHooks(
  tree: SocietyLaneTree,
  getOrigin?: () => ChatTaskTreeReceiptOrigin | undefined
): SocietyLaneTreeHooks {
  const guard = <T>(label: string, write: (input: T, origin: ChatTaskTreeReceiptOrigin | undefined) => void) =>
    (input: T): void => {
      try {
        write(input, safeOrigin(getOrigin));
      } catch (error) {
        // Even the degrade-marker call is guarded: a hostile/stubbed tree must not turn a swallowed
        // bookkeeping failure into the very throw this whole module exists to prevent.
        try {
          tree.markDegraded(`${label}: ${error instanceof Error ? error.message : String(error)}`);
        } catch {
          /* the run continues regardless — there is nowhere left to record this */
        }
      }
    };
  return {
    beforeNode: guard("beforeNode", (input: SocietyNodeLifecycleInput, origin) => { tree.openNode(input, origin); }),
    afterNode: guard("afterNode", (input: SocietyNodeTerminalLifecycleInput) => { tree.settleNode(input); }),
    beforeMemberTask: guard("beforeMemberTask", (input: SocietyMemberTaskLifecycleInput, origin) => {
      tree.openMemberTask(input, origin);
    }),
    afterMemberTask: guard("afterMemberTask", (input: SocietyMemberTaskTerminalLifecycleInput) => {
      tree.settleMemberTask(input);
    }),
  };
}

/** A throwing origin getter must degrade the tree, never the run. */
function safeOrigin(getOrigin?: () => ChatTaskTreeReceiptOrigin | undefined): ChatTaskTreeReceiptOrigin | undefined {
  try {
    return getOrigin?.();
  } catch {
    return undefined;
  }
}

function summarizeLanes(lanes: readonly SocietyLane[], degraded: boolean): SocietyLaneTreeSummary {
  const count = (status: SocietyLaneStatus): number => lanes.filter((lane) => lane.status === status).length;
  return {
    total: lanes.length,
    running: count("running"),
    succeeded: count("succeeded"),
    failed: count("failed"),
    canceled: count("canceled"),
    stale: count("stale"),
    nodes: lanes.filter((lane) => lane.kind === "node").length,
    members: lanes.filter((lane) => lane.kind === "member").length,
    degraded,
  };
}

/**
 * Depth-first parent-child ordering. A lane whose parent is absent (evicted, or a child seen before its
 * parent) is treated as a display root rather than dropped — under-reporting structure is acceptable,
 * losing a live lane is not.
 */
function orderLaneRows(lanes: readonly SocietyLane[]): readonly SocietyLaneRow[] {
  const byKey = new Map(lanes.map((lane) => [lane.key, lane]));
  const children = new Map<string, SocietyLane[]>();
  const roots: SocietyLane[] = [];
  for (const lane of lanes) {
    const parentKey = lane.parentKey;
    if (parentKey !== undefined && byKey.has(parentKey)) {
      const bucket = children.get(parentKey);
      if (bucket === undefined) children.set(parentKey, [lane]);
      else bucket.push(lane);
    } else {
      roots.push(lane);
    }
  }
  const rows: SocietyLaneRow[] = [];
  const visited = new Set<string>();
  const walk = (lane: SocietyLane, indent: number): void => {
    if (visited.has(lane.key)) return;
    visited.add(lane.key);
    rows.push({ lane, indent });
    for (const child of children.get(lane.key) ?? []) walk(child, indent + 1);
  };
  for (const root of roots) walk(root, 0);
  // A parent cycle would strand lanes; append anything unvisited so nothing is silently lost.
  for (const lane of lanes) if (!visited.has(lane.key)) rows.push({ lane, indent: 0 });
  return rows;
}

/** One-line society-lane summary for `/status`. Empty string when no lane has ever opened. */
export function formatSocietyLaneTreeLine(summary: SocietyLaneTreeSummary): string {
  if (summary.total === 0) return "";
  const parts = [`${summary.total} lanes`, `${summary.running} running`];
  if (summary.succeeded > 0) parts.push(`${summary.succeeded} done`);
  if (summary.failed > 0) parts.push(`${summary.failed} failed`);
  if (summary.canceled > 0) parts.push(`${summary.canceled} canceled`);
  if (summary.stale > 0) parts.push(`${summary.stale} stale`);
  if (summary.degraded) parts.push("tree degraded");
  return parts.join(", ");
}

/**
 * Indented parent-child rows for a surface. Deliberately carries NO action affordance: a society member
 * is not independently resumable, so a stale row must not imply `/resume-task` the way a background lane
 * row does.
 */
export function formatSocietyLaneRows(rows: readonly SocietyLaneRow[], limit = 12): readonly string[] {
  return rows.slice(0, Math.max(0, limit)).map(({ lane, indent }) => {
    const goal = lane.goal.replace(/\s+/g, " ").trim();
    const label = goal.length > 60 ? `${goal.slice(0, 57)}...` : goal;
    const who = lane.assignee !== undefined ? ` · ${lane.assignee}` : "";
    return `${"  ".repeat(indent)}${lane.kind === "node" ? "node" : "member"} ${lane.status} · ${label}${who}`;
  });
}
