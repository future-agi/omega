/** What a part looks like on a real terminal screen, cell by cell, in the five ways that terminals show colours. For the tests of the parts. */
import { Terminal, type IBufferCell } from "@xterm/headless";
import { Box, renderToString } from "ink";
import type { ReactElement } from "react";
import { pageHasFrames } from "../../page.js";
import { contrastRatio, fixedColourHex } from "../../readable-palette.js";
import {
  onOwnGround,
  resolveTuiTheme,
  rolesOf,
  setAutoThemeBackground,
  setTuiColourDepth,
  type TuiTheme,
} from "../../theme.js";

export interface Cell {
  readonly sign: string;
  readonly colour: string | undefined;
  readonly fill: string | undefined;
  readonly bold: boolean;
  readonly underlined: boolean;
  readonly reversed: boolean;
}
export type Screen = readonly (readonly Cell[])[];

const hex = (value: number): string => `#${value.toString(16).padStart(6, "0")}`;
const colourOf = (cell: IBufferCell, which: "Fg" | "Bg"): string | undefined => {
  const value = cell[`get${which}Color`]();
  if (cell[`is${which}RGB`]()) return hex(value);
  return cell[`is${which}Palette`]() && value >= 16 ? fixedColourHex(value) : undefined;
};

export const painted = (node: ReactElement, columns: number): string =>
  renderToString(
    <Box flexDirection="column" width={columns}>
      {node}
    </Box>,
    { columns },
  );

export async function screenOfText(text: string, columns: number): Promise<Screen> {
  const rows = text.split("\n").length;
  const terminal = new Terminal({
    cols: columns,
    rows: Math.max(rows, 2),
    allowProposedApi: true,
    convertEol: true,
  });
  await new Promise<void>((resolve) => terminal.write(text, resolve));
  const { active } = terminal.buffer;
  if (active.length > Math.max(rows, 2))
    throw new Error(`a row is longer than the window of ${columns}`);
  const screen = Array.from({ length: rows }, (_row, y) =>
    Array.from({ length: columns }, (_cell, x): Cell => {
      const cell = active.getLine(y)!.getCell(x)!;
      return {
        sign: cell.getChars() || " ",
        colour: colourOf(cell, "Fg"),
        fill: colourOf(cell, "Bg"),
        bold: cell.isBold() !== 0,
        underlined: cell.isUnderline() !== 0,
        reversed: cell.isInverse() !== 0,
      };
    }),
  );
  terminal.dispose();
  return screen;
}
export const screenOf = (node: ReactElement, columns: number): Promise<Screen> =>
  screenOfText(painted(node, columns), columns);

export const wordsOf = (row: readonly Cell[] | undefined): string =>
  (row ?? [])
    .map(({ sign }) => sign)
    .join("")
    .trimEnd();

/** Every letter on a fill has at least 4.5 to 1 there. A bar is no word. */
export const tooFaint = (screen: Screen): readonly string[] =>
  screen.flat().flatMap(({ sign, colour, fill }) => {
    if (/[ ━─▄▀]/u.test(sign) || fill === undefined) return [];
    if (colour === undefined) return [`${sign} has the terminal's own colour on ${fill}`];
    const reached = contrastRatio(colour, fill);
    return reached < 4.5 ? [`${sign} ${colour} on ${fill}: ${reached.toFixed(2)}`] : [];
  });

/** How a terminal shows colours. `sixteen` is also one that does not say its background; `none` is NO_COLOR and `/theme plain`. */
export const MODES = [
  "dark",
  "light",
  "dark, 256 colours",
  "light, 256 colours",
  "sixteen",
  "none",
] as const;
export type Mode = (typeof MODES)[number];

/** The usual look as such a terminal draws it, from here on for everything that is laid out. */
export function lookIn(mode: Mode): TuiTheme {
  setTuiColourDepth(mode === "sixteen" ? "ansi16" : mode.includes("256") ? "ansi256" : "truecolor");
  setAutoThemeBackground(
    mode.startsWith("light") ? "light" : "dark",
    mode.startsWith("light") ? "#ffffff" : "#1e1e1e",
  );
  const theme = onOwnGround(resolveTuiTheme(mode === "none" ? "plain" : "auto"));
  pageHasFrames(!rolesOf(theme).hasSurfaces);
  return theme;
}

/** As before any of it, for the next test. */
export function forgetLook(): void {
  setTuiColourDepth("truecolor");
  setAutoThemeBackground(undefined);
  pageHasFrames(false);
}

/** Windows of these sizes: wide, ordinary, narrow and low, as narrow as a phone. */
export const WINDOWS = [
  [120, 40],
  [80, 30],
  [60, 20],
  [40, 24],
] as const;
