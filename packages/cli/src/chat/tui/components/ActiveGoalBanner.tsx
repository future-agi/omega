import {
  computeActiveGoalElapsedMs,
  deriveGoalTitle,
  formatGoalElapsed,
  isActiveGoalIndicatorVisible,
  summarizeGoalMilestones,
  type ActiveGoalSnapshot,
  type ActiveGoalStatus,
} from "@omega/core/goal-loop-policy";
import { Box, Text } from "ink";
import { memo, useEffect, useState } from "react";
import { cellWidth, cutToCells } from "../../cell-width.js";
import { sanitizeExternalTerminalText } from "../../terminal-text-sanitizer.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import { insideMargins, marginOf } from "../page.js";
import { rolesOf } from "../theme.js";
import type { WithTheme } from "../types.js";

/** Menlo-safe indicator frames (all checked against menlo-signs.test.ts IN_MENLO). */
const ACTIVE_GLYPHS = ["●", "✶"] as const;
const VERIFYING_GLYPHS = ["◇", "✶"] as const;
const PAUSED_GLYPH = "○";
const RECOVERING_GLYPH = "⚠";
const BANNER_TICK_MS = 1000;

export interface ActiveGoalBannerProps extends WithTheme {
  readonly goal: ActiveGoalSnapshot | undefined;
  /** Framed viewport width passed from App (never read from raw process.stdout.columns). */
  readonly columns: number;
  readonly motion?: MotionLevel;
  /** Optional clock override for deterministic unit tests and static captures. */
  readonly nowMs?: number;
}

export interface ActiveGoalBannerLayout {
  readonly status: Extract<ActiveGoalStatus, "active" | "verifying" | "paused" | "recovering">;
  readonly glyph: string;
  readonly pill: string;
  readonly title: string;
  readonly meta: string;
  readonly cue: string;
  readonly gap: string;
  readonly tone: "accent" | "warn" | "muted";
  readonly room: number;
  readonly plainText: string;
}

function pillForStatus(status: ActiveGoalBannerLayout["status"], compact: boolean): string {
  switch (status) {
    case "active":
      return compact ? "GOAL" : "GOAL ACTIVE";
    case "verifying":
      return compact ? "VERIFY" : "GOAL VERIFYING";
    case "paused":
      return compact ? "PAUSED" : "GOAL PAUSED";
    case "recovering":
      return compact ? "RECOVER" : "GOAL RECOVERING";
  }
}

function glyphForStatus(
  status: ActiveGoalBannerLayout["status"],
  tick: number,
  animate: boolean,
): string {
  switch (status) {
    case "active":
      return animate ? ACTIVE_GLYPHS[tick % ACTIVE_GLYPHS.length]! : ACTIVE_GLYPHS[0];
    case "verifying":
      return animate ? VERIFYING_GLYPHS[tick % VERIFYING_GLYPHS.length]! : VERIFYING_GLYPHS[0];
    case "paused":
      return PAUSED_GLYPH;
    case "recovering":
      return RECOVERING_GLYPH;
  }
}

function toneForStatus(status: ActiveGoalBannerLayout["status"]): ActiveGoalBannerLayout["tone"] {
  switch (status) {
    case "active":
      return "accent";
    case "verifying":
    case "recovering":
      return "warn";
    case "paused":
      return "muted";
  }
}

function actionCueForGoal(goal: ActiveGoalSnapshot, wide: boolean): string {
  if (!wide) return "";
  if (goal.mode === "session") {
    return "/goal status · /goal clear";
  }
  if (goal.status === "paused") {
    return "/goal resume · /goal stop";
  }
  return "/goal status · /goal stop";
}

function clipWithEllipsis(text: string, maxCells: number): string {
  if (maxCells <= 0) return "";
  if (cellWidth(text) <= maxCells) return text;
  return cutToCells(text, maxCells);
}

/**
 * Pure single-row layout calculator for {@link ActiveGoalBanner}.
 * Strictly bounded to `insideMargins(columns)` so it aligns edge-to-edge at 80x24, 140x42,
 * and 240x55 centered viewports without wrapping or clipping.
 */
export function buildActiveGoalBannerLayout(
  goal: ActiveGoalSnapshot | undefined,
  columns: number,
  nowMs = Date.now(),
  tick = 0,
  animate = false,
): ActiveGoalBannerLayout | undefined {
  if (!isActiveGoalIndicatorVisible(goal)) return undefined;
  const status = goal.status as ActiveGoalBannerLayout["status"];
  const safeCols = Math.max(20, Math.floor(columns));
  const room = Math.max(16, insideMargins(safeCols));
  const compactPill = room < 52;
  const glyph = glyphForStatus(status, tick, animate);
  const pill = pillForStatus(status, compactPill);
  const lead = `│ ${glyph} ${pill}`;

  const elapsed = formatGoalElapsed(computeActiveGoalElapsedMs(goal, nowMs));
  const milestoneRatio = summarizeGoalMilestones(goal.milestones).ratioLabel;
  const metaParts: string[] = [];
  if (goal.mode === "session" && goal.iteration === 0 && goal.maxIterations === undefined) {
    if (elapsed !== "0s") metaParts.push(elapsed);
  } else {
    const iterNum = Math.max(1, goal.iteration);
    const iterText =
      goal.maxIterations !== undefined
        ? `iter ${iterNum}/${goal.maxIterations}`
        : `iter ${iterNum}`;
    metaParts.push(iterText);
    metaParts.push(elapsed);
  }
  if (milestoneRatio !== undefined) {
    metaParts.push(milestoneRatio);
  }
  const fullMeta = metaParts.join(" · ");

  // Action cue appears when there is comfortable room (e.g. >= 104 inner cols, like 140x42 & centered 240x55).
  let cue = actionCueForGoal(goal, room >= 104);
  const rawTitle = sanitizeExternalTerminalText(goal.title || deriveGoalTitle(goal.objective))
    .replace(/\s+/gu, " ")
    .trim();

  const leadCells = cellWidth(lead);
  let meta = fullMeta;
  let rightBlock =
    cue.length > 0 && meta.length > 0 ? `${meta}  ${cue}` : meta.length > 0 ? meta : cue;
  const minTitleRoom = 12;

  // Step down right-side chrome cleanly before starving the title.
  if (cue.length > 0 && leadCells + 2 + minTitleRoom + 2 + cellWidth(rightBlock) > room) {
    cue = "";
    rightBlock = meta;
  }
  if (meta.length > 0 && leadCells + 2 + minTitleRoom + 2 + cellWidth(rightBlock) > room) {
    // Keep compact iteration + elapsed without milestone ratio if extremely narrow (< 60 cols).
    const shortMeta =
      goal.mode === "session" && goal.iteration === 0
        ? ""
        : `iter ${Math.max(1, goal.iteration)} · ${elapsed}`;
    meta = shortMeta;
    rightBlock = meta;
  }
  if (meta.length > 0 && leadCells + 2 + 8 + 2 + cellWidth(rightBlock) > room) {
    meta = "";
    rightBlock = "";
  }

  const rightCells = cellWidth(rightBlock);
  const titleBudget = Math.max(0, room - leadCells - 2 - (rightCells > 0 ? rightCells + 2 : 0));
  const title = titleBudget > 0 ? clipWithEllipsis(rawTitle, titleBudget) : "";
  const leftText = title.length > 0 ? `${lead}  ${title}` : lead;
  const leftCells = cellWidth(leftText);
  const gapCells = rightCells > 0 ? Math.max(2, room - leftCells - rightCells) : 0;
  const gap = gapCells > 0 ? " ".repeat(gapCells) : "";
  const plainText = rightCells > 0 ? `${leftText}${gap}${rightBlock}` : leftText;

  return {
    status,
    glyph,
    pill,
    title,
    meta,
    cue,
    gap,
    tone: toneForStatus(status),
    room,
    plainText,
  };
}

/**
 * Calm, persistent single-row indicator rendered right above the composer hairline ONLY while a
 * goal is `active`, `verifying`, `paused`, or `recovering` (zero clutter otherwise).
 */
export const ActiveGoalBanner = memo(function ActiveGoalBanner({
  theme,
  goal,
  columns,
  motion = DEFAULT_MOTION_LEVEL,
  nowMs,
}: ActiveGoalBannerProps) {
  const isVisible = isActiveGoalIndicatorVisible(goal);
  const isRunning =
    isVisible &&
    (goal.status === "active" || goal.status === "verifying" || goal.status === "recovering");
  const [clock, setClock] = useState(() => ({ now: nowMs ?? Date.now(), tick: 0 }));

  useEffect(() => {
    if (!isRunning || nowMs !== undefined) return undefined;
    return subscribeMotion({
      level: motion,
      baseMs: BANNER_TICK_MS,
      essential: true,
      active: true,
      onTick: () => {
        setClock((prev) => ({ now: Date.now(), tick: prev.tick + 1 }));
      },
    });
  }, [isRunning, motion, nowMs]);

  const effectiveNow = nowMs ?? (isRunning ? Math.max(clock.now, Date.now()) : clock.now);
  const animateGlyph = isRunning && motion === "full" && nowMs === undefined;
  const layout = buildActiveGoalBannerLayout(goal, columns, effectiveNow, clock.tick, animateGlyph);
  if (layout === undefined) return null;

  const roles = rolesOf(theme);
  const accentColor =
    layout.tone === "accent" ? roles.accent : layout.tone === "warn" ? roles.waits : roles.muted;
  const margin = marginOf(Math.max(20, Math.floor(columns)));

  return (
    <Box marginLeft={margin} width={layout.room} flexShrink={0}>
      <Text
        {...(theme.panel !== undefined ? { backgroundColor: theme.panel } : {})}
        wrap="truncate-end"
      >
        <Text color={accentColor} bold>{`│ ${layout.glyph} ${layout.pill}`}</Text>
        {layout.title.length > 0 ? <Text color={roles.bright}>{`  ${layout.title}`}</Text> : null}
        {layout.gap.length > 0 ? <Text>{layout.gap}</Text> : null}
        {layout.meta.length > 0 ? <Text color={roles.muted}>{layout.meta}</Text> : null}
        {layout.meta.length > 0 && layout.cue.length > 0 ? (
          <Text color={roles.dim}>{"  "}</Text>
        ) : null}
        {layout.cue.length > 0 ? <Text color={roles.dim}>{layout.cue}</Text> : null}
      </Text>
    </Box>
  );
});
