import { useEffect, useState } from "react";
import { Box, Text } from "ink";
import type { TuiTool, WithTheme } from "../types.js";
import { TUI_SPINNER_FRAMES } from "../theme.js";
import { DEFAULT_MOTION_LEVEL, type MotionLevel } from "../motion.js";
import { fitOrchestrationChipText, isOrchestrationChipRow } from "../../orchestration-script-chip.js";
import { toolDisplayName } from "../tool-format.js";

/**
 * An animated braille spinner. Isolated into its own component so the hook +
 * interval live outside a `.map`. Starts at frame 0 so the first synchronous
 * render is deterministic (tests read `lastFrame()` before any tick fires).
 * Stops its interval when `motion === "off"` (e.g. while an approval modal is waiting, M10K-002).
 */
function Spinner({ color, frames = TUI_SPINNER_FRAMES, motion = DEFAULT_MOTION_LEVEL }: { readonly color: string; readonly frames?: readonly string[]; readonly motion?: MotionLevel }) {
  const cels = frames.length > 0 ? frames : TUI_SPINNER_FRAMES;
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    if (motion === "off") return;
    const intervalMs = motion === "reduced" ? 240 : 80;
    const id = setInterval(() => {
      setFrame((f) => (f + 1) % cels.length);
    }, intervalMs);
    return () => clearInterval(id);
  }, [cels.length, motion]);
  return <Text color={color}>{cels[frame % cels.length] ?? ""}</Text>;
}

export interface ActivityLaneProps extends WithTheme {
  readonly tools: readonly TuiTool[];
  readonly frames?: readonly string[];
  /** Available terminal cells for the tool rows, including their spinner. */
  readonly columns?: number;
  /** W2-12 / M10K-002 — motion level; `off` freezes spinners (e.g. while an approval overlay waits). */
  readonly motion?: MotionLevel;
}

function fmtElapsed(ms: number): string {
  const sec = Math.max(0, ms) / 1000;
  return sec < 10 ? `${sec.toFixed(1)}s` : `${Math.round(sec)}s`;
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
  return <Text color={color} dimColor>{` (${sec}s)`}</Text>;
}

/**
 * The transient tool-activity lane. Running tools get an animated spinner;
 * finished ones a green ✓ or red ✗. Muted, ephemeral feel — meant to live just
 * above the live assistant text while a turn is in flight.
 */
export function ActivityLane({ theme, tools, frames, columns, motion = DEFAULT_MOTION_LEVEL }: ActivityLaneProps) {
  if (tools.length === 0) {
    return null;
  }
  return (
    <Box flexDirection="column">
      {tools.map((tool) => {
        if (isOrchestrationChipRow(tool) && tool.detail !== undefined) {
          const chip = columns === undefined ? tool.detail : fitOrchestrationChipText(tool.detail, columns - 2);
          return (
            <Text key={tool.id} color={theme.muted} wrap="truncate-end">
              <Spinner color={theme.accent} motion={motion} {...(frames !== undefined ? { frames } : {})} />
              {` ${chip}`}
            </Text>
          );
        }
        const elapsed = tool.elapsedMs !== undefined ? ` (${fmtElapsed(tool.elapsedMs)})` : "";
        // S4: use the same ` · ` separator the settled MessageLine card uses, so the row doesn't visibly
        // restyle (a `·` appearing) the instant a tool settles — live lane + settled card read identically.
        const detail = tool.detail !== undefined && tool.detail.length > 0 ? ` · ${tool.detail}` : "";
        return (
          <Box key={tool.id}>
            {tool.state === "queued" ? (
              <Text color={theme.muted} dimColor>
                {"· "}
                {toolDisplayName(tool.name)}
                {" · queued"}
                {detail}
              </Text>
            ) : tool.state === "running" ? (
              <>
                <Spinner color={theme.accent} motion={motion} {...(frames !== undefined ? { frames } : {})} />
                <Text color={theme.muted}>
                  {" "}
                  {toolDisplayName(tool.name)}
                  <Text color={theme.dim} dimColor>
                    {detail}
                  </Text>
                </Text>
                {tool.elapsedMs !== undefined ? (
                  <Text color={theme.dim} dimColor>{elapsed}</Text>
                ) : (
                  <RunningElapsed color={theme.dim} motion={motion} />
                )}
              </>
            ) : tool.state === "ok" ? (
              <Text color={theme.muted}>
                <Text color={theme.success}>{"✓"}</Text>
                {" "}
                {toolDisplayName(tool.name)}
                <Text color={theme.dim} dimColor>
                  {detail}
                  {elapsed}
                </Text>
              </Text>
            ) : (
              <Text color={theme.muted}>
                <Text color={theme.danger}>{"✗"}</Text>
                {" "}
                {toolDisplayName(tool.name)}
                <Text color={theme.dim} dimColor>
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
}
