/**
 * SocietyLiveCard — crisp live inline Swarm & Inter-Agent Handoff Card with unified bounded
 * subagent + background-process dock.
 *
 *  - Live header: swarm goal + progress pills (`8 working · 4 done · 0 failed / 12 agents · 1m 12s`).
 *  - Bounded scannable worker rows with crisp tree rails (`├─` / `└─`), never blowing up scrollback
 *    for 100+ agents, showing active agent + model/status + current tool/MCP call + latest finding snippet.
 *  - Unified bounded process dock via `splitDockBudget` when background processes are present.
 *  - Live Inter-Agent Board Feed (`researcher-2 → board: found 7 warm investors`,
 *    `analyst-1 → researcher-3: verify ARR`) consuming BOTH `SocietyTree.messages` AND
 *    `TeamBoardModel.boardFeed` (`board.finding` | `board.message`).
 *
 * Uses ONLY existing `TuiTheme` keys, `page.ts` helpers, and Menlo-safe BMP glyphs
 * (`◇◈◆`, `✓`, `✗`, `→`, `▎`, `─`, `•`, `├─`, `└─`).
 */
import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { Box, Text, useInput } from "ink";
import { ownField } from "../../../own-fields.js";
import type { SocietyTree } from "../../../society/contract.js";
import { cellWidth, cutToCells, frameSigns } from "../../cell-width.js";
import { splitDockBudget } from "../background-tray.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import { parseMouseEvent } from "../mouse.js";
import { insideMargins } from "../page.js";
import { compactToolActionLabel, fitToolDetail, isMcpToolName } from "../tool-format.js";
import { LIVE_DIAMOND_SPINNER } from "../tool-progress.js";
import {
  boardEntryMatchesAgent,
  classifyBoardPostTag,
  formatModelEffortPill,
  stripBoardTagPrefix,
  SWARM_BOARD_RING_CAPACITY,
  SwarmBoardRingBuffer,
  type BoardHandoffEntry,
  type BoardPostTag,
} from "../team-feed.js";
import {
  stateOf,
  timeOfHelper,
  type TeamBoardModel,
  type TeamGroup,
  type TeamHelper,
} from "../team-rows.js";
import { plainNumber, teamClock } from "../team-words.js";
import type { TuiTheme } from "../theme.js";
import type { WithTheme } from "../types.js";

export interface DockProcessItem {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly status: "running" | "done" | "failed";
  readonly elapsedMs?: number;
}

export interface SwarmWorkerSnapshot {
  readonly id: string;
  readonly label: string;
  readonly state: "needs-you" | "failed" | "working" | "waiting" | "done";
  readonly model?: string;
  readonly effort?: string;
  readonly parentId?: string;
  readonly depth?: number;
  readonly currentAction: string;
  readonly finding?: string;
  readonly elapsedMs?: number;
}

export interface SwarmCardViewModel {
  readonly goal: string;
  readonly working: number;
  readonly done: number;
  readonly failed: number;
  readonly waiting: number;
  readonly total: number;
  readonly elapsedMs: number;
  readonly elapsedLabel: string;
  readonly isActive: boolean;
  readonly visibleWorkers: readonly SwarmWorkerSnapshot[];
  readonly hiddenWorkers: number;
  readonly hiddenWorking: number;
  readonly hiddenDone: number;
  readonly hiddenFailed: number;
  readonly visibleProcesses: readonly DockProcessItem[];
  readonly hiddenProcesses: number;
  readonly handoffs: readonly BoardHandoffEntry[];
}

export interface SocietyLiveCardProps extends WithTheme {
  /** Live TeamBoardModel receiving `TeamWatchEvent` and `SocietyBoardEvent` (`board.finding` | `board.message`). */
  readonly board?: TeamBoardModel;
  /** Optional live `SocietyTree` snapshot (consumes agents AND `SocietyTree.messages`). */
  readonly tree?: SocietyTree;
  /** Optional background shell/MCP processes sharing the unified bounded dock height. */
  readonly processes?: readonly DockProcessItem[];
  /** Optional explicit swarm goal override. */
  readonly goal?: string;
  /** Deterministic clock override for tests & snapshots; defaults to `Date.now()`. */
  readonly now?: number;
  /** Available terminal columns. Default 110. */
  readonly columns?: number;
  /** Max combined rows for workers + processes inside the dock. Default 6 (never blows up scrollback at 100 agents!). */
  readonly maxDockRows?: number;
  /** Max live inter-agent board handoff rows shown. Default 4. */
  readonly maxFeedRows?: number;
  /** Motion level for live diamond spinner. Default full. */
  readonly motion?: MotionLevel | "still";
  /** Hint to open the full team board. Default `Ctrl+O team board`. */
  readonly boardHint?: string;
}

const WORKER_PRIORITY: Readonly<Record<SwarmWorkerSnapshot["state"], number>> = {
  "needs-you": 0,
  failed: 1,
  working: 2,
  waiting: 3,
  done: 4,
};

function mapHelperState(helper: TeamHelper): SwarmWorkerSnapshot["state"] {
  const st = stateOf(helper);
  if (st === "needs you") return "needs-you";
  if (st === "failed" || st === "stopped") return "failed";
  if (st === "done" || st === "unconfirmed" || st === "could not") return "done";
  if (st === "waiting" || st === "not begun") return "waiting";
  return "working";
}

function actionOfHelper(helper: TeamHelper): string {
  const activeStep = [...helper.steps].reverse().find((step) => step.endedAt === undefined);
  if (activeStep !== undefined) {
    const subject = activeStep.words.subject.trim();
    const doing = activeStep.words.doing.trim();
    return subject.length > 0 ? `${doing} ${subject}` : doing;
  }
  if (helper.activity !== undefined && helper.activity.text.trim().length > 0) {
    return helper.activity.text.trim();
  }
  const latestStep = helper.steps.at(-1);
  if (latestStep !== undefined) {
    const subject = latestStep.words.subject.trim();
    const did = latestStep.words.did.trim();
    return subject.length > 0 ? `${did} ${subject}` : did;
  }
  if (helper.says !== undefined && helper.says.trim().length > 0) return helper.says.trim();
  if (helper.sentence !== undefined && helper.sentence.trim().length > 0)
    return helper.sentence.trim();
  return helper.task;
}

function workersFromSources(
  board: TeamBoardModel | undefined,
  tree: SocietyTree | undefined,
  now: number,
): readonly SwarmWorkerSnapshot[] {
  const byKey = new Map<string, SwarmWorkerSnapshot>();

  if (board !== undefined) {
    for (const helper of board.current()) {
      const label =
        helper.memberId.includes("-") || helper.memberId.includes("_")
          ? helper.memberId
          : helper.name;
      const action = actionOfHelper(helper);
      byKey.set(helper.memberId || helper.id, {
        id: helper.id,
        label,
        state: mapHelperState(helper),
        ...(helper.model !== undefined ? { model: helper.model } : {}),
        ...(helper.effort !== undefined ? { effort: helper.effort } : {}),
        ...(helper.parentId !== undefined ? { parentId: helper.parentId } : {}),
        ...(helper.depth !== undefined ? { depth: helper.depth } : {}),
        currentAction: action,
        ...(helper.finding !== undefined ? { finding: helper.finding } : {}),
        elapsedMs: timeOfHelper(helper, now),
      });
    }
  }

  if (tree !== undefined && tree.rootId !== undefined) {
    for (const node of tree.nodes.values()) {
      for (const agent of node.agents) {
        const key = agent.id;
        const existing = byKey.get(key);
        const state: SwarmWorkerSnapshot["state"] =
          agent.status === "running" ? "working" : agent.status === "ok" ? "done" : "failed";
        const toolAction =
          agent.lastTool !== undefined && agent.lastTool.length > 0
            ? isMcpToolName(agent.lastTool)
              ? compactToolActionLabel(agent.lastTool, agent.activity, 44)
              : compactToolActionLabel(agent.lastTool, agent.activity, 44)
            : (agent.activity ?? existing?.currentAction ?? "");
        const elapsedMs =
          agent.startedAt !== undefined
            ? Math.max(0, (agent.endedAt ?? now) - agent.startedAt)
            : existing?.elapsedMs;
        const rawModel: unknown = ownField(agent, "model");
        const model =
          typeof rawModel === "string" && rawModel.trim() !== ""
            ? rawModel.trim()
            : existing?.model;
        const rawEffort: unknown = ownField(agent, "effort") ?? ownField(agent, "reasoningEffort");
        const effort =
          typeof rawEffort === "string" && rawEffort.trim() !== ""
            ? rawEffort.trim()
            : existing?.effort;
        const rawParent: unknown = ownField(agent, "parentId") ?? ownField(agent, "parentAgentId");
        const parentId =
          typeof rawParent === "string" && rawParent.trim() !== ""
            ? rawParent.trim()
            : existing?.parentId;
        const rawDepth: unknown = ownField(agent, "depth");
        const depth =
          typeof rawDepth === "number" && Number.isFinite(rawDepth) && rawDepth >= 0
            ? Math.floor(rawDepth)
            : existing?.depth;
        byKey.set(key, {
          id: existing?.id ?? agent.id,
          label: agent.label || existing?.label || agent.id,
          state: existing !== undefined && board !== undefined ? existing.state : state,
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(parentId !== undefined ? { parentId } : {}),
          ...(depth !== undefined ? { depth } : {}),
          currentAction: toolAction || existing?.currentAction || "working",
          ...(existing?.finding !== undefined ? { finding: existing.finding } : {}),
          ...(elapsedMs !== undefined ? { elapsedMs } : {}),
        });
      }
    }
  }

  return [...byKey.values()];
}

/** Merge & deduplicate live inter-agent handoffs from BOTH `TeamBoardModel.boardFeed` and `SocietyTree.messages`. */
export function collectSwarmHandoffs(
  board: TeamBoardModel | undefined,
  tree: SocietyTree | undefined,
  limit = 4,
): readonly BoardHandoffEntry[] {
  const merged: BoardHandoffEntry[] = [];
  const seen = new Set<string>();

  const push = (entry: Omit<BoardHandoffEntry, "no">): void => {
    const content = entry.content.replace(/\s+/gu, " ").trim();
    if (content.length === 0) return;
    const key = `${entry.from}\u0000${entry.to}\u0000${content}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push({ ...entry, content, no: merged.length + 1 });
  };

  if (board !== undefined) {
    for (const item of board.boardFeed) {
      push({
        at: item.at,
        kind: item.kind,
        from: item.from,
        to: item.to,
        content: item.content,
        ...(item.topic !== undefined ? { topic: item.topic } : {}),
      });
    }
  }

  if (tree !== undefined && Array.isArray(tree.messages)) {
    for (const msg of tree.messages) {
      const to = msg.to.trim() || "board";
      push({
        at: msg.at,
        kind: to.toLowerCase() === "board" || to.toLowerCase() === "all" ? "finding" : "handoff",
        from: msg.from.trim() || "agent",
        to,
        content: msg.content,
      });
    }
  }

  merged.sort((a, b) => a.at - b.at);
  return limit > 0 ? merged.slice(-limit) : [];
}

/** Pure view-model builder for `SocietyLiveCard` (unit-testable at 12 agents, 100 agents, and mixed docks). */
export function buildSwarmCardViewModel(input: {
  readonly board?: TeamBoardModel;
  readonly tree?: SocietyTree;
  readonly processes?: readonly DockProcessItem[];
  readonly goal?: string;
  readonly now?: number;
  readonly maxDockRows?: number;
  readonly maxFeedRows?: number;
}): SwarmCardViewModel {
  const now = input.now ?? Date.now();
  const maxDockRows = Math.max(2, Math.floor(input.maxDockRows ?? 6));
  const maxFeedRows = Math.max(0, Math.floor(input.maxFeedRows ?? 4));
  const processes = input.processes ?? [];

  const workers = workersFromSources(input.board, input.tree, now);
  const handoffs = collectSwarmHandoffs(input.board, input.tree, maxFeedRows);

  // Also enrich worker findings from tree.messages if board didn't already stamp `finding`
  const latestFindingByAgent = new Map<string, string>();
  for (const msg of handoffs) {
    latestFindingByAgent.set(msg.from.toLowerCase(), msg.content);
  }
  const enrichedWorkers = workers.map((w) => {
    if (w.finding !== undefined) return w;
    const found = latestFindingByAgent.get(w.label.toLowerCase());
    return found !== undefined ? { ...w, finding: found } : w;
  });

  let working = 0;
  let done = 0;
  let failed = 0;
  let waiting = 0;
  for (const w of enrichedWorkers) {
    if (w.state === "working" || w.state === "needs-you") working += 1;
    else if (w.state === "done") done += 1;
    else if (w.state === "failed") failed += 1;
    else waiting += 1;
  }
  const pendingFromBoard = input.board?.toBegin ?? 0;
  waiting += pendingFromBoard;
  const total = Math.max(enrichedWorkers.length + pendingFromBoard, input.tree?.totalAgents ?? 0);

  const budget = splitDockBudget(maxDockRows, enrichedWorkers.length, processes.length);
  const sorted = [...enrichedWorkers].sort(
    (a, b) => WORKER_PRIORITY[a.state] - WORKER_PRIORITY[b.state],
  );
  const visibleWorkers = sorted.slice(0, budget.agents);
  const hiddenList = sorted.slice(budget.agents);
  const hiddenWorking = hiddenList.filter(
    (w) => w.state === "working" || w.state === "needs-you",
  ).length;
  const hiddenDone = hiddenList.filter((w) => w.state === "done").length;
  const hiddenFailed = hiddenList.filter((w) => w.state === "failed").length;

  const visibleProcesses = processes.slice(0, budget.processes);
  const hiddenProcesses = Math.max(0, processes.length - visibleProcesses.length);

  const rootTitle =
    input.tree?.rootId !== undefined ? input.tree.nodes.get(input.tree.rootId)?.title : undefined;
  const goal = (input.goal ?? input.board?.job ?? rootTitle ?? "Swarm run")
    .replace(/\s+/gu, " ")
    .trim();
  const startedAt = input.board?.startedAt ?? input.tree?.startedAt ?? now;
  const endedAt = input.board?.endedAt;
  const elapsedMs = Math.max(0, (endedAt ?? now) - startedAt);

  return {
    goal,
    working,
    done,
    failed,
    waiting,
    total,
    elapsedMs,
    elapsedLabel: teamClock(elapsedMs),
    isActive:
      working > 0 ||
      waiting > 0 ||
      (input.board !== undefined && input.board.endedAt === undefined && total === 0),
    visibleWorkers,
    hiddenWorkers: hiddenList.length + pendingFromBoard,
    hiddenWorking,
    hiddenDone,
    hiddenFailed,
    visibleProcesses,
    hiddenProcesses,
    handoffs,
  };
}

function workerMark(
  state: SwarmWorkerSnapshot["state"],
  spinner: string,
  theme: TuiTheme,
): { readonly glyph: string; readonly color: string } {
  switch (state) {
    case "done":
      return { glyph: "✓", color: theme.success };
    case "failed":
      return { glyph: "✗", color: theme.danger };
    case "needs-you":
      return { glyph: "!", color: theme.warn };
    case "waiting":
      return { glyph: "•", color: theme.dim };
    default:
      return { glyph: spinner, color: theme.accent };
  }
}

export const SocietyLiveCard = memo(function SocietyLiveCard({
  theme,
  board,
  tree,
  processes,
  goal,
  now: nowProp,
  columns = 110,
  maxDockRows = 6,
  maxFeedRows = 4,
  motion = DEFAULT_MOTION_LEVEL,
  boardHint = "Ctrl+O team board",
}: SocietyLiveCardProps) {
  const [frame, setFrame] = useState(0);
  const [tickNow, setTickNow] = useState(() => nowProp ?? Date.now());
  const now = nowProp ?? tickNow;

  const vm = buildSwarmCardViewModel({
    ...(board !== undefined ? { board } : {}),
    ...(tree !== undefined ? { tree } : {}),
    ...(processes !== undefined ? { processes } : {}),
    ...(goal !== undefined ? { goal } : {}),
    now,
    maxDockRows,
    maxFeedRows,
  });

  useEffect(
    () =>
      subscribeMotion({
        level: motion === "still" ? "off" : motion,
        baseMs: 140,
        active: vm.isActive && nowProp === undefined,
        onTick: () => setFrame((n) => (n + 1) % LIVE_DIAMOND_SPINNER.length),
      }),
    [motion, vm.isActive, nowProp],
  );
  useEffect(
    () =>
      subscribeMotion({
        level: motion === "still" ? "off" : motion,
        baseMs: 1000,
        essential: true,
        active: vm.isActive && nowProp === undefined,
        onTick: () => setTickNow(Date.now()),
      }),
    [motion, vm.isActive, nowProp],
  );

  if (vm.total === 0 && vm.handoffs.length === 0 && vm.visibleProcesses.length === 0) return null;

  const width = Math.max(44, insideMargins(columns));
  const spinner =
    motion === "off" || motion === "still"
      ? "✦"
      : (LIVE_DIAMOND_SPINNER[frame % LIVE_DIAMOND_SPINNER.length] ?? "✧");
  const headGlyph = vm.isActive ? spinner : vm.failed > 0 ? "✗" : "✓";
  const headColor = vm.isActive ? theme.accent : vm.failed > 0 ? theme.danger : theme.success;
  const sig = theme.signature ?? theme.accent;
  const maxLabelLen = Math.min(18, Math.max(10, ...vm.visibleWorkers.map((w) => w.label.length)));

  const hasHiddenWorkerRow = vm.hiddenWorkers > 0;
  const workerRowCount = vm.visibleWorkers.length + (hasHiddenWorkerRow ? 1 : 0);
  const hiddenParts = [
    ...(vm.hiddenWorking > 0 ? [`${vm.hiddenWorking} working`] : []),
    ...(vm.hiddenDone > 0 ? [`${vm.hiddenDone} done`] : []),
    ...(vm.hiddenFailed > 0 ? [`${vm.hiddenFailed} failed`] : []),
  ];

  return (
    <Box flexDirection="column" width={width}>
      {/* Live Swarm Goal Header */}
      <Text wrap="truncate-end">
        <Text color={sig} bold>
          {"▎ "}
        </Text>
        <Text color={headColor} bold>
          {headGlyph}
        </Text>
        <Text> </Text>
        <Text color={theme.text} bold>
          {fitToolDetail(vm.goal, Math.max(24, width - 20))}
        </Text>
        <Text color={theme.dim}>{` · ${vm.elapsedLabel}`}</Text>
      </Text>

      {/* Progress Pills */}
      <Text wrap="truncate-end">
        <Text color={sig}>{"▎ "}</Text>
        <Text color={vm.working > 0 ? theme.accent : theme.dim} bold={vm.working > 0}>
          {`${vm.working} working`}
        </Text>
        <Text color={theme.dim}>{" · "}</Text>
        <Text color={vm.done > 0 ? theme.success : theme.dim}>{`${vm.done} done`}</Text>
        <Text color={theme.dim}>{" · "}</Text>
        <Text color={vm.failed > 0 ? theme.danger : theme.dim} bold={vm.failed > 0}>
          {`${vm.failed} failed`}
        </Text>
        <Text color={theme.dim}>{" / "}</Text>
        <Text color={theme.muted}>{`${vm.total} agent${vm.total === 1 ? "" : "s"}`}</Text>
        <Text color={theme.dim}>{` · ${vm.elapsedLabel}`}</Text>
      </Text>

      {/* Bounded Scannable Worker Tree (recursive nested dropdowns when multi-level, flat dock otherwise) */}
      {(() => {
        const hasMultiLevel =
          (tree !== undefined && [...tree.nodes.values()].some((n) => n.childIds.length > 0)) ||
          (board !== undefined &&
            ([...board.roots].some((g) => g.teams.length > 0) ||
              [...board.current()].some((h) => h.teams.length > 0 || h.parentId !== undefined)));
        if (hasMultiLevel) {
          const nestedRoots = buildSwarmTreeNodes({
            ...(board !== undefined ? { board } : {}),
            ...(tree !== undefined ? { tree } : {}),
            now,
          });
          const nestedFlat = flattenSwarmTreeNodes(nestedRoots);
          if (nestedFlat.some((r) => r.node.depth > 0)) {
            const shownNested = nestedFlat.slice(0, Math.max(maxDockRows, 8));
            const hiddenNested = Math.max(0, nestedFlat.length - shownNested.length);
            return (
              <>
                {shownNested.map((row) => (
                  <SwarmTreeNodeRow
                    key={row.node.id}
                    theme={theme}
                    row={row}
                    width={width}
                    selected={false}
                    treeFocused={false}
                  />
                ))}
                {hiddenNested > 0 ? (
                  <Text wrap="truncate-end">
                    <Text color={theme.border}>{"▎ "}</Text>
                    <Text color={theme.border}>{"└─ "}</Text>
                    <Text
                      color={theme.dim}
                    >{`• +${hiddenNested} more agent${hiddenNested === 1 ? "" : "s"} · ${boardHint}`}</Text>
                  </Text>
                ) : null}
              </>
            );
          }
        }
        return vm.visibleWorkers.map((worker, idx) => {
          const isLast = idx === workerRowCount - 1;
          const mark = workerMark(worker.state, spinner, theme);
          const paddedName =
            worker.label.length > maxLabelLen
              ? `${worker.label.slice(0, maxLabelLen - 1)}…`
              : worker.label.padEnd(maxLabelLen, " ");
          const actionBudget = Math.max(
            20,
            Math.floor((width - maxLabelLen - 16) * (worker.finding !== undefined ? 0.55 : 1)),
          );
          const findingBudget = Math.max(16, width - maxLabelLen - actionBudget - 18);
          const actionText = fitToolDetail(worker.currentAction, actionBudget);
          const findingText =
            worker.finding !== undefined ? fitToolDetail(worker.finding, findingBudget) : undefined;
          const pill = formatModelEffortPill(worker.model, worker.effort, width < 96);
          const modelTag = pill !== undefined ? ` [${pill}]` : "";

          return (
            <Text key={worker.id} wrap="truncate-end">
              <Text color={theme.border}>{"▎ "}</Text>
              <Text color={theme.border}>{isLast ? "└─ " : "├─ "}</Text>
              <Text
                color={mark.color}
                bold={worker.state === "failed" || worker.state === "needs-you"}
              >
                {mark.glyph}
              </Text>
              <Text> </Text>
              <Text
                color={worker.state === "done" ? theme.muted : theme.text}
                bold={worker.state === "working"}
              >
                {paddedName}
              </Text>
              {modelTag.length > 0 ? <Text color={theme.dim}>{modelTag}</Text> : null}
              <Text>{"  "}</Text>
              <Text color={worker.state === "failed" ? theme.danger : theme.muted}>
                {actionText}
              </Text>
              {findingText !== undefined ? (
                <>
                  <Text color={theme.dim}>{" · "}</Text>
                  <Text color={theme.highlight}>{findingText}</Text>
                </>
              ) : null}
            </Text>
          );
        });
      })()}

      {hasHiddenWorkerRow &&
      !(
        (tree !== undefined && [...tree.nodes.values()].some((n) => n.childIds.length > 0)) ||
        (board !== undefined &&
          ([...board.roots].some((g) => g.teams.length > 0) ||
            [...board.current()].some((h) => h.teams.length > 0 || h.parentId !== undefined)))
      ) ? (
        <Text wrap="truncate-end">
          <Text color={theme.border}>{"▎ "}</Text>
          <Text color={theme.border}>{"└─ "}</Text>
          <Text color={theme.dim}>
            {`• +${vm.hiddenWorkers} more agent${vm.hiddenWorkers === 1 ? "" : "s"}${hiddenParts.length > 0 ? ` (${hiddenParts.join(" · ")})` : ""} · ${boardHint}`}
          </Text>
        </Text>
      ) : null}

      {/* Unified Bounded Background Processes Section (when present) */}
      {vm.visibleProcesses.length > 0 ? (
        <>
          <Text wrap="truncate-end">
            <Text color={theme.border}>{"▎ "}</Text>
            <Text color={theme.dim}>{"─ Processes ─"}</Text>
          </Text>
          {vm.visibleProcesses.map((proc, idx) => {
            const isLast = vm.hiddenProcesses === 0 && idx === vm.visibleProcesses.length - 1;
            const glyph = proc.status === "done" ? "✓" : proc.status === "failed" ? "✗" : spinner;
            const tone =
              proc.status === "done"
                ? theme.success
                : proc.status === "failed"
                  ? theme.danger
                  : theme.accent;
            const time = proc.elapsedMs !== undefined ? ` · ${teamClock(proc.elapsedMs)}` : "";
            return (
              <Text key={proc.id} wrap="truncate-end">
                <Text color={theme.border}>{"▎ "}</Text>
                <Text color={theme.border}>{isLast ? "└─ " : "├─ "}</Text>
                <Text color={tone}>{glyph}</Text>
                <Text> </Text>
                <Text color={theme.text}>{proc.label}</Text>
                {proc.detail !== undefined ? (
                  <Text color={theme.dim}>{` · ${fitToolDetail(proc.detail, 48)}`}</Text>
                ) : null}
                <Text color={theme.dim}>{time}</Text>
              </Text>
            );
          })}
          {vm.hiddenProcesses > 0 ? (
            <Text wrap="truncate-end">
              <Text color={theme.border}>{"▎ "}</Text>
              <Text color={theme.border}>{"└─ "}</Text>
              <Text
                color={theme.dim}
              >{`• +${vm.hiddenProcesses} more process${vm.hiddenProcesses === 1 ? "" : "es"} · /ps`}</Text>
            </Text>
          ) : null}
        </>
      ) : null}

      {/* Live Inter-Agent Board Feed */}
      {vm.handoffs.length > 0 ? (
        <>
          <Text wrap="truncate-end">
            <Text color={theme.border}>{"▎ "}</Text>
            <Text color={theme.dim}>{"─ Board Handoffs ─"}</Text>
          </Text>
          {vm.handoffs.map((entry, idx) => {
            const isLast = idx === vm.handoffs.length - 1;
            const isBoard = entry.to.toLowerCase() === "board" || entry.to.toLowerCase() === "all";
            return (
              <Text key={`${entry.no}-${entry.from}-${entry.to}`} wrap="truncate-end">
                <Text color={theme.border}>{"▎ "}</Text>
                <Text color={theme.border}>{isLast ? "└─ " : "├─ "}</Text>
                <Text color={theme.accent} bold>
                  {entry.from}
                </Text>
                <Text color={theme.dim}>{" → "}</Text>
                <Text color={isBoard ? sig : theme.highlight} bold={isBoard}>
                  {entry.to}
                </Text>
                <Text color={theme.dim}>{": "}</Text>
                <Text color={theme.text}>
                  {fitToolDetail(
                    entry.content,
                    Math.max(24, width - entry.from.length - entry.to.length - 14),
                  )}
                </Text>
              </Text>
            );
          })}
        </>
      ) : null}
    </Box>
  );
});

// ============================================================================
// T3-Code Swarm Sidebar: Recursive Dropdown Tree (Top) + Message Board (Bottom)
// ============================================================================

export type SwarmTreeNodeStatus =
  "working" | "waiting" | "done" | "failed" | "needs-you" | "stopped" | "killed" | "cancelled";

/** Stable synthetic node id for the collapsible `▸ Previous agents · N` bottom section. */
export const PREVIOUS_AGENTS_GROUP_ID = "__previous_agents__";

const TERMINAL_SWARM_STATUSES: ReadonlySet<SwarmTreeNodeStatus> = new Set([
  "done",
  "failed",
  "stopped",
  "killed",
  "cancelled",
]);

/** True when a swarm node status is terminal (`done`, `failed`, `stopped`, `killed`, `cancelled`). */
export function isTerminalSwarmStatus(status: SwarmTreeNodeStatus): boolean {
  return TERMINAL_SWARM_STATUSES.has(status);
}

/** True when a node AND every descendant in its subtree are terminal. */
export function isSubtreeTerminal(node: SwarmTreeNode): boolean {
  if (!isTerminalSwarmStatus(node.status)) return false;
  return node.children.every((child) => isSubtreeTerminal(child));
}

function subtreeFinishedAt(node: SwarmTreeNode): number {
  let latest =
    node.endedAt ??
    (node.startedAt !== undefined && node.elapsedMs !== undefined
      ? node.startedAt + node.elapsedMs
      : (node.startedAt ?? 0));
  for (const child of node.children) {
    latest = Math.max(latest, subtreeFinishedAt(child));
  }
  return latest;
}

/**
 * Partition top-level tree roots into:
 *  - `active`: running / waiting / needs-you roots (plus any parent with >= 1 active descendant;
 *    completed children stay inline under their active parent to preserve live progress context).
 *  - `previous`: top-level roots whose entire subtree is terminal (`done`/`stopped`/`killed`/`cancelled`/`failed`),
 *    sorted most-recently-finished first.
 */
export function partitionSwarmTreeRoots(roots: readonly SwarmTreeNode[]): {
  readonly active: readonly SwarmTreeNode[];
  readonly previous: readonly SwarmTreeNode[];
  readonly previousFailedCount: number;
} {
  const active: SwarmTreeNode[] = [];
  const previousIndexed: {
    readonly node: SwarmTreeNode;
    readonly idx: number;
    readonly fin: number;
  }[] = [];
  roots.forEach((node, idx) => {
    if (isSubtreeTerminal(node)) {
      previousIndexed.push({ node, idx, fin: subtreeFinishedAt(node) });
    } else {
      active.push(node);
    }
  });
  previousIndexed.sort((a, b) => (b.fin !== a.fin ? b.fin - a.fin : b.idx - a.idx));
  const previous = previousIndexed.map((entry) => entry.node);
  const hasFailed = (n: SwarmTreeNode): boolean =>
    n.status === "failed" || n.children.some((c) => hasFailed(c));
  const previousFailedCount = previous.filter(hasFailed).length;
  return { active, previous, previousFailedCount };
}

/**
 * Recursive swarm agent node (1:1 compatible with `@omega/core` `SwarmTreeNode`,
 * `TeamBoardModel`, and `SocietyTree`). Supports arbitrary depth (`agent -> sub-agent -> sub-sub-agent -> ...`).
 */
export interface SwarmTreeNode {
  readonly id: string;
  readonly name: string;
  readonly role?: string;
  readonly parentId?: string;
  readonly depth: number;
  readonly status: SwarmTreeNodeStatus;
  readonly model?: string;
  readonly effort?: string;
  readonly currentAction?: string;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly elapsedMs?: number;
  readonly children: readonly SwarmTreeNode[];
}

export interface FlattenedSwarmTreeRow {
  readonly node: SwarmTreeNode;
  readonly rails: string;
  readonly branch: string;
  readonly hasChildren: boolean;
  readonly isCollapsed: boolean;
  readonly descendantCount: number;
  readonly urgentDescendant?: "needs-you" | "failed";
  readonly filterRefs: readonly string[];
  /** True for the synthetic `▸ Previous agents · N` collapsible header row at the bottom of the Agent Tree. */
  readonly isPreviousGroup?: boolean;
  /** Number of top-level previous agents inside the group (for `Previous agents · N`). */
  readonly previousCount?: number;
  /** Number of failed previous agents inside the group (for `· F failed` urgency tint). */
  readonly previousFailedCount?: number;
}

const normAgentRef = (value: string | undefined): string =>
  typeof value === "string" ? value.trim().replace(/^@+/u, "").toLowerCase() : "";

function mapBoardHelperStatus(helper: TeamHelper): SwarmTreeNodeStatus {
  const st = stateOf(helper);
  if (st === "needs you") return "needs-you";
  if (st === "failed" || st === "could not") return "failed";
  if (st === "stopped" || st === "no end") return "stopped";
  if (st === "done" || st === "unconfirmed") return "done";
  if (st === "waiting" || st === "not begun") return "waiting";
  return "working";
}

function mapSocietyStatus(status: string): SwarmTreeNodeStatus {
  switch (status) {
    case "ok":
    case "done":
    case "succeeded":
      return "done";
    case "failed":
    case "timed_out":
      return "failed";
    case "stopped":
      return "stopped";
    case "killed":
      return "killed";
    case "cancelled":
    case "canceled":
      return "cancelled";
    case "not_begun":
    case "waiting":
      return "waiting";
    case "needs-you":
    case "needs you":
      return "needs-you";
    default:
      return "working";
  }
}

/** Build an arbitrary-depth recursive `SwarmTreeNode[]` forest from `nodes`, `board`, or `tree`. */
export function buildSwarmTreeNodes(input: {
  readonly nodes?: readonly SwarmTreeNode[];
  readonly board?: TeamBoardModel;
  readonly tree?: SocietyTree;
  readonly now?: number;
}): readonly SwarmTreeNode[] {
  const now = input.now ?? Date.now();

  if (input.nodes !== undefined && input.nodes.length > 0) {
    // Normalize depths & guard against accidental cycles in external node trees.
    const normalize = (
      node: SwarmTreeNode,
      depth: number,
      seen: ReadonlySet<string>,
    ): SwarmTreeNode => {
      const nextSeen = new Set(seen);
      nextSeen.add(node.id);
      const kids = node.children
        .filter((c) => !nextSeen.has(c.id))
        .map((c) => normalize(c, depth + 1, nextSeen));
      const elapsedMs =
        node.elapsedMs ??
        (node.startedAt !== undefined
          ? Math.max(0, (node.endedAt ?? now) - node.startedAt)
          : undefined);
      return {
        ...node,
        depth,
        ...(elapsedMs !== undefined ? { elapsedMs } : {}),
        children: kids,
      };
    };
    return input.nodes.map((n) => normalize(n, 0, new Set()));
  }

  if (input.board !== undefined) {
    const ordered: TeamHelper[] = [];
    const seen = new Set<string>();
    const addHelper = (h: TeamHelper): void => {
      if (seen.has(h.id)) return;
      seen.add(h.id);
      ordered.push(h);
      for (const sub of h.teams) walkGroup(sub);
    };
    const walkGroup = (g: TeamGroup): void => {
      for (const h of g.helpers) addHelper(h);
      for (const sub of g.teams) walkGroup(sub);
    };
    for (const root of input.board.roots) walkGroup(root);
    for (const h of input.board.current()) addHelper(h);

    const byId = new Map<string, TeamHelper>();
    const byRef = new Map<string, TeamHelper>();
    for (const h of ordered) {
      byId.set(h.id, h);
      for (const ref of [h.id, h.memberId, h.name]) {
        const k = normAgentRef(ref);
        if (k !== "" && !byRef.has(k)) byRef.set(k, h);
      }
    }

    const leaderOfGroup = new Map<TeamGroup, TeamHelper>();
    const regLeaders = (g: TeamGroup): void => {
      const exact = g.helpers.find((h) => normAgentRef(h.memberId) === normAgentRef(g.nodeId));
      const leader = exact ?? (g.helpers.length === 1 ? g.helpers[0] : undefined);
      if (leader !== undefined) leaderOfGroup.set(g, leader);
      for (const h of g.helpers) for (const sub of h.teams) regLeaders(sub);
      for (const sub of g.teams) regLeaders(sub);
    };
    for (const root of input.board.roots) regLeaders(root);

    const parentOf = new Map<string, TeamHelper>();
    for (const h of ordered) {
      let parent: TeamHelper | undefined;
      if (h.parentId !== undefined) {
        const found = byId.get(h.parentId) ?? byRef.get(normAgentRef(h.parentId));
        if (found !== undefined && found.id !== h.id) parent = found;
      }
      if (parent === undefined && h.team?.of !== undefined && byId.has(h.team.of.id)) {
        if (h.team.of.id !== h.id) parent = h.team.of;
      }
      if (parent === undefined && h.team?.parent !== undefined) {
        const pLeader = leaderOfGroup.get(h.team.parent);
        if (pLeader !== undefined && pLeader.id !== h.id) parent = pLeader;
      }
      if (parent !== undefined) {
        let walk: TeamHelper | undefined = parent;
        let cyclic = false;
        const trail = new Set<string>([h.id]);
        while (walk !== undefined) {
          if (trail.has(walk.id)) {
            cyclic = true;
            break;
          }
          trail.add(walk.id);
          walk = parentOf.get(walk.id);
        }
        if (!cyclic) parentOf.set(h.id, parent);
      }
    }

    const childrenOf = new Map<string, TeamHelper[]>();
    const roots: TeamHelper[] = [];
    for (const h of ordered) {
      const parent = parentOf.get(h.id);
      if (parent === undefined) roots.push(h);
      else {
        const list = childrenOf.get(parent.id);
        if (list === undefined) childrenOf.set(parent.id, [h]);
        else list.push(h);
      }
    }

    const toNode = (h: TeamHelper, depth: number, trail: ReadonlySet<string>): SwarmTreeNode => {
      const nextTrail = new Set(trail);
      nextTrail.add(h.id);
      const kids = (childrenOf.get(h.id) ?? [])
        .filter((c) => !nextTrail.has(c.id))
        .map((c) => toNode(c, depth + 1, nextTrail));
      const label = h.memberId.includes("-") || h.memberId.includes("_") ? h.memberId : h.name;
      return {
        id: h.id,
        name: label,
        ...(h.role !== undefined ? { role: h.role } : {}),
        ...(parentOf.get(h.id) !== undefined ? { parentId: parentOf.get(h.id)!.id } : {}),
        depth,
        status: mapBoardHelperStatus(h),
        ...(h.model !== undefined ? { model: h.model } : {}),
        ...(h.effort !== undefined ? { effort: h.effort } : {}),
        currentAction: actionOfHelper(h),
        startedAt: h.begunAt ?? h.handedAt,
        ...(h.endedAt !== undefined ? { endedAt: h.endedAt } : {}),
        elapsedMs: timeOfHelper(h, now),
        children: kids,
      };
    };

    return roots.map((r) => toNode(r, 0, new Set()));
  }

  const tree = input.tree;
  const rootNodeId = tree?.rootId;
  if (tree !== undefined && rootNodeId !== undefined) {
    const visitSocietyNode = (
      nodeId: string,
      depth: number,
      trail: ReadonlySet<string>,
    ): SwarmTreeNode[] => {
      if (trail.has(nodeId)) return [];
      const node = tree.nodes.get(nodeId);
      if (node === undefined) return [];
      const nextTrail = new Set(trail);
      nextTrail.add(nodeId);

      // Build child nodes from sub-nodes
      const subNodes = node.childIds.flatMap((cid) =>
        visitSocietyNode(cid, depth + (node.agents.length === 1 ? 1 : 0), nextTrail),
      );

      // Map agents in this SocietyNode (respecting explicit agent.parentId if present!)
      const agentNodes: SwarmTreeNode[] = node.agents.map((agent) => {
        const rawModel: unknown = ownField(agent, "model");
        const model =
          typeof rawModel === "string" && rawModel.trim() !== "" ? rawModel.trim() : undefined;
        const rawEffort: unknown = ownField(agent, "effort") ?? ownField(agent, "reasoningEffort");
        const effort =
          typeof rawEffort === "string" && rawEffort.trim() !== "" ? rawEffort.trim() : undefined;
        const rawParent: unknown = ownField(agent, "parentId") ?? ownField(agent, "parentAgentId");
        const parentId =
          typeof rawParent === "string" && rawParent.trim() !== "" ? rawParent.trim() : undefined;
        const rawRole: unknown = ownField(agent, "role");
        const role =
          typeof rawRole === "string" && rawRole.trim() !== "" ? rawRole.trim() : undefined;
        const action =
          agent.lastTool !== undefined && agent.lastTool.length > 0
            ? compactToolActionLabel(agent.lastTool, agent.activity, 44)
            : (agent.activity ?? "working");
        const elapsedMs =
          agent.startedAt !== undefined
            ? Math.max(0, (agent.endedAt ?? now) - agent.startedAt)
            : undefined;
        return {
          id: agent.id,
          name: agent.label || agent.id,
          ...(role !== undefined ? { role } : {}),
          ...(parentId !== undefined ? { parentId } : {}),
          depth,
          status: mapSocietyStatus(agent.state ?? agent.status),
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
          currentAction: action,
          ...(agent.startedAt !== undefined ? { startedAt: agent.startedAt } : {}),
          ...(agent.endedAt !== undefined ? { endedAt: agent.endedAt } : {}),
          ...(elapsedMs !== undefined ? { elapsedMs } : {}),
          children: [],
        };
      });

      if (agentNodes.length === 1 && subNodes.length > 0) {
        return [{ ...agentNodes[0]!, children: subNodes }];
      }
      if (agentNodes.length === 0) return subNodes;

      // Resolve intra-node parentId links if agents reference each other
      const byId = new Map<string, SwarmTreeNode>(agentNodes.map((a) => [a.id, a]));
      const byName = new Map<string, SwarmTreeNode>(
        agentNodes.map((a) => [normAgentRef(a.name), a]),
      );
      const kidsMap = new Map<string, SwarmTreeNode[]>();
      const top: SwarmTreeNode[] = [];
      for (const a of agentNodes) {
        const parent =
          a.parentId !== undefined
            ? (byId.get(a.parentId) ?? byName.get(normAgentRef(a.parentId)))
            : undefined;
        if (parent !== undefined && parent.id !== a.id) {
          const list = kidsMap.get(parent.id);
          if (list === undefined) kidsMap.set(parent.id, [a]);
          else list.push(a);
        } else {
          top.push(a);
        }
      }
      const attach = (n: SwarmTreeNode, d: number, seenIds: ReadonlySet<string>): SwarmTreeNode => {
        const nextSeen = new Set(seenIds);
        nextSeen.add(n.id);
        const directKids = (kidsMap.get(n.id) ?? [])
          .filter((c) => !nextSeen.has(c.id))
          .map((c) => attach(c, d + 1, nextSeen));
        return { ...n, depth: d, children: directKids };
      };
      const attached = top.map((t) => attach(t, depth, new Set()));
      return [...attached, ...subNodes];
    };

    return visitSocietyNode(rootNodeId, 0, new Set());
  }

  return [];
}

function summarizeSubtree(node: SwarmTreeNode): {
  readonly count: number;
  readonly urgent?: "needs-you" | "failed";
  readonly refs: readonly string[];
} {
  let count = 0;
  let urgent: "needs-you" | "failed" | undefined;
  const refs = new Set<string>();
  const idRef = normAgentRef(node.id);
  const nameRef = normAgentRef(node.name);
  if (idRef !== "") refs.add(idRef);
  if (nameRef !== "") refs.add(nameRef);
  for (const child of node.children) {
    const sub = summarizeSubtree(child);
    count += 1 + sub.count;
    for (const r of sub.refs) refs.add(r);
    if (child.status === "needs-you" || sub.urgent === "needs-you") urgent = "needs-you";
    else if (urgent === undefined && (child.status === "failed" || sub.urgent === "failed")) {
      urgent = "failed";
    }
  }
  return { count, ...(urgent !== undefined ? { urgent } : {}), refs: [...refs] };
}

/** Flatten visible recursive `SwarmTreeNode`s respecting `collapsed` and optional `▸ Previous agents · N` bottom grouping. */
export function flattenSwarmTreeNodes(
  roots: readonly SwarmTreeNode[],
  collapsed: ReadonlySet<string> = new Set(),
  options?: {
    /** When true, partition terminal top-level subtrees into a collapsible `▸ Previous agents · N` section at bottom. */
    readonly groupPrevious?: boolean;
    /** Whether the `Previous agents` section is currently expanded (default false = collapsed). */
    readonly previousExpanded?: boolean;
  },
): readonly FlattenedSwarmTreeRow[] {
  const out: FlattenedSwarmTreeRow[] = [];

  const visit = (nodes: readonly SwarmTreeNode[], rails: string, isRootLevel: boolean): void => {
    nodes.forEach((node, index) => {
      const isLast = index === nodes.length - 1;
      const branch = isRootLevel ? "" : isLast ? "└ " : "├ ";
      const hasChildren = node.children.length > 0;
      const isCollapsed = hasChildren && collapsed.has(node.id);
      const summary = summarizeSubtree(node);
      out.push({
        node,
        rails,
        branch,
        hasChildren,
        isCollapsed,
        descendantCount: summary.count,
        ...(summary.urgent !== undefined ? { urgentDescendant: summary.urgent } : {}),
        filterRefs: summary.refs,
      });
      if (hasChildren && !isCollapsed) {
        const nextRails = isRootLevel ? rails : rails + (isLast ? "  " : "│ ");
        visit(node.children, nextRails, false);
      }
    });
  };

  if (options?.groupPrevious !== true) {
    visit(roots, "", true);
    return out;
  }

  const { active, previous, previousFailedCount } = partitionSwarmTreeRoots(roots);
  visit(active, "", true);

  if (previous.length > 0) {
    const isExpanded = options.previousExpanded === true;
    const allRefs = new Set<string>();
    let totalAgents = 0;
    for (const prev of previous) {
      const summary = summarizeSubtree(prev);
      totalAgents += 1 + summary.count;
      for (const ref of summary.refs) allRefs.add(ref);
    }
    const groupNode: SwarmTreeNode = {
      id: PREVIOUS_AGENTS_GROUP_ID,
      name: "Previous agents",
      depth: 0,
      status: previousFailedCount > 0 ? "failed" : "done",
      children: previous,
    };
    out.push({
      node: groupNode,
      rails: "",
      branch: "",
      hasChildren: true,
      isCollapsed: !isExpanded,
      descendantCount: totalAgents,
      ...(previousFailedCount > 0 ? { urgentDescendant: "failed" as const } : {}),
      filterRefs: [...allRefs],
      isPreviousGroup: true,
      previousCount: previous.length,
      previousFailedCount,
    });
    if (isExpanded) {
      visit(previous, "", false);
    }
  }

  return out;
}

function wrapToCells(text: string, maxCells: number): readonly string[] {
  const cleaned = text.replace(/\s+/gu, " ").trim();
  if (cleaned === "" || maxCells <= 0) return [];
  const words = cleaned.split(" ");
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (current === "") {
      if (cellWidth(word) <= maxCells) {
        current = word;
      } else {
        let rest = word;
        while (cellWidth(rest) > maxCells) {
          const piece = cutToCells(rest, maxCells);
          if (piece === "") break;
          lines.push(piece);
          rest = rest.slice(piece.length);
        }
        current = rest;
      }
      continue;
    }
    const candidate = `${current} ${word}`;
    if (cellWidth(candidate) <= maxCells) {
      current = candidate;
    } else {
      lines.push(current);
      if (cellWidth(word) <= maxCells) {
        current = word;
      } else {
        let rest = word;
        while (cellWidth(rest) > maxCells) {
          const piece = cutToCells(rest, maxCells);
          if (piece === "") break;
          lines.push(piece);
          rest = rest.slice(piece.length);
        }
        current = rest;
      }
    }
  }
  if (current !== "") lines.push(current);
  return lines;
}

function treeStatusGlyph(
  status: SwarmTreeNodeStatus,
  theme: TuiTheme,
): { readonly glyph: string; readonly color: string; readonly bold?: boolean } {
  switch (status) {
    case "done":
      return { glyph: "✓", color: theme.success };
    case "failed":
      return { glyph: "✗", color: theme.danger, bold: true };
    case "needs-you":
      return { glyph: "!", color: theme.warn, bold: true };
    case "waiting":
      return { glyph: "○", color: theme.dim };
    case "stopped":
    case "killed":
    case "cancelled":
      return { glyph: "–", color: theme.dim };
    default:
      return { glyph: "●", color: theme.accent };
  }
}

function boardTagColor(tag: BoardPostTag, theme: TuiTheme): string {
  switch (tag) {
    case "done":
      return theme.success;
    case "finding":
      return theme.accent;
    case "stall":
      return theme.warn;
    case "error":
      return theme.danger;
    default:
      return theme.muted;
  }
}

interface SwarmTreeNodeRowProps extends WithTheme {
  readonly row: FlattenedSwarmTreeRow;
  readonly width: number;
  readonly selected: boolean;
  readonly treeFocused: boolean;
}

const SwarmTreeNodeRow = memo(function SwarmTreeNodeRow({
  theme,
  row,
  width,
  selected,
  treeFocused,
}: SwarmTreeNodeRowProps) {
  const { node, rails, branch, hasChildren, isCollapsed, descendantCount, urgentDescendant } = row;
  if (row.isPreviousGroup === true) {
    const marker = selected ? (treeFocused ? "› " : "• ") : "  ";
    const chev = isCollapsed ? "▸ " : "▾ ";
    const count = row.previousCount ?? node.children.length;
    const failedCount = row.previousFailedCount ?? 0;
    const headText = `Previous agents · ${plainNumber(count)}`;
    const failText = failedCount > 0 ? ` · ${plainNumber(failedCount)} failed` : "";
    const hint = isCollapsed && width >= 54 ? "  Enter to expand" : "";
    return (
      <Text wrap="truncate-end">
        <Text color={selected ? theme.accent : theme.dim} bold={selected}>
          {marker}
        </Text>
        <Text
          color={failedCount > 0 ? theme.danger : theme.accent}
          bold={selected || failedCount > 0}
        >
          {chev}
        </Text>
        <Text color={selected ? theme.accent : theme.muted} bold={selected || failedCount > 0}>
          {cutToCells(headText, Math.max(8, width - 6))}
        </Text>
        {failText !== "" ? (
          <Text color={theme.danger} bold>
            {failText}
          </Text>
        ) : null}
        {hint !== "" ? <Text color={theme.dim}>{hint}</Text> : null}
      </Text>
    );
  }
  const compact = width < 64;
  const maxRailCells = Math.max(0, Math.min(compact ? 8 : 16, Math.floor(width * 0.32)));
  const rawPrefix = `${rails}${branch}`;
  const prefix =
    cellWidth(rawPrefix) <= maxRailCells
      ? rawPrefix
      : rawPrefix.slice(Math.max(0, rawPrefix.length - maxRailCells));
  const chevron = hasChildren ? (isCollapsed ? "▸ " : "▾ ") : "";
  const status = treeStatusGlyph(node.status, theme);
  const rawName = node.name.startsWith("@") ? node.name : `@${node.name}`;
  const badge = isCollapsed && descendantCount > 0 ? ` +${plainNumber(descendantCount)}` : "";
  const elapsed =
    node.elapsedMs !== undefined && node.elapsedMs >= 1_000 ? teamClock(node.elapsedMs) : "";
  const pill = formatModelEffortPill(node.model, node.effort, compact);
  const pillRendered = pill !== undefined ? `[${pill}]` : "";

  const marker = selected ? (treeFocused ? "› " : "• ") : "  ";
  const fixedLeft = cellWidth(marker) + cellWidth(prefix) + cellWidth(chevron) + 2;
  const rightReserve = elapsed !== "" ? cellWidth(elapsed) + 1 : 0;
  const avail = Math.max(6, width - fixedLeft - rightReserve);

  const nameMax = Math.max(
    6,
    Math.min(
      compact ? 15 : 22,
      avail - cellWidth(badge) - (pillRendered !== "" && avail >= 22 ? 12 : 0),
    ),
  );
  const nameShown =
    cellWidth(rawName) <= nameMax ? rawName : `${cutToCells(rawName, Math.max(1, nameMax - 1))}…`;
  let used = cellWidth(nameShown) + cellWidth(badge);

  let pillShown = "";
  if (pillRendered !== "" && avail - used >= 7) {
    const pillBudget = Math.min(compact ? 14 : 22, avail - used - 1);
    pillShown =
      cellWidth(pillRendered) <= pillBudget
        ? pillRendered
        : `${cutToCells(pillRendered, Math.max(1, pillBudget - 2))}…]`;
    used += 1 + cellWidth(pillShown);
  }

  let actionShown = "";
  const actionBudget = avail - used - 2;
  if (actionBudget >= 6 && node.currentAction !== undefined && node.currentAction.trim() !== "") {
    actionShown = fitToolDetail(node.currentAction, actionBudget);
    used += 2 + cellWidth(actionShown);
  }

  const gap = Math.max(1, width - fixedLeft - used - (elapsed !== "" ? cellWidth(elapsed) : 0));
  const badgeColor =
    urgentDescendant === "failed"
      ? theme.danger
      : urgentDescendant === "needs-you"
        ? theme.warn
        : theme.accent;

  return (
    <Text wrap="truncate-end">
      <Text color={selected ? theme.accent : theme.dim} bold={selected}>
        {marker}
      </Text>
      {prefix !== "" ? <Text color={theme.border}>{frameSigns(prefix)}</Text> : null}
      {chevron !== "" ? (
        <Text color={theme.accent} bold={selected}>
          {chevron}
        </Text>
      ) : null}
      <Text color={status.color} bold={status.bold === true}>
        {`${status.glyph} `}
      </Text>
      <Text
        color={selected ? theme.accent : node.status === "done" ? theme.muted : theme.text}
        bold={selected || node.depth === 0}
      >
        {nameShown}
      </Text>
      {badge !== "" ? (
        <Text color={badgeColor} bold>
          {badge}
        </Text>
      ) : null}
      {pillShown !== "" ? <Text color={theme.dim}>{` ${pillShown}`}</Text> : null}
      {actionShown !== "" ? (
        <Text color={node.status === "failed" ? theme.danger : theme.muted}>
          {`  ${actionShown}`}
        </Text>
      ) : null}
      {elapsed !== "" ? (
        <>
          <Text>{" ".repeat(gap)}</Text>
          <Text color={node.status === "failed" ? theme.danger : theme.dim}>{elapsed}</Text>
        </>
      ) : null}
    </Text>
  );
});

interface RenderedBoardLine {
  readonly key: string;
  readonly seq: number;
  readonly kind: "header" | "body" | "notice";
  readonly selected?: boolean;
  readonly post?: BoardHandoffEntry;
  readonly tag?: BoardPostTag;
  readonly text?: string;
}

interface SwarmBoardLineRowProps extends WithTheme {
  readonly line: RenderedBoardLine;
  readonly width: number;
  readonly boardFocused: boolean;
}

const SwarmBoardLineRow = memo(function SwarmBoardLineRow({
  theme,
  line,
  width,
  boardFocused,
}: SwarmBoardLineRowProps) {
  if (line.kind === "notice") {
    return (
      <Text wrap="truncate-end" color={theme.accent} bold>
        {`  ${cutToCells(line.text ?? "", Math.max(4, width - 2))}`}
      </Text>
    );
  }
  if (line.kind === "body") {
    return (
      <Text wrap="truncate-end" color={theme.text}>
        {`  ${cutToCells(line.text ?? "", Math.max(4, width - 2))}`}
      </Text>
    );
  }
  const post = line.post!;
  const marker = line.selected === true ? (boardFocused ? "› " : "• ") : "  ";
  const seqText = `#${plainNumber(post.no)} `;
  const fromRaw = post.from.startsWith("@") ? post.from : `@${post.from}`;
  const toRaw = post.to.startsWith("@") ? post.to : `@${post.to}`;
  const tagText = line.tag !== undefined ? `[${line.tag}]` : "";
  const maxParty = Math.max(6, Math.floor((width - 14 - cellWidth(tagText)) / 2));
  const fromShown =
    cellWidth(fromRaw) <= maxParty ? fromRaw : `${cutToCells(fromRaw, maxParty - 1)}…`;
  const toShown = cellWidth(toRaw) <= maxParty ? toRaw : `${cutToCells(toRaw, maxParty - 1)}…`;
  const used =
    cellWidth(marker) +
    cellWidth(seqText) +
    cellWidth(fromShown) +
    3 +
    cellWidth(toShown) +
    cellWidth(tagText);
  const gap = Math.max(1, width - used);
  const isAll = toRaw.toLowerCase() === "@all" || toRaw.toLowerCase() === "@board";

  return (
    <Text wrap="truncate-end">
      <Text color={line.selected === true ? theme.accent : theme.dim} bold={line.selected === true}>
        {marker}
      </Text>
      <Text color={theme.dim}>{seqText}</Text>
      <Text color={theme.accent} bold>
        {fromShown}
      </Text>
      <Text color={theme.dim}>{" → "}</Text>
      <Text color={isAll ? (theme.signature ?? theme.accent) : theme.highlight} bold>
        {toShown}
      </Text>
      {tagText !== "" ? (
        <>
          <Text>{" ".repeat(gap)}</Text>
          <Text color={boardTagColor(line.tag!, theme)} bold>
            {tagText}
          </Text>
        </>
      ) : null}
    </Text>
  );
});

export interface SwarmTreeSidebarProps extends WithTheme {
  /** Explicit sidebar width in terminal columns (never reads raw `process.stdout.columns`). */
  readonly columns: number;
  /** Explicit sidebar height in terminal rows. */
  readonly rows: number;
  /** Swarm title / goal shown at top of sidebar. */
  readonly title?: string;
  /** Optional live TeamBoardModel (tree + bounded boardFeed). */
  readonly board?: TeamBoardModel;
  /** Optional live SocietyTree (nested nodes + messages). */
  readonly tree?: SocietyTree;
  /** Optional direct recursive SwarmTreeNode forest (1:1 `@omega/core` schema). */
  readonly nodes?: readonly SwarmTreeNode[];
  /** Optional explicit Message Board posts (bounded to 200 via SwarmBoardRingBuffer). */
  readonly messages?: readonly BoardHandoffEntry[];
  /** Deterministic timestamp override for tests & screenshots. */
  readonly now?: number;
  /** Enable keyboard (`Tab`, `↑/↓`, `Enter`/`Space`, `←/→`, `f`, `End`) and SGR mouse click handling. Default true. */
  readonly interactive?: boolean;
  readonly initialCollapsed?: ReadonlySet<string>;
  /** Whether the collapsible `▸ Previous agents · N` section starts expanded (default false = collapsed). */
  readonly initialPreviousExpanded?: boolean;
  readonly initialFocus?: "tree" | "board";
  readonly initialFilter?: "all" | "selected";
  readonly initialSelectedId?: string;
  readonly initialExpandedPosts?: ReadonlySet<number>;
  readonly onSelectAgent?: (node: SwarmTreeNode) => void;
  readonly onInspectAgent?: (node: SwarmTreeNode) => void;
}

/**
 * T3-Code-grade Swarm Sidebar:
 *  - Top half: recursive `Agent -> Sub-agent -> Sub-sub-agent` dropdown tree with Menlo-safe
 *    `▾`/`▸` chevrons, `│ `/`├ `/`└ ` rails, status glyphs, `@name`, collapsed `+N` descendant badges,
 *    `model · effort` pills, live action, and elapsed duration.
 *  - Bottom half: docked live Message Board (`─── Message Board · N ─── [All]` / `[@agent]`)
 *    backed by a strictly bounded 200-message ring buffer with `#seq`, sender → `@recipient`,
 *    `[done]`/`[finding]`/`[stall]`/`[error]` pills, click/Enter post expansion, auto-follow, and `Tab` focus.
 */
export const SwarmTreeSidebar = memo(function SwarmTreeSidebar({
  theme,
  columns,
  rows,
  title,
  board,
  tree,
  nodes: nodesProp,
  messages: messagesProp,
  now: nowProp,
  interactive = true,
  initialCollapsed,
  initialPreviousExpanded = false,
  initialFocus = "tree",
  initialFilter = "all",
  initialSelectedId,
  initialExpandedPosts,
  onSelectAgent,
  onInspectAgent,
}: SwarmTreeSidebarProps) {
  const width = Math.max(24, Math.floor(columns));
  const height = Math.max(10, Math.floor(rows));
  const now = nowProp ?? Date.now();

  const roots = useMemo(
    () =>
      buildSwarmTreeNodes({
        ...(nodesProp !== undefined ? { nodes: nodesProp } : {}),
        ...(board !== undefined ? { board } : {}),
        ...(tree !== undefined ? { tree } : {}),
        now,
      }),
    [nodesProp, board, tree, now],
  );

  // Bounded 200-message ring buffer for rendered Message Board posts
  const boundedMessages = useMemo(() => {
    const ring = new SwarmBoardRingBuffer(SWARM_BOARD_RING_CAPACITY);
    const seen = new Set<string>();
    const addEntry = (entry: Omit<BoardHandoffEntry, "no"> & { readonly no?: number }): void => {
      const content = entry.content.replace(/\s+/gu, " ").trim();
      if (content === "") return;
      const from = entry.from.trim() || "agent";
      const to = entry.to.trim() || "board";
      const key = `${entry.no ?? 0}\u0000${from}\u0000${to}\u0000${content}\u0000${entry.at}`;
      if (seen.has(key)) return;
      seen.add(key);
      ring.push({ ...entry, from, to, content });
    };
    const raw: (Omit<BoardHandoffEntry, "no"> & { readonly no?: number })[] = [];
    if (board !== undefined) {
      for (const item of board.boardFeed) raw.push(item);
    }
    if (tree !== undefined && Array.isArray(tree.messages)) {
      for (const msg of tree.messages) {
        const to = msg.to.trim() || "board";
        raw.push({
          at: msg.at,
          kind: to.toLowerCase() === "board" || to.toLowerCase() === "all" ? "finding" : "handoff",
          from: msg.from.trim() || "agent",
          to,
          content: msg.content,
        });
      }
    }
    if (messagesProp !== undefined) {
      for (const item of messagesProp) raw.push(item);
    }
    raw.sort((a, b) => (a.at !== b.at ? a.at - b.at : (a.no ?? 0) - (b.no ?? 0)));
    for (const item of raw) addEntry(item);
    return {
      entries: ring.entries(),
      totalSeen: ring.totalSeen,
      droppedCount: ring.droppedCount,
    };
  }, [board, tree, messagesProp]);

  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(
    () => new Set(initialCollapsed ?? []),
  );
  const [previousExpanded, setPreviousExpanded] = useState<boolean>(initialPreviousExpanded);
  const [focus, setFocus] = useState<"tree" | "board">(initialFocus);
  const [boardFilter, setBoardFilter] = useState<"all" | "selected">(initialFilter);
  const [selectedId, setSelectedId] = useState<string | undefined>(initialSelectedId);
  const [expandedPosts, setExpandedPosts] = useState<ReadonlySet<number>>(
    () => new Set(initialExpandedPosts ?? []),
  );
  const [selectedPostSeq, setSelectedPostSeq] = useState<number | undefined>(undefined);
  const [autoFollow, setAutoFollow] = useState(true);
  const [boardScrollOffset, setBoardScrollOffset] = useState(0);

  const flatRows = useMemo(
    () => flattenSwarmTreeNodes(roots, collapsed, { groupPrevious: true, previousExpanded }),
    [roots, collapsed, previousExpanded],
  );

  const selectedIndex = useMemo(() => {
    if (flatRows.length === 0) return -1;
    if (selectedId === undefined) return 0;
    const idx = flatRows.findIndex((r) => r.node.id === selectedId);
    return idx >= 0 ? idx : 0;
  }, [flatRows, selectedId]);

  const selectedRow = selectedIndex >= 0 ? flatRows[selectedIndex] : undefined;

  const filteredMessages = useMemo(() => {
    if (boardFilter !== "selected" || selectedRow === undefined) return boundedMessages.entries;
    const refs = new Set(selectedRow.filterRefs);
    return boundedMessages.entries.filter((entry) => boardEntryMatchesAgent(entry, refs));
  }, [boundedMessages.entries, boardFilter, selectedRow]);

  // Split vertical height cleanly: Top Half = recursive Agent Tree (+ selected inspector), Bottom Half = docked Message Board
  const headerLines = 2; // Title + summary bar
  const footerLines = height >= 16 ? 1 : 0;
  const bodyRows = Math.max(6, height - headerLines - footerLines);
  const targetBoardRows = Math.min(
    Math.max(5, Math.floor(bodyRows * 0.48)),
    Math.max(4, bodyRows - 3),
  );
  const maxTreeRows = Math.max(3, bodyRows - targetBoardRows);
  const treeVisibleBudget =
    height >= 32
      ? maxTreeRows
      : Math.min(
          maxTreeRows,
          Math.max(3, flatRows.length + (flatRows.length < maxTreeRows ? 1 : 0)),
        );
  const boardTotalRows = Math.max(3, bodyRows - treeVisibleBudget);
  const boardBodyBudget = Math.max(1, boardTotalRows - 1); // minus hairline divider header

  // Window tree rows around selectedIndex
  const treeWindow = useMemo(() => {
    if (flatRows.length <= treeVisibleBudget) {
      return { start: 0, rows: flatRows };
    }
    const half = Math.floor(treeVisibleBudget / 2);
    const maxStart = Math.max(0, flatRows.length - treeVisibleBudget);
    const start = Math.max(0, Math.min(maxStart, selectedIndex - half));
    return { start, rows: flatRows.slice(start, start + treeVisibleBudget) };
  }, [flatRows, treeVisibleBudget, selectedIndex]);

  // Render chronological board lines (bounded to 200 posts)
  const effectiveSelectedSeq = selectedPostSeq ?? filteredMessages.at(-1)?.no;
  const allBoardLines = useMemo<readonly RenderedBoardLine[]>(() => {
    const out: RenderedBoardLine[] = [];
    const previewLines = width >= 46 && boardBodyBudget >= 6 ? 2 : 1;
    const wrapWidth = Math.max(10, width - 2);
    for (const post of filteredMessages) {
      const tag = classifyBoardPostTag(post);
      const isExpanded = expandedPosts.has(post.no);
      const isSelected = focus === "board" && post.no === effectiveSelectedSeq;
      out.push({
        key: `h-${post.no}`,
        seq: post.no,
        kind: "header",
        selected: isSelected,
        post,
        ...(tag !== undefined ? { tag } : {}),
      });
      const bodyText = stripBoardTagPrefix(post.content) || post.content;
      const wrapped = wrapToCells(bodyText, wrapWidth);
      const shown = isExpanded ? wrapped : wrapped.slice(0, previewLines);
      const truncated = !isExpanded && wrapped.length > previewLines;
      shown.forEach((line, idx) => {
        const text =
          truncated && idx === shown.length - 1
            ? `${cutToCells(line, Math.max(1, wrapWidth - 1))}…`
            : line;
        out.push({
          key: `b-${post.no}-${idx}`,
          seq: post.no,
          kind: "body",
          text,
        });
      });
    }
    return out;
  }, [filteredMessages, expandedPosts, focus, effectiveSelectedSeq, width, boardBodyBudget]);

  const visibleBoardLines = useMemo<readonly RenderedBoardLine[]>(() => {
    if (allBoardLines.length === 0) return [];
    const maxOffset = Math.max(0, allBoardLines.length - boardBodyBudget);
    const offset = autoFollow ? 0 : Math.min(maxOffset, Math.max(0, boardScrollOffset));
    const end = allBoardLines.length - offset;
    const start = Math.max(0, end - boardBodyBudget);
    const slice = allBoardLines.slice(start, end);
    if (!autoFollow && offset > 0 && slice.length >= 2) {
      return [
        ...slice.slice(0, -1),
        {
          key: "scroll-notice",
          seq: -1,
          kind: "notice",
          text: `↓ ${plainNumber(offset)} newer lines below · End to follow`,
        },
      ];
    }
    return slice;
  }, [allBoardLines, boardBodyBudget, autoFollow, boardScrollOffset]);

  const toggleCollapse = useCallback((id: string) => {
    if (id === PREVIOUS_AGENTS_GROUP_ID) {
      setPreviousExpanded((prev) => !prev);
      return;
    }
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }, []);

  const togglePostExpand = useCallback((seq: number) => {
    setExpandedPosts((prev) => {
      const next = new Set(prev);
      if (!next.delete(seq)) next.add(seq);
      return next;
    });
  }, []);

  // Row map for SGR mouse clicks
  const boardHeaderScreenRow = headerLines + treeVisibleBudget; // 0-indexed within sidebar

  useInput(
    (input, key) => {
      const mouse = parseMouseEvent(input);
      if (mouse !== undefined) {
        if (mouse.kind === "wheel-up") {
          setFocus("board");
          setAutoFollow(false);
          setBoardScrollOffset((o) => o + 2);
          return;
        }
        if (mouse.kind === "wheel-down") {
          setBoardScrollOffset((o) => {
            const next = Math.max(0, o - 2);
            if (next === 0) setAutoFollow(true);
            return next;
          });
          return;
        }
        if (mouse.kind === "click" && mouse.button === "left") {
          const row0 = mouse.row - 1;
          if (row0 >= headerLines && row0 < headerLines + treeWindow.rows.length) {
            const hit = treeWindow.rows[row0 - headerLines];
            if (hit !== undefined) {
              setFocus("tree");
              setSelectedId(hit.node.id);
              onSelectAgent?.(hit.node);
              if (hit.hasChildren) toggleCollapse(hit.node.id);
              else onInspectAgent?.(hit.node);
            }
            return;
          }
          if (row0 === boardHeaderScreenRow) {
            setBoardFilter((prev) => (prev === "all" ? "selected" : "all"));
            setAutoFollow(true);
            setBoardScrollOffset(0);
            return;
          }
          if (row0 > boardHeaderScreenRow) {
            const line = visibleBoardLines[row0 - boardHeaderScreenRow - 1];
            if (line !== undefined && line.seq > 0) {
              setFocus("board");
              setSelectedPostSeq(line.seq);
              togglePostExpand(line.seq);
            }
          }
        }
        return;
      }

      if (key.tab) {
        setFocus((prev) => (prev === "tree" ? "board" : "tree"));
        return;
      }
      if (input === "f" || input === "F") {
        setBoardFilter((prev) => (prev === "all" ? "selected" : "all"));
        setAutoFollow(true);
        setBoardScrollOffset(0);
        return;
      }

      if (focus === "tree") {
        if (flatRows.length === 0) return;
        if (key.upArrow || input === "k") {
          const nextIdx = Math.max(0, selectedIndex - 1);
          const nextRow = flatRows[nextIdx]!;
          setSelectedId(nextRow.node.id);
          onSelectAgent?.(nextRow.node);
          return;
        }
        if (key.downArrow || input === "j") {
          const nextIdx = Math.min(flatRows.length - 1, selectedIndex + 1);
          const nextRow = flatRows[nextIdx]!;
          setSelectedId(nextRow.node.id);
          onSelectAgent?.(nextRow.node);
          return;
        }
        if (key.leftArrow && selectedRow?.hasChildren && !selectedRow.isCollapsed) {
          toggleCollapse(selectedRow.node.id);
          return;
        }
        if (key.rightArrow && selectedRow?.hasChildren && selectedRow.isCollapsed) {
          toggleCollapse(selectedRow.node.id);
          return;
        }
        if (key.return || input === " ") {
          if (selectedRow === undefined) return;
          if (selectedRow.hasChildren) {
            toggleCollapse(selectedRow.node.id);
          } else if (key.return) {
            onInspectAgent?.(selectedRow.node);
          }
        }
        return;
      }

      // Board focus
      if (filteredMessages.length === 0) return;
      if (key.upArrow || input === "k") {
        setAutoFollow(false);
        setBoardScrollOffset((o) =>
          Math.min(Math.max(0, allBoardLines.length - boardBodyBudget), o + 1),
        );
        const currIdx = filteredMessages.findIndex((m) => m.no === effectiveSelectedSeq);
        const prevIdx = Math.max(0, (currIdx >= 0 ? currIdx : filteredMessages.length - 1) - 1);
        setSelectedPostSeq(filteredMessages[prevIdx]?.no);
        return;
      }
      if (key.downArrow || input === "j") {
        const currIdx = filteredMessages.findIndex((m) => m.no === effectiveSelectedSeq);
        const nextIdx = Math.min(filteredMessages.length - 1, (currIdx >= 0 ? currIdx : 0) + 1);
        setSelectedPostSeq(filteredMessages[nextIdx]?.no);
        setBoardScrollOffset((o) => {
          const next = Math.max(0, o - 1);
          if (next === 0 && nextIdx === filteredMessages.length - 1) setAutoFollow(true);
          return next;
        });
        return;
      }
      if (input === "G") {
        setAutoFollow(true);
        setBoardScrollOffset(0);
        setSelectedPostSeq(filteredMessages.at(-1)?.no);
        return;
      }
      if (key.return || input === " ") {
        if (effectiveSelectedSeq !== undefined) togglePostExpand(effectiveSelectedSeq);
      }
    },
    { isActive: interactive },
  );

  // Aggregate counts across entire tree (including collapsed subtrees!)
  const totals = useMemo(() => {
    let all = 0;
    let working = 0;
    let done = 0;
    let failed = 0;
    const walk = (nodes: readonly SwarmTreeNode[]): void => {
      for (const n of nodes) {
        all += 1;
        if (n.status === "working" || n.status === "needs-you") working += 1;
        else if (n.status === "done") done += 1;
        else if (n.status === "failed") failed += 1;
        if (n.children.length > 0) walk(n.children);
      }
    };
    walk(roots);
    return { all, working, done, failed };
  }, [roots]);

  const sig = theme.signature ?? theme.accent;
  const swarmGoal =
    title ??
    board?.job ??
    (tree?.rootId !== undefined ? tree.nodes.get(tree.rootId)?.title : undefined) ??
    "Swarm Agents";
  const swarmElapsed =
    board !== undefined
      ? teamClock(Math.max(0, (board.endedAt ?? now) - board.startedAt))
      : tree?.startedAt !== undefined
        ? teamClock(Math.max(0, now - tree.startedAt))
        : "";

  const filterBadgeText =
    boardFilter === "selected" && selectedRow !== undefined
      ? selectedRow.isPreviousGroup === true
        ? "[Previous]"
        : `[@${cutToCells(selectedRow.node.name.replace(/^@+/u, ""), Math.max(4, Math.min(14, Math.floor(width * 0.3))))}]`
      : "[All]";
  const boardHeaderLabel = ` Message Board · ${plainNumber(filteredMessages.length)} `;
  const ruleLead = "───";
  const ruleFillLen = Math.max(
    1,
    width - cellWidth(ruleLead) - cellWidth(boardHeaderLabel) - cellWidth(filterBadgeText) - 1,
  );
  const boardRuleColor = focus === "board" ? theme.accent : theme.border;

  const emptyTreeRows = Math.max(0, treeVisibleBudget - treeWindow.rows.length);
  const emptyBoardRows = Math.max(
    0,
    boardBodyBudget - (visibleBoardLines.length === 0 ? 1 : visibleBoardLines.length),
  );

  const countPill = `${plainNumber(totals.working)} active · ${plainNumber(totals.done)}/${plainNumber(totals.all)} done${
    totals.failed > 0 ? ` · ${plainNumber(totals.failed)} failed` : ""
  }${swarmElapsed !== "" ? ` · ${swarmElapsed}` : ""}`;

  const footerHint =
    width >= 60
      ? `Tab ${focus === "tree" ? "board" : "tree"} · ↑/↓ move · Enter/Space ${focus === "tree" ? "toggle" : "expand"} · f ${boardFilter === "all" ? "filter @agent" : "show All"}`
      : `Tab switch · Space toggle · f ${boardFilter === "all" ? "@agent" : "All"}`;

  return (
    <Box flexDirection="column" width={width} height={height} overflow="hidden">
      {/* Top Header: Swarm Title + Counts */}
      <Text wrap="truncate-end">
        <Text color={sig} bold>
          {"◆ "}
        </Text>
        <Text color={theme.text} bold>
          {fitToolDetail(swarmGoal, Math.max(12, width - 4))}
        </Text>
      </Text>
      <Text wrap="truncate-end">
        <Text color={theme.dim}>{"  "}</Text>
        <Text color={totals.failed > 0 ? theme.danger : theme.muted}>
          {cutToCells(countPill, Math.max(8, width - 2))}
        </Text>
      </Text>

      {/* Top Half: Recursive Agent -> Sub-agent -> Sub-sub-agent Dropdown Tree */}
      {treeWindow.rows.length === 0 ? (
        <Text color={theme.dim} wrap="truncate-end">
          {"  No active swarm agents"}
        </Text>
      ) : (
        treeWindow.rows.map((row) => (
          <SwarmTreeNodeRow
            key={row.node.id}
            theme={theme}
            row={row}
            width={width}
            selected={selectedRow?.node.id === row.node.id}
            treeFocused={focus === "tree"}
          />
        ))
      )}
      {emptyTreeRows > 0 && treeWindow.rows.length > 0 ? (
        <>
          {Array.from(
            {
              length: Math.max(
                0,
                emptyTreeRows - (selectedRow !== undefined && emptyTreeRows >= 3 ? 2 : 0),
              ),
            },
            (_, idx) => (
              <Text key={`et-${idx}`}> </Text>
            ),
          )}
          {selectedRow !== undefined && emptyTreeRows >= 3 ? (
            <>
              <Text wrap="truncate-end">
                <Text color={theme.border}>{"▎ "}</Text>
                <Text color={theme.accent} bold>
                  {selectedRow.isPreviousGroup === true
                    ? `Previous agents (${plainNumber(selectedRow.previousCount ?? 0)})`
                    : `@${selectedRow.node.name.replace(/^@+/u, "")}`}
                </Text>
                {selectedRow.node.role !== undefined ? (
                  <Text color={theme.dim}>{` · ${selectedRow.node.role}`}</Text>
                ) : null}
                {selectedRow.hasChildren ? (
                  <Text color={theme.dim}>
                    {` · ${plainNumber(selectedRow.descendantCount)} sub-agent${selectedRow.descendantCount === 1 ? "" : "s"}`}
                  </Text>
                ) : null}
                {selectedRow.node.currentAction !== undefined &&
                selectedRow.node.currentAction !== "" ? (
                  <Text color={theme.muted}>
                    {` · ${fitToolDetail(selectedRow.node.currentAction, Math.max(10, width - 34))}`}
                  </Text>
                ) : null}
              </Text>
              <Text> </Text>
            </>
          ) : null}
        </>
      ) : null}

      {/* Divider Hairline Header for Docked Bottom Message Board */}
      <Text wrap="truncate-end">
        <Text color={boardRuleColor}>{frameSigns(ruleLead)}</Text>
        <Text color={focus === "board" ? theme.accent : theme.text} bold>
          {boardHeaderLabel}
        </Text>
        <Text color={boardRuleColor}>{frameSigns("─".repeat(ruleFillLen))}</Text>
        <Text> </Text>
        <Text
          color={boardFilter === "selected" ? theme.accent : theme.muted}
          bold={boardFilter === "selected"}
        >
          {filterBadgeText}
        </Text>
      </Text>

      {/* Bottom Half: Live Chronological Message Board */}
      {visibleBoardLines.length === 0 ? (
        <Text color={theme.dim} wrap="truncate-end">
          {boardFilter === "selected" && selectedRow !== undefined
            ? `  No board messages for @${selectedRow.node.name.replace(/^@+/u, "")}`
            : "  No board messages yet"}
        </Text>
      ) : (
        visibleBoardLines.map((line) => (
          <SwarmBoardLineRow
            key={line.key}
            theme={theme}
            line={line}
            width={width}
            boardFocused={focus === "board"}
          />
        ))
      )}
      {emptyBoardRows > 0
        ? Array.from({ length: emptyBoardRows }, (_, idx) => <Text key={`eb-${idx}`}> </Text>)
        : null}

      {/* Footer Key Hint */}
      {footerLines > 0 ? (
        <Text color={theme.dim} wrap="truncate-end">
          {`  ${cutToCells(footerHint, Math.max(8, width - 2))}`}
        </Text>
      ) : null}
    </Box>
  );
});
