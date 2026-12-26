import { createElement } from "react";
import { renderToString, Text } from "ink";
import { askedBackground } from "./background-question.js";
import type { ColourDepth } from "./readable-palette.js";
import type { MeasuredBackground } from "./terminal-background.js";
import { DEFAULT_TUI_THEME_NAME } from "./theme.js";

/**
 * How colours are drawn in this process, read from what Ink writes for one. The library under Ink picks the escape
 * code by rules of its own (TERM, COLORTERM, TERM_PROGRAM, FORCE_COLOR), and a second guess beside it could differ.
 * A process that draws no colour at all counts as 24-bit: there is nothing to correct.
 */
export function drawnColourDepth(): ColourDepth {
  const drawn = renderToString(createElement(Text, { color: "#4d9dff" }, "x"));
  if (drawn.includes("[38;5;")) return "ansi256";
  return drawn === "x" || drawn.includes("[38;2;") ? "truecolor" : "ansi16";
}

/**
 * What the terminal said about its background, for a theme that is drawn by it. A terminal with sixteen colours mixes
 * their shades itself, and some do not read on its own window. The default theme uses none of them where nothing is
 * known of the window, so there it stays with the terminal's own text colour, which reads in every window.
 */
export function answerFor(
  themeName: string | undefined,
  depth: () => ColourDepth = drawnColourDepth,
): MeasuredBackground | undefined {
  const answer = askedBackground()?.answer();
  if (answer === undefined) return undefined;
  const byDefault = (themeName ?? DEFAULT_TUI_THEME_NAME) === DEFAULT_TUI_THEME_NAME;
  return byDefault && depth() === "ansi16" ? undefined : answer;
}
