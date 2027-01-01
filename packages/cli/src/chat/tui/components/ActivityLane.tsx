import { memo, useEffect, useState } from "react";
import { Box, Text } from "ink";
import type { TuiTool, WithTheme } from "../types.js";
import { TUI_SPINNER_FRAMES } from "../theme.js";
import { DEFAULT_MOTION_LEVEL, type MotionLevel } from "../motion.js";
import { fitOrchestrationChipText, isOrchestrationChipRow } from "../../orchestration-script-chip.js";
import { screenToolDetail, screenToolName } from "../plain-screen.js";
import { cardState } from "../step-words.js";
import { compactToolActionLabel, formatMcpToolLabel, isMcpToolName } from "../tool-format.js";
import { isPendingToolState } from "../tool-result-status.js";

/**
 * An animated spinner. Isolated into its own component so the hook +
 * interval live outside a `.map`. Starts at frame 0 so the first synchronous
 * render is deterministic (tests read `lastFrame()` before any tick fires).
 * Stops its interval when `motion === "off"` (e.g. while an approval modal is waiting, M10K-002).
 */
function Spinner({ color, frames = TUI_SPINNER_FRAMES, motion = DEFAULT_MOTION_LEVEL }: { readonly color: string; readonly frames?: readonly string[]; readonly motion?: MotionLevel }) {
  const cels = frames.length > 0 ? frames : TUI_SPINNER_FRAMES;
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    if (motion === "off") return;
    // 10 fps at most (the activity line's cadence); 3x slower under reduced motion.
    const intervalMs = motion === "reduced" ? 300 : 100;
    const id = setInterval(() => {
      setFrame((f) => (f + 1) % cels.length);
    }, intervalMs);
    return () => clearInterval(id);
  }, [cels.length, motion]);
  return <Text color={color}>{cels[frame % cels.length] ?? ""}</Text>;
}

/** The words after the tool name on a row that has not started: why it is waiting. */
export function pendingToolRowLabel(tool: Pick<TuiTool, "state">): string {
  return tool.state === "awaiting-approval" ? "awaiting approval" : "queued";
}

export interface ActivityLaneProps extends WithTheme {
  readonly tools: readonly TuiTool[];
  /** Optional bounded 2-row faded trail of recently settled tools during multi-step runs. */
  readonly trail?: readonly TuiTool[];
  readonly frames?: readonly string[];
  /** Available terminal cells for the tool rows, including their spinner. */
  readonly columns?: number;
  /** W2-12 / M10K-002 — motion level; `off` freezes spinners (e.g. while an approval overlay waits). */
  readonly motion?: MotionLevel;
  /**
   * The live activity line below already animates for the turn: running rows show a still `•` instead of
   * a second spinner, so the screen repaints at the line's 10 fps, not at the sum of every spinner.
   */
  readonly still?: boolean;
}

function fmtElapsed(ms: number): string {
  const sec = Math.max(0, ms) / 1000;
  if (sec < 10) return `${sec.toFixed(1)}s`;
  const rounded = Math.round(sec);
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const rem = rounded % 60;
  return `${mins}m ${String(rem).padStart(2, "0")}s`;
}

function displayLaneToolName(name: string): string {
  return isMcpToolName(name) ? formatMcpToolLabel(name) : screenToolName(name);
}

/**
 * Live-ticking elapsed for a RUNNING tool (ST5a): counts wall-clock seconds since the row mounted (i.e.
 * since the tool started), so long tools visibly progress instead of looking hung. Unmounts when the
 * tool completes (the card then shows its final `elapsedMs`). Starts at 0s for a deterministic first render.
 */
function RunningElapsed({ color, motion = DEFAULT_MOTION_LEVEL }: { readonly color: string; readonly motion?: MotionLevel }) {
  const [sec, setSec] = useState(0);
  useEffect(() => {
    if (motion === "off") return;
    const id = setInterval(() => setSec((s) => s + 1), 1000);
    return () => clearInterval(id);
  }, [motion]);
  const label = sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m ${String(sec % 60).padStart(2, "0")}s`;
  return <Text color={color}>{` (${label})`}</Text>;
}

/**
 * The transient tool-activity lane. Running tools get an animated spinner;
 * finished ones a green ✓ or red ✗, each on one row whatever its detail says. Muted, ephemeral feel — meant to live just
 * above the live assistant text while a turn is in flight.
 */
export const ActivityLane = memo(function ActivityLane({ theme, tools, trail, frames, columns, motion = DEFAULT_MOTION_LEVEL, still = false }: ActivityLaneProps) {
  const runningGlyph = (color: string) => (still ? <Text color={color}>{"•"}</Text> : <Spinner color={color} motion={motion} {...(frames !== undefined ? { frames } : {})} />);
  const recentTrail = trail !== undefined && trail.length > 0 ? trail.slice(-2) : [];
  if (tools.length === 0 && recentTrail.length === 0) {
    return null;
  }
  return (
    <Box flexDirection="column">
      {recentTrail.map((step, idx) => {
        const isLast = idx === recentTrail.length - 1;
        const faded = recentTrail.length > 1 && idx === 0;
        const failed = step.state === "failed";
        const elapsed = step.elapsedMs !== undefined ? ` · ${fmtElapsed(step.elapsedMs)}` : "";
        return (
          <Text key={`trail-${step.id}`} color={failed ? theme.danger : faded ? theme.dim : theme.muted} wrap="truncate-end">
            <Text color={theme.border}>{isLast ? "└─ " : "├─ "}</Text>
            <Text color={failed ? theme.danger : theme.success}>{failed ? "✗" : "✓"}</Text>
            {` ${compactToolActionLabel(step.name, step.detail, 60)}`}
            <Text color={theme.dim}>{elapsed}</Text>
          </Text>
        );
      })}
      {tools.map((tool) => {
        if (isOrchestrationChipRow(tool) && tool.detail !== undefined) {
          const chip = columns === undefined ? tool.detail : fitOrchestrationChipText(tool.detail, columns - 2);
          return (
            <Text key={tool.id} color={theme.muted} wrap="truncate-end">
              {runningGlyph(theme.accent)}
              {` ${chip}`}
            </Text>
          );
        }
        const elapsed = tool.elapsedMs !== undefined ? ` (${fmtElapsed(tool.elapsedMs)})` : "";
        const isSwarmLaunch = tool.name === "delegate_to_society" || tool.name === "run_task_tree_society" || tool.name === "run_agent_team";
        const about = still && isSwarmLaunch ? undefined : screenToolDetail(tool.name, tool.detail);
        const detail = about !== undefined ? ` · ${about}` : "";
        const state = cardState(tool);
        const toolName = displayLaneToolName(tool.name);
        return (
          <Box key={tool.id}>
            {isPendingToolState(tool.state) ? (
              <Text color={theme.dim} wrap="truncate-end">
                {"· "}
                {toolName}
                {` · ${pendingToolRowLabel(tool)}`}
                {detail}
              </Text>
            ) : tool.state === "running" ? (
              <>
                <Box flexShrink={0}>{runningGlyph(theme.accent)}</Box>
                <Text color={theme.muted} wrap="truncate-end">
                  {" "}
                  {toolName}
                  <Text color={theme.dim}>
                    {detail}
                  </Text>
                </Text>
                <Box flexShrink={0}>
                  {tool.elapsedMs !== undefined ? (
                    <Text color={theme.dim}>{elapsed}</Text>
                  ) : (
                    <RunningElapsed color={theme.dim} motion={motion} />
                  )}
                </Box>
              </>
            ) : state === "ok" ? (
              <Text color={theme.muted} wrap="truncate-end">
                <Text color={theme.success}>{"✓"}</Text>
                {" "}
                {toolName}
                <Text color={theme.dim}>
                  {detail}
                  {elapsed}
                </Text>
              </Text>
            ) : (
              <Text color={theme.muted} wrap="truncate-end">
                <Text color={state === "unclear" ? theme.warn : theme.danger}>{state === "unclear" ? "·" : "✗"}</Text>
                {" "}
                {toolName}
                <Text color={theme.dim}>
                  {detail}
                  {elapsed}
                </Text>
              </Text>
            )}
          </Box>
        );
      })}
    </Box>
  );
});
