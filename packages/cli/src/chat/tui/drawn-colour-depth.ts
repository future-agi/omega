import { createElement } from "react";
import { renderToString, Text } from "ink";
import type { ColourDepth } from "./readable-palette.js";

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
