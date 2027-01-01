/**
 * ToolCallActivityCard — crisp live & settled inline tool-call activity cards.
 *
 * Replaces opaque `"Ran 19 commands in 13m 49s"` lines with:
 *  - Live: Menlo-safe diamond spinner (`◇◈◆◈`) + active command/MCP/file target + elapsed timer
 *          + bounded 2-row faded live trail (`├─` / `└─`) of recent settled steps.
 *  - Settled: collapsed-by-default 1–2 line summary tree (`▸`/`▾`) with structured breakdown
 *          (`✓ 19 commands · 1 file read · 4 MCP calls · 13m 49s`) + key actions & expand hint.
 *          Prose/command failures stay expanded automatically so errors are never hidden.
 *
 * Uses ONLY existing `TuiTheme` keys, `page.ts` helpers, and Menlo-safe BMP glyphs (`◇◈◆`, `✓`, `✗`, `▸`, `▾`, `├─`, `└─`, `▎`, `─`, `•`).
 */
import { memo, useEffect, useState } from "react";
import { Box, Text } from "ink";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import { insideMargins } from "../page.js";
import {
  formatActivityDuration,
  LIVE_DIAMOND_SPINNER,
  summarizeToolActivityRun,
  type ToolActivityStepItem,
} from "../tool-progress.js";
import type { TuiTheme } from "../theme.js";
import type { TuiTool, TuiToolCard, WithTheme } from "../types.js";

export interface ToolCallActivityCardProps extends WithTheme {
  readonly tools: readonly (TuiToolCard | TuiTool)[];
  /** Explicit mode; defaults to `"live"` if any tool is running, otherwise `"settled"`. */
  readonly mode?: "live" | "settled";
  /** Authoritative total elapsed ms (e.g. turn wall-clock); falls back to summed tool elapsedMs. */
  readonly elapsedMs?: number;
  /** Available terminal columns. Default 100. */
  readonly columns?: number;
  /** Motion level for the diamond spinner. Default full. */
  readonly motion?: MotionLevel | "still";
  /**
   * Collapsed-by-default accordion state for settled cards (`▸` compact 1-line summary vs `▾` key actions).
   * Ignored (always expanded) when any tool failed (`hasFailure === true`). Default `false` when
   * `showKeyActions` is requested, or `true` for compact settled trees.
   */
  readonly collapsed?: boolean;
  /** Optional explicit disclosure flag (`expanded: false` collapses unless a tool failed). */
  readonly expanded?: boolean;
  /** Max settled steps in live trail. Default 2 (2-row faded trail). */
  readonly maxLiveTrail?: number;
  /** Max key actions shown when settled card is expanded. Default 4. */
  readonly maxKeyActions?: number;
  /** Expand hint copy. Default `Ctrl+O details`. */
  readonly expandHint?: string;
}

function stepGlyph(
  step: ToolActivityStepItem,
  theme: TuiTheme,
): { readonly glyph: string; readonly color: string } {
  if (step.state === "ok") return { glyph: "✓", color: theme.success };
  if (step.state === "failed") return { glyph: "✗", color: theme.danger };
  return { glyph: "•", color: theme.dim };
}

function stepTime(ms: number | undefined): string {
  return ms !== undefined && Number.isFinite(ms) && ms > 0
    ? ` · ${formatActivityDuration(ms)}`
    : "";
}

function StepTreeRow({
  theme,
  step,
  branch,
  faded,
  railColor,
}: WithTheme & {
  readonly step: ToolActivityStepItem;
  readonly branch: "├─" | "└─";
  readonly faded: boolean;
  readonly railColor: string;
}) {
  const mark = stepGlyph(step, theme);
  const labelColor = step.isFailure ? theme.danger : faded ? theme.dim : theme.muted;
  const summaryColor = step.isFailure ? theme.warn : theme.dim;
  const outcome = step.summary !== undefined && step.summary.length > 0 ? ` · ${step.summary}` : "";
  return (
    <Text wrap="truncate-end">
      <Text color={railColor}>{"▎ "}</Text>
      <Text color={theme.border}>{`${branch} `}</Text>
      <Text color={mark.color} bold={step.isFailure}>
        {mark.glyph}
      </Text>
      <Text> </Text>
      <Text color={labelColor}>{step.label}</Text>
      {outcome.length > 0 ? <Text color={summaryColor}>{outcome}</Text> : null}
      <Text color={theme.dim}>{stepTime(step.elapsedMs)}</Text>
    </Text>
  );
}

export const ToolCallActivityCard = memo(function ToolCallActivityCard({
  theme,
  tools,
  mode,
  elapsedMs,
  columns = 100,
  motion = DEFAULT_MOTION_LEVEL,
  collapsed = false,
  expanded,
  maxLiveTrail = 2,
  maxKeyActions = 4,
  expandHint = "Ctrl+O details",
}: ToolCallActivityCardProps) {
  const summary = summarizeToolActivityRun(tools, {
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    maxTrail: maxLiveTrail,
    maxKeyActions,
  });
  const isLive = mode !== undefined ? mode === "live" : summary.activeSteps.length > 0;
  const [frame, setFrame] = useState(0);

  useEffect(
    () =>
      subscribeMotion({
        level: motion === "still" ? "off" : motion,
        baseMs: 120,
        active: isLive,
        onTick: () => setFrame((n) => (n + 1) % LIVE_DIAMOND_SPINNER.length),
      }),
    [motion, isLive],
  );

  if (tools.length === 0) return null;
  const width = Math.max(36, insideMargins(columns));

  if (isLive) {
    const lead = summary.activeSteps[0];
    const extraActive = Math.max(0, summary.activeSteps.length - 1);
    const spinner =
      motion === "off" || motion === "still"
        ? "✦"
        : (LIVE_DIAMOND_SPINNER[frame % LIVE_DIAMOND_SPINNER.length] ?? "✧");
    const activeTarget = lead !== undefined ? lead.label : "running tools";
    const activeElapsed =
      lead?.elapsedMs !== undefined ? formatActivityDuration(lead.elapsedMs) : summary.elapsedLabel;
    const trail = summary.liveTrail;

    return (
      <Box flexDirection="column" width={width}>
        <Text wrap="truncate-end">
          <Text color={theme.accent} bold>
            {"▎ "}
          </Text>
          <Text color={theme.accent} bold>
            {spinner}
          </Text>
          <Text> </Text>
          <Text color={theme.text} bold>
            {activeTarget}
          </Text>
          {extraActive > 0 ? (
            <Text color={theme.highlight}>{` · +${extraActive} active`}</Text>
          ) : null}
          {activeElapsed !== "0s" ? <Text color={theme.dim}>{` · ${activeElapsed}`}</Text> : null}
        </Text>
        {trail.map((step, idx) => (
          <StepTreeRow
            key={step.id}
            theme={theme}
            step={step}
            branch={idx === trail.length - 1 ? "└─" : "├─"}
            faded={trail.length > 1 && idx === 0}
            railColor={theme.border}
          />
        ))}
      </Box>
    );
  }

  // Settled mode: failures ALWAYS stay expanded automatically so errors are never buried.
  const wantsCollapsed = expanded !== undefined ? !expanded : collapsed;
  const isCollapsed = wantsCollapsed && !summary.hasFailure;
  const chevron = isCollapsed ? "▸" : "▾";
  const headMark = summary.hasFailure ? "✗" : "✓";
  const headColor = summary.hasFailure ? theme.danger : theme.success;
  const railColor = summary.hasFailure ? theme.danger : theme.border;
  const actions = summary.keyActions;
  const hasMoreRow = summary.hiddenCount > 0;

  return (
    <Box flexDirection="column" width={width}>
      <Text wrap="truncate-end">
        <Text color={headColor} bold>
          {"▎ "}
        </Text>
        <Text color={theme.dim}>{`${chevron} `}</Text>
        <Text color={headColor} bold>
          {headMark}
        </Text>
        <Text> </Text>
        <Text color={theme.text} bold>
          {summary.breakdownText}
        </Text>
        <Text color={theme.dim}>{` · ${expandHint}`}</Text>
      </Text>
      {isCollapsed ? null : (
        <>
          {actions.map((step, idx) => {
            const isLast = !hasMoreRow && idx === actions.length - 1;
            return (
              <StepTreeRow
                key={step.id}
                theme={theme}
                step={step}
                branch={isLast ? "└─" : "├─"}
                faded={false}
                railColor={railColor}
              />
            );
          })}
          {hasMoreRow ? (
            <Text wrap="truncate-end">
              <Text color={railColor}>{"▎ "}</Text>
              <Text color={theme.border}>{"└─ "}</Text>
              <Text color={theme.dim}>
                {`• +${summary.hiddenCount} more action${summary.hiddenCount === 1 ? "" : "s"} · ${expandHint}`}
              </Text>
            </Text>
          ) : null}
        </>
      )}
    </Box>
  );
});
