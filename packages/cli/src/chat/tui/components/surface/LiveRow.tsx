/**
 * What happens now: `✦ Running npm test · 12s · Esc stops`. The star stands two columns before the words, where it will stand beside the
 * answer. While something runs it flows from ice over the accent to violet and back in 1.8 seconds, and a light goes over the
 * words. When nothing has come for a while the light stands still, so a slow service and a dead one do not look the same. Without colours
 * the star is full and empty in turn.
 */
import { useEffect, useReducer } from "react";
import { Box, Text } from "ink";
import { cellWidth } from "../../../cell-width.js";
import { subscribeMotion, type MotionLevel } from "../../motion.js";
import { rolesOf, type Roles } from "../../theme.js";
import type { WithTheme } from "../../types.js";
import { EMPTY_STAR, OMEGA_STAR } from "./marks.js";
import { type Fill, usePlace } from "./place.js";
import { asWords, mixed, toneColour, WordRun, type Tone, type Word, type Wording } from "./Words.js";

export interface LiveRowProps extends WithTheme {
  readonly columns?: number | undefined;
  readonly words: Wording;
  /** How long it takes and which key stops it: quieter, behind the words. */
  readonly end?: string;
  readonly tone?: Tone;
  /** Without a star: it is the person's turn. */
  readonly rests?: boolean;
  /** Nothing has come for a while: no light goes over the words. */
  readonly isQuiet?: boolean;
  readonly motion: MotionLevel;
  /** Other signs than the star (`/indicator`). */
  readonly signs?: readonly string[] | undefined;
}

/** The sign and one free cell. */
const STAR_CELLS = 2;

export function LiveRow({
  theme,
  columns,
  words,
  end = "",
  tone = "bright",
  rests = false,
  isQuiet = false,
  motion,
  signs,
}: LiveRowProps) {
  const { left, pad, room, on } = usePlace(columns);
  const isFlowing = !rests && !isQuiet;
  const starMotion: MotionLevel = isFlowing ? motion : "off";
  // One clock for the star and the light: two would draw the screen twice as often.
  const [step, next] = useReducer((at: number) => at + 1, 0);
  useEffect(
    () => subscribeMotion({ level: motion, baseMs: STEP_MS, active: isFlowing, onTick: next }),
    [motion, isFlowing],
  );
  // Where no column is free before the words the star takes its own.
  const free = rests ? 0 : Math.min(STAR_CELLS, pad);
  return (
    <Box flexDirection="column" flexShrink={0}>
      <Box marginLeft={left + pad - free} width={room + free}>
        <Text wrap="truncate-end">
          {rests ? null : (
            <LiveStar theme={theme} motion={starMotion} signs={signs} cells={STAR_CELLS} step={step} />
          )}
          {rests || isQuiet || tone !== "bright" ? (
            <WordRun theme={theme} words={words} tone={tone} bold on={on} />
          ) : (
            <LitWords theme={theme} words={words} motion={motion} on={on} step={step} />
          )}
          <WordRun theme={theme} words={[{ text: end, tone: "dim" }]} on={on} />
        </Text>
      </Box>
    </Box>
  );
}

const STEP_MS = 150;
/** The light: so many letters are lit, it goes so many further with each step, and rests so long behind the last one. */
const LIT = 4;
const LIGHT_GOES = 2;
const LIGHT_RESTS = 12;

/** The words of the row with a light that goes over them. Only colours change: no letter moves, and a screen reader hears nothing new. */
function LitWords({
  theme,
  words,
  motion,
  on,
  step,
}: WithTheme & { readonly words: Wording; readonly motion: MotionLevel; readonly on: Fill | undefined; readonly step: number }) {
  const isStill = motion === "off" || !rolesOf(theme).hasColour;
  const letters = Array.from(asWords(words).map(({ text }) => text).join(""));
  if (isStill || letters.length <= LIT)
    return <WordRun theme={theme} words={words} tone="bright" bold on={on} />;
  const at = ((step * LIGHT_GOES) % (letters.length + LIT + LIGHT_RESTS)) - LIT;
  const [from, to] = [Math.max(0, at), Math.max(0, at + LIT)];
  const lit: readonly Word[] = [
    { text: letters.slice(0, from).join("") },
    { text: letters.slice(from, to).join(""), tone: "accent" },
    { text: letters.slice(to).join("") },
  ];
  return <WordRun theme={theme} words={lit.filter(({ text }) => text !== "")} tone="bright" bold on={on} />;
}

/** Twelve steps are a round of 1.8 seconds. */
const ROUND = 12;
/** Without colours: 0.6 seconds full, 0.6 seconds empty. */
const BLINK = 8;

/** One star, one cell. Where nothing may move it stands still in the accent. */
export function LiveStar({
  theme,
  motion,
  signs,
  cells = 2,
  step,
}: WithTheme & {
  readonly motion: MotionLevel;
  readonly signs?: readonly string[] | undefined;
  readonly cells?: number;
  /** The clock of the row around it; without one it has its own. */
  readonly step?: number;
}) {
  const [own, next] = useReducer((before: number) => before + 1, 0);
  const hasOwn = step === undefined;
  useEffect(
    () => subscribeMotion({ level: motion, baseMs: STEP_MS, active: hasOwn, onTick: next }),
    [motion, hasOwn],
  );
  const at = step ?? own;
  const isStill = motion === "off";
  const blinks = !isStill && !rolesOf(theme).hasColour && at % BLINK >= BLINK / 2;
  const sign =
    isStill || signs === undefined
      ? blinks
        ? EMPTY_STAR
        : OMEGA_STAR
      : (signs[at % signs.length] ?? OMEGA_STAR);
  return (
    <Text
      color={
        isStill
          ? toneColour(theme, "accent", undefined)
          : flowing(rolesOf(theme), (at % ROUND) / ROUND)
      }
      bold
    >
      {sign + " ".repeat(Math.max(0, cells - cellWidth(sign)))}
    </Text>
  );
}

/** Ice, accent, violet, accent, ice: a colour between two of the palette's own, or the nearer one where the terminal has only names. */
function flowing(roles: Roles, share: number): string {
  const stops = [roles.star, roles.accent, roles.violet, roles.accent, roles.star];
  const at = share * (stops.length - 1);
  const index = Math.min(stops.length - 2, Math.floor(at));
  const [from, to] = [stops[index]!, stops[index + 1]!];
  const part = at - index;
  return mixed(from, to, part);
}
