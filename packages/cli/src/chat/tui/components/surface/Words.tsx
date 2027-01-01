/**
 * Words with their jobs: `["Read ", { text: "src/cart.js", tone: "omega" }]`. The job says the colour, the surface below decides
 * which shade of it, and nobody writes a colour value.
 */
import { Text } from "ink";
import { cellWidth, cutToCells } from "../../../cell-width.js";
import { rolesOf, type Roles, type TuiTheme } from "../../theme.js";
import type { WithTheme } from "../../types.js";
import type { Fill } from "./place.js";

/** The job of a word, by its name in {@link Roles}. */
export type Tone =
  | "text"
  | "bright"
  | "muted"
  | "dim"
  /** What was thought and what was done: `muted` in italics. */
  | "aside"
  | "ice"
  | "accent"
  | "omega"
  | "violet"
  | "good"
  | "bad"
  | "waits"
  | "you"
  | "rest"
  | "star"
  | "keyword"
  | "call"
  | "quoted"
  | "number"
  | "type"
  | "punctuation"
  | "plateInk"
  | "plateInkQuiet";

export interface Word {
  readonly text: string;
  readonly tone?: Tone | undefined;
  readonly bold?: boolean | undefined;
  /** Only in the edge of a frame, where no fill can say which one is open. */
  readonly underline?: boolean | undefined;
}

/** The names of keys; what they do stands beside them. Not a part of a longer word, of a path or of a command. */
const KEYS =
  /(?<![\p{L}\d+:/{_-])(?:(?:(?:Shift|Ctrl|Alt|Option|Cmd)\+)+\S*[\p{L}\d]|Up and Down|Left and Right|Page Up|Page Down|Up|Down|Left|Right|Enter|Esc|Tab|Space|Backspace|Home|End|[Cc]lick|[Tt]ype(?= to search))(?![\p{L}\d_+-])/gu;

/** A hint, `Enter opens · Esc back`: the names of keys in it one step brighter, so that one finds them at once. */
export function keyed(hint: Word): readonly Word[] {
  const out: Word[] = [];
  let at = 0;
  for (const { 0: key, index } of hint.text.matchAll(KEYS)) {
    if (index > at) out.push({ ...hint, text: hint.text.slice(at, index) });
    out.push({ ...hint, text: key, tone: "text" });
    at = index + key.length;
  }
  return at === 0
    ? [hint]
    : at < hint.text.length
      ? [...out, { ...hint, text: hint.text.slice(at) }]
      : out;
}

export type Wording = string | readonly (string | Word)[];

export const asWords = (words: Wording): readonly Word[] =>
  (typeof words === "string" ? [words] : words).map((word) =>
    typeof word === "string" ? { text: word } : word,
  );

export const wordsWidth = (words: Wording): number =>
  asWords(words).reduce((cells, { text }) => cells + cellWidth(text), 0);

/** The same words in at most `cells`, with `…` where they were cut. */
export function cutWords(words: Wording, cells: number): readonly Word[] {
  const all = asWords(words);
  if (wordsWidth(all) <= cells) return all;
  const out: Word[] = [];
  let left = cells;
  for (const word of all) {
    const wide = cellWidth(word.text);
    if (wide < left) {
      out.push(word);
      left -= wide;
      continue;
    }
    if (left > 0) out.push({ ...word, text: cutToCells(`${word.text} `, left) });
    break;
  }
  return out;
}

/** Hints read on these; on the others they are drawn like all secondary words. */
const DIM_ON: ReadonlySet<Fill> = new Set([
  "surface",
  "raised",
  "failed",
  "youBand",
  "youLanding",
  "box",
]);

/** The colour of a job on a surface, or on the page. "" is the terminal's own. */
export function toneColour(theme: TuiTheme, tone: Tone, on: Fill | undefined): string {
  const roles: Roles = rolesOf(theme);
  if (tone === "aside") return roles.muted;
  if (on === undefined || roles[on] === undefined) {
    if (tone === "bright" || tone === "plateInk") return roles.brightOnPage;
    return tone === "text" || tone === "plateInkQuiet" ? theme.text : roles[tone];
  }
  if (tone === "waits" && on === "plate") return roles.plateWaits;
  if (tone === "waits" && (on === "box" || on === "youLanding")) return roles.boxWaits;
  return tone === "dim" && !DIM_ON.has(on) ? roles.muted : roles[tone];
}

const VALUE = /^#[\da-f]{6}$/iu;
/** A colour between two of the palette's own, `part` of the way from the first to the second; the nearer one where the terminal has only names. */
export function mixed(from: string, to: string, part: number): string {
  if (!VALUE.test(from) || !VALUE.test(to)) return part < 0.5 ? from : to;
  const channel = (colour: string, at: number): number => Number.parseInt(colour.slice(at, at + 2), 16);
  return `#${[1, 3, 5]
    .map((at) =>
      Math.round(channel(from, at) + (channel(to, at) - channel(from, at)) * part)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/** For the inside of a `<Text>`. */
export function WordRun({
  theme,
  words,
  tone = "text",
  bold = false,
  on,
}: WithTheme & {
  readonly words: Wording;
  /** For words that do not say their own. */
  readonly tone?: Tone;
  readonly bold?: boolean;
  readonly on: Fill | undefined;
}) {
  return (
    <>
      {asWords(words)
        .flatMap((word) => ((word.tone ?? tone) === "dim" ? keyed(word) : [word]))
        .map((word, index) => (
          <Text
            key={index}
            color={toneColour(theme, word.tone ?? tone, on)}
            bold={word.bold ?? bold}
            italic={(word.tone ?? tone) === "aside"}
            underline={word.underline === true}
          >
            {word.text}
          </Text>
        ))}
    </>
  );
}
