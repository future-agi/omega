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
import { memo, useEffect, useState } from "react";
import { Box, Text } from "ink";
import type { SocietyTree } from "../../../society/contract.js";
import { splitDockBudget } from "../background-tray.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import { insideMargins } from "../page.js";
import { compactToolActionLabel, fitToolDetail, isMcpToolName } from "../tool-format.js";
import { LIVE_DIAMOND_SPINNER } from "../tool-progress.js";
import type { BoardHandoffEntry } from "../team-feed.js";
import { stateOf, timeOfHelper, type TeamBoardModel, type TeamHelper } from "../team-rows.js";
import { teamClock } from "../team-words.js";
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
        byKey.set(key, {
          id: existing?.id ?? agent.id,
          label: agent.label || existing?.label || agent.id,
          state: existing !== undefined && board !== undefined ? existing.state : state,
          ...(existing?.model !== undefined ? { model: existing.model } : {}),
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

      {/* Bounded Scannable Worker Tree */}
      {vm.visibleWorkers.map((worker, idx) => {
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
        const modelTag = worker.model !== undefined ? ` [${worker.model}]` : "";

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
            <Text color={worker.state === "failed" ? theme.danger : theme.muted}>{actionText}</Text>
            {findingText !== undefined ? (
              <>
                <Text color={theme.dim}>{" · "}</Text>
                <Text color={theme.highlight}>{findingText}</Text>
              </>
            ) : null}
          </Text>
        );
      })}

      {hasHiddenWorkerRow ? (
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
