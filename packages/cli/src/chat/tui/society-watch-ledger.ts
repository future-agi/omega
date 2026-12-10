/**
 * CALM-B — the pure per-member "Society Watch" ledger. The always-on society view collapses to ONE
 * quiet line; the per-member DETAIL (what each member was delegated, its tool calls + narration, and
 * when it joined back) lives here, surfaced on demand behind the ⌃A drill-in overlay.
 *
 * A live `SocietyTree` snapshot only ever carries a member's LATEST activity (deltas overwrite each
 * other) — so a single snapshot can't show a member's timeline. This module folds SUCCESSIVE snapshots
 * (the same throttled trees the TUI already receives via `onSocietyTree`) into an accumulating
 * `Map<agentId, member>` where each member keeps a short, capped list of the lines it produced:
 *
 *   - `delegated` — SW-3 start marker: the subtask this member was handed (`← delegated: <subtask>`).
 *   - `activity`  — a distinct narration delta (`agent.delta`) while the member runs.
 *   - `tool`      — one per member tool call (SW-1 `toolCount`/`lastTool`), naming WHAT it ran.
 *   - `joined`    — SW-3 end marker: the member settled (`→ joined`), carrying its FINAL activity/status
 *                   verbatim — never an invented summary.
 *
 * PURE + framework-free (no React / ink / engine imports) so it is unit-tested by folding a handful of
 * synthetic snapshots. The Ink overlay is a thin consumer of the resulting ledger.
 */
import type { SocietyStatus, SocietyTree, SocietyTreeAgent } from "../../society/contract.js";

/** One recorded line under a member, tagged so the overlay can glyph/tone it without re-parsing text. */
export interface SocietyWatchLine {
  readonly kind: "delegated" | "activity" | "tool" | "joined" | "human" | "approval" | "computer" | "control";
  readonly text: string;
  /** For `tool`/`joined`/`approval`/`computer`: whether the call / action succeeded (drives the danger tone). */
  readonly ok?: boolean;
}

/** Live collaboration / per-agent computer event folded into the TUI Society Watch overlay. */
export interface SocietyWatchCollabEvent {
  readonly type:
    | "blackboard_message"
    | "approval_requested"
    | "approval_decided"
    | "agent_paused"
    | "agent_resumed"
    | "agent_steered"
    | "agent_rewound"
    | "computer_activity";
  readonly agentId: string;
  readonly actorId: string;
  readonly text: string;
  readonly ok?: boolean;
}

/** One member's accumulated state across snapshots — its identity, the subtask it owns, and its lines. */
export interface SocietyWatchMember {
  readonly id: string;
  readonly label: string;
  /** The tree node (team / subtask) this member hangs off. */
  readonly nodeId: string;
  /** The work this member was delegated — captured at first sight (its start task, else its node title). */
  readonly subtask: string;
  readonly status: SocietyStatus;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly toolCount: number;
  readonly lastTool?: string;
  readonly lines: readonly SocietyWatchLine[];
}

/** The whole ledger: members by id + a stable first-seen order (so "member i/N" is deterministic). */
export interface SocietyWatchLedger {
  readonly members: ReadonlyMap<string, SocietyWatchMember>;
  readonly order: readonly string[];
}

/** The empty ledger — a stable reference so a no-op reset bails out of React state cheaply. */
export const EMPTY_WATCH_LEDGER: SocietyWatchLedger = { members: new Map(), order: [] };

/** Per-member line cap (~a dozen): the delegated head is always kept, older middle lines drop first. */
export const WATCH_MEMBER_LINE_CAP = 12;

/** Every agent in document order (root, then each child node, recursively) with its owning node title. */
function orderedAgents(tree: SocietyTree): Array<{ readonly nodeId: string; readonly nodeTitle: string; readonly agent: SocietyTreeAgent }> {
  const out: Array<{ nodeId: string; nodeTitle: string; agent: SocietyTreeAgent }> = [];
  const seen = new Set<string>();
  const visit = (nodeId: string): void => {
    if (seen.has(nodeId)) return;
    seen.add(nodeId);
    const node = tree.nodes.get(nodeId);
    if (node === undefined) return;
    for (const agent of node.agents) out.push({ nodeId, nodeTitle: node.title, agent });
    for (const childId of node.childIds) visit(childId);
  };
  if (tree.rootId !== undefined) visit(tree.rootId);
  // Defensive: fold any node not reachable from the root (a malformed tree still surfaces its members).
  for (const id of tree.nodes.keys()) visit(id);
  return out;
}

/** Cap the line list: always keep the `delegated` head, then the most-recent lines up to the cap. */
function capLines(lines: readonly SocietyWatchLine[]): readonly SocietyWatchLine[] {
  if (lines.length <= WATCH_MEMBER_LINE_CAP) return lines;
  const head = lines[0];
  if (head !== undefined && head.kind === "delegated") {
    return [head, ...lines.slice(lines.length - (WATCH_MEMBER_LINE_CAP - 1))];
  }
  return lines.slice(lines.length - WATCH_MEMBER_LINE_CAP);
}

/** The most-recent narration/delegated text already recorded — so an unchanged delta isn't re-appended. */
function lastNarrationText(member: SocietyWatchMember): string | undefined {
  for (let i = member.lines.length - 1; i >= 0; i -= 1) {
    const line = member.lines[i]!;
    if (line.kind === "activity" || line.kind === "delegated") return line.text;
  }
  return undefined;
}

/** A non-empty, trimmed narration string, or undefined. */
function activityText(agent: SocietyTreeAgent): string | undefined {
  const raw = agent.activity;
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Build the initial line list for a member seen for the FIRST time in this fold. */
function initialLines(agent: SocietyTreeAgent, subtask: string): SocietyWatchLine[] {
  const lines: SocietyWatchLine[] = [{ kind: "delegated", text: subtask }];
  if (agent.toolCount > 0 && agent.lastTool !== undefined && agent.lastTool.length > 0) {
    lines.push({ kind: "tool", text: agent.lastTool, ...(agent.lastToolOk !== undefined ? { ok: agent.lastToolOk } : {}) });
  }
  const act = activityText(agent);
  if (agent.status !== "running") {
    // Already settled at first sight (e.g. a member that finished before we opened the watch).
    lines.push({ kind: "joined", text: act !== undefined && act !== subtask ? act : "", ok: agent.status === "ok" });
  } else if (act !== undefined && act !== subtask) {
    lines.push({ kind: "activity", text: act });
  }
  return lines;
}

/**
 * Fold ONE newer `SocietyTree` snapshot into the running ledger (immutable). Returns `prev` unchanged
 * when the tree has no root yet (nothing delegated). Members are matched by agent id; new members are
 * appended to `order`, existing members grow their (capped) line list as their activity/tools/status
 * advance between snapshots.
 */
export function foldSocietyWatch(prev: SocietyWatchLedger, tree: SocietyTree): SocietyWatchLedger {
  if (tree.rootId === undefined) return prev;
  const members = new Map(prev.members);
  const order = [...prev.order];

  for (const { nodeId, nodeTitle, agent } of orderedAgents(tree)) {
    const existing = members.get(agent.id);
    if (existing === undefined) {
      const act = activityText(agent);
      // At first sight a member's `activity` is its start task (deltas haven't overwritten it yet); use
      // that as the delegated subtask when present, else the owning node's title.
      const subtask = act !== undefined && agent.status === "running" ? act : nodeTitle;
      const member: SocietyWatchMember = {
        id: agent.id,
        label: agent.label,
        nodeId,
        subtask,
        status: agent.status,
        toolCount: agent.toolCount,
        lines: capLines(initialLines(agent, subtask)),
        ...(agent.startedAt !== undefined ? { startedAt: agent.startedAt } : {}),
        ...(agent.endedAt !== undefined ? { endedAt: agent.endedAt } : {}),
        ...(agent.lastTool !== undefined ? { lastTool: agent.lastTool } : {}),
      };
      members.set(agent.id, member);
      order.push(agent.id);
      continue;
    }

    const nextLines: SocietyWatchLine[] = [...existing.lines];
    // A new member tool call → append a line naming the tool (SW-1 count/lastTool advanced).
    if (agent.toolCount > existing.toolCount && agent.lastTool !== undefined && agent.lastTool.length > 0) {
      nextLines.push({ kind: "tool", text: agent.lastTool, ...(agent.lastToolOk !== undefined ? { ok: agent.lastToolOk } : {}) });
    }
    // A distinct narration delta while the member is still running → append it (deduped against the last).
    const act = activityText(agent);
    if (agent.status === "running" && act !== undefined && act !== lastNarrationText(existing)) {
      nextLines.push({ kind: "activity", text: act });
    }
    // SW-3 — the member just settled: a `→ joined` marker carrying its FINAL activity + status verbatim.
    if (existing.status === "running" && agent.status !== "running") {
      nextLines.push({ kind: "joined", text: act !== undefined && act !== existing.subtask ? act : "", ok: agent.status === "ok" });
    }
    members.set(agent.id, {
      ...existing,
      status: agent.status,
      toolCount: agent.toolCount,
      lines: capLines(nextLines),
      ...(agent.endedAt !== undefined ? { endedAt: agent.endedAt } : {}),
      ...(agent.lastTool !== undefined ? { lastTool: agent.lastTool } : {}),
    });
  }

  return { members, order };
}

/** Single-snapshot convenience: fold one tree from empty (for the overlay/tests without accumulation). */
export function societyWatchFromTree(tree: SocietyTree): SocietyWatchLedger {
  return foldSocietyWatch(EMPTY_WATCH_LEDGER, tree);
}

/** The members in stable first-seen order (skips any id that fell out of the map — defensive). */
export function watchMembers(ledger: SocietyWatchLedger): readonly SocietyWatchMember[] {
  const out: SocietyWatchMember[] = [];
  for (const id of ledger.order) {
    const m = ledger.members.get(id);
    if (m !== undefined) out.push(m);
  }
  return out;
}

/** How many members are still running — the `M working` in the overlay header. */
export function watchRunningCount(ledger: SocietyWatchLedger): number {
  let n = 0;
  for (const m of ledger.members.values()) if (m.status === "running") n += 1;
  return n;
}

/**
 * Fold ONE live human-collaboration or per-agent computer event into the watch ledger (immutable).
 * Preserves the delegated head line and keeps per-member line counts bounded at `WATCH_MEMBER_LINE_CAP`.
 */
export function foldSocietyWatchCollabEvent(
  prev: SocietyWatchLedger,
  event: SocietyWatchCollabEvent
): SocietyWatchLedger {
  const existing = prev.members.get(event.agentId);
  if (existing === undefined) return prev;
  const lineKind: SocietyWatchLine["kind"] =
    event.type === "blackboard_message"
      ? "human"
      : event.type === "approval_requested" || event.type === "approval_decided"
        ? "approval"
        : event.type === "computer_activity"
          ? "computer"
          : "control";
  const line: SocietyWatchLine = {
    kind: lineKind,
    text: `${event.actorId}: ${event.text}`,
    ...(event.ok !== undefined ? { ok: event.ok } : {})
  };
  const members = new Map(prev.members);
  members.set(event.agentId, {
    ...existing,
    lines: capLines([...existing.lines, line])
  });
  return { members, order: prev.order };
}
