import { memo, useEffect, useRef, useState } from "react";
import { Box, Text } from "ink";
import type { WithTheme } from "../types.js";
import { FUTURE_AGI_STAR_SPINNER, TUI_SPINNER_FRAMES, tuiColourDepth } from "../theme.js";
import { DEFAULT_MOTION_LEVEL, subscribeMotion, type MotionLevel } from "../motion.js";
import {
  ACTIVITY_SPINNER_MS,
  STILL_ACTIVITY_GLYPH,
  describeLiveActivity,
  fitLiveActivity,
  type ActivitySegment,
  type ActivityTone,
  type LiveActivityInput,
} from "../live-activity.js";

/** The live turn state the line reads on every tick (everything but the clock). */
export type LiveActivitySource = Omit<LiveActivityInput, "now">;

export interface WorkingIndicatorProps extends WithTheme {
  /** The status label when no live source is given (e.g. "thinking", "running /plan"). */
  readonly label?: string;
  /** Spinner frame set (ST7); defaults to the star. */
  readonly frames?: readonly string[];
  /** W2-12 — motion level; `off` shows a still `●` and a calm clock, `reduced` slows both. Default: full. */
  readonly motion?: MotionLevel | "still";
  /**
   * The live turn: read at every render and every tick, so elapsed time, retry countdowns and "no data
   * for N s" come from real timestamps. Without it the line shows {@link label} and its own elapsed time.
   */
  readonly activity?: () => LiveActivitySource;
  /** Terminal width; the line drops its least important pieces to fit. Default 80. */
  readonly columns?: number;
}

interface Clock {
  readonly frame: number;
  readonly now: number;
}

/**
 * The live activity line: ONE row under the streaming answer that is on screen for the whole busy
 * period, so it is never unclear whether something is happening.
 *
 *   ◈ reading 3 files  12s · ~1.2k tokens · esc to interrupt
 *   ◆ thinking · Planning the migration  8s · esc to interrupt
 *   ◇ waiting for provider — no data for 18s  18s · esc to interrupt
 *   ↻ retrying in 4s · rate limited · attempt 1 of 2  21s · esc to cancel
 *   ! writing — no data for 34s  1m 02s · esc to stop, then ↑ to resend
 *
 * The glyph animates at {@link ACTIVITY_SPINNER_MS} (10 fps) through motion.ts; a retry wait shows a
 * still `↻` (it is waiting on a clock, not working), a stall a still `!` (a spinner over a dead stream
 * would be a lie), and motion `off` a still `●`. The elapsed clock is information, so it keeps
 * counting with motion off (calmly, an `essential` clock). Frame 0 and the mount time on the first
 * synchronous render keep it deterministic for tests.
 */
export const WorkingIndicator = memo(function WorkingIndicator({ theme, label = "working", frames = FUTURE_AGI_STAR_SPINNER, motion = DEFAULT_MOTION_LEVEL, activity, columns = 80 }: WorkingIndicatorProps) {
  const mountAtRef = useRef<number>(Date.now());
  const [clock, setClock] = useState<Clock>({ frame: 0, now: mountAtRef.current });
  const effectiveMotion: MotionLevel = motion === "still" ? "off" : motion;
  const cels = frames.length > 0 ? frames : FUTURE_AGI_STAR_SPINNER;
  const usesStarSpinner = cels === FUTURE_AGI_STAR_SPINNER || cels[0] === "✧";
  // Single shared-clock subscription: when motion is on, the 100ms animation tick already carries `now`;
  // only arm the calm essential elapsed clock when motion is `off` (zero competing intervals).
  useEffect(
    () =>
      subscribeMotion({
        level: effectiveMotion,
        baseMs: ACTIVITY_SPINNER_MS,
        onTick: () => setClock((c) => ({ frame: c.frame + 1, now: Date.now() })),
      }),
    [effectiveMotion],
  );
  useEffect(
    () =>
      subscribeMotion({
        level: effectiveMotion,
        baseMs: 1000,
        active: effectiveMotion === "off",
        essential: true,
        onTick: () => setClock((c) => ({ ...c, now: Date.now() })),
      }),
    [effectiveMotion],
  );
  const source: LiveActivitySource = activity !== undefined
    ? activity()
    : {
        busySince: mountAtRef.current,
        lastDataAt: clock.now,
        statusLabel: label,
        labelSince: mountAtRef.current,
        tools: [],
        answerStreaming: false,
        outputChars: 0,
      };
  const view = describeLiveActivity({ ...source, now: Math.max(clock.now, source.busySince) });
  const segments = fitLiveActivity(view, columns);
  const glyph = view.tone === "stalled"
    ? "!"
    : view.tone === "retry" && /^(?:retrying|reconnecting|trying again)/u.test(view.phase)
      ? "↻"
      : effectiveMotion === "off" || view.rests === true
        ? (usesStarSpinner ? "✦" : STILL_ACTIVITY_GLYPH)
        : cels[clock.frame % cels.length] ?? "";
  const shimmerActive =
    effectiveMotion !== "off" &&
    view.rests !== true &&
    view.tone === "working" &&
    tuiColourDepth() === "truecolor";
  const phaseColor = view.tone === "retry" || view.tone === "stalled" ? theme.warn : theme.text;
  const glyphHex = glyphColor(view.tone, theme);
  const pulseGlyph = shimmerActive && (clock.frame % cels.length === 2 || clock.frame % cels.length === 3);
  return (
    <Box marginTop={1}>
      <Text wrap="truncate-end">
        <Text color={pulseGlyph ? theme.accentBright : glyphHex} bold={view.tone === "stalled" || pulseGlyph}>
          {glyph}
        </Text>
        <Text>{" "}</Text>
        {segments.map((segment, index) => {
          if (shimmerActive && segment.role === "phase") {
            const spans = shimmerTextSpans(segment.text, clock.frame, phaseColor, theme.accentBright);
            if (spans !== undefined) {
              return (
                <Text key={index}>
                  {spans.map((span, sIdx) => (
                    <Text key={sIdx} color={span.color} bold={span.peak}>
                      {span.text}
                    </Text>
                  ))}
                </Text>
              );
            }
          }
          return (
            <Text key={index} color={segmentColor(segment, view.tone, theme)}>
              {segment.text}
            </Text>
          );
        })}
      </Text>
    </Box>
  );
});

const HEX_RGB_RE = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/iu;

function parseHexRgb(hex: string): readonly [number, number, number] | undefined {
  const m = HEX_RGB_RE.exec(hex);
  if (m === null) return undefined;
  return [parseInt(m[1]!, 16), parseInt(m[2]!, 16), parseInt(m[3]!, 16)];
}

function blendRgbHex(
  base: readonly [number, number, number],
  hi: readonly [number, number, number],
  t: number,
): string {
  const k = Math.max(0, Math.min(1, t));
  const r = Math.round(base[0] + (hi[0] - base[0]) * k);
  const g = Math.round(base[1] + (hi[1] - base[1]) * k);
  const b = Math.round(base[2] + (hi[2] - base[2]) * k);
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

export interface ShimmerSpan {
  readonly text: string;
  readonly color: string;
  readonly peak: boolean;
}

/**
 * Pure silky TrueColor light-sweep shimmer across active status text (`Thinking…`, `Reading 3 files…`).
 * Quantizes intensity into 6 smooth steps and coalesces adjacent spans with matching color/weight so
 * Ink emits minimal ANSI SGR transitions per frame. Returns `undefined` when colors are non-hex (256/16/plain).
 */
export function shimmerTextSpans(
  text: string,
  frame: number,
  baseHex: string,
  highlightHex: string,
): readonly ShimmerSpan[] | undefined {
  if (text.length === 0) return undefined;
  const base = parseHexRgb(baseHex);
  const hi = parseHexRgb(highlightHex);
  if (base === undefined || hi === undefined) return undefined;
  const chars = Array.from(text);
  const radius = 3.2;
  const span = chars.length + 10;
  const center = (frame % span) - 3;
  const out: { text: string; color: string; peak: boolean }[] = [];
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    const dist = Math.abs(i - center);
    const raw = dist >= radius ? 0 : 0.5 * (1 + Math.cos((Math.PI * dist) / radius));
    const q = Math.round(raw * 5) / 5;
    const color = q === 0 ? baseHex : blendRgbHex(base, hi, q);
    const peak = q >= 0.8 && ch.trim().length > 0;
    const prev = out.at(-1);
    if (prev !== undefined && prev.color === color && prev.peak === peak) {
      prev.text += ch;
    } else {
      out.push({ text: ch, color, peak });
    }
  }
  return out;
}

function glyphColor(tone: ActivityTone, theme: WithTheme["theme"]): string {
  if (tone === "stalled" || tone === "slow" || tone === "retry") return theme.warn;
  return theme.accent;
}

function segmentColor(segment: ActivitySegment, tone: ActivityTone, theme: WithTheme["theme"]): string {
  switch (segment.role) {
    case "phase":
      return tone === "retry" || tone === "stalled" ? theme.warn : theme.text;
    case "summary":
      return theme.muted;
    case "notice":
      return tone === "quiet" ? theme.muted : theme.warn;
    default:
      return theme.dim;
  }
}
