/**
 * The two signs that say who speaks, in the column two before the words. No name stands anywhere: what the person said begins with `❯`, on
 * a band of its own and in the box where they write; what Omega does or says begins with its star. Neither takes a row.
 */
import type { TuiTheme } from "../../theme.js";

/** Future AGI's star. One cell in every terminal: it is none of the signs that Unicode calls ambiguous. */
export const OMEGA_STAR = "✦";
/** The same star without its light, for a terminal without colours. */
export const EMPTY_STAR = "✧";
/** Before what the person says. Nothing that Omega writes can begin with it (`withoutMark`, page.ts). */
export const PERSON_MARK = "❯";

/** From this far between its strongest and its weakest part a colour is a hue, and not one more white, grey or black. */
const HUED_FROM = 60;
/**
 * The colour of `❯` before the person's words: the accent, or the colour that a theme or a skin has for the person. A near white, which most
 * themes have there, was meant for a name in letters; a sign in it says nothing.
 */
export function personTone(theme: TuiTheme): "you" | "accent" {
  const parts = /^#(..)(..)(..)$/u
    .exec(theme.userPrefix)
    ?.slice(1)
    .map((part) => Number.parseInt(part, 16));
  return parts !== undefined && Math.max(...parts) - Math.min(...parts) >= HUED_FROM
    ? "you"
    : "accent";
}
