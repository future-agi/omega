/**
 * The signs for bold, italic and code in a line of an answer, read alike by everything that draws or measures it.
 *
 * A star is also a sign of its own: `2*3*4` and `10 * 5 * 2` are products, `x**2 + y**2` are powers, `*.js` and `(*a, *b)`
 * are code. So a pair of stars marks words only when it hugs them. A single star opens nothing behind a Latin letter, a
 * digit or a bracket. Two stars there open bold unless a digit follows them or the closing pair is followed by a letter or
 * digit, as in `2**n + 3**n`; `the 1**st** place` and `Hyper**T**ext` are bold. Scripts without spaces are no hindrance.
 */
const CODE = "`([^`]+)`";
/** Two stars that open bold text. */
export const BOLD_OPEN = String.raw`(?:(?<![A-Za-z0-9)\]])\*\*(?=\S)|(?<=[A-Za-z])\*\*(?=[A-Za-z]+\*\*)|\*\*(?=[^\s0-9*][^*]*\*\*(?![A-Za-z0-9(])))`;
const BOLD = String.raw`${BOLD_OPEN}([^*]+)(?<=\S)\*\*`;
const ITALIC = String.raw`(?<![A-Za-z0-9)\]*])\*(?=[^\s.*])([^*]+)(?<=\S)\*(?![A-Za-z0-9])`;

/** Groups: code, bold, italic. */
export const INLINE_MARKS = new RegExp(`${CODE}|${BOLD}|${ITALIC}`, "g");
/** Groups: a link's label and address, then code, bold, italic. */
export const INLINE_MARKS_AND_LINKS = new RegExp(
  String.raw`\[([^\]]+)\]\(([^)]+)\)|${CODE}|${BOLD}|${ITALIC}`,
  "g",
);
