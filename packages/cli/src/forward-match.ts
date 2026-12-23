/**
 * Helpers for expressions that would read the rest of a long text again from every possible start.
 * The expression still decides every match. The caller only names the starts that can never become
 * one, so a check that says "maybe" too often costs time and never changes an answer.
 */

/**
 * Find the first place at or after `from` where `pattern` matches (Infinity when there is none).
 * Ask with rising positions only: the text is then read once. `pattern` needs the `g` flag.
 */
export function placeFinder(text: string, pattern: RegExp): (from: number) => number {
  let place = -1;
  return (from) => {
    if (place < from) {
      pattern.lastIndex = from;
      place = pattern.exec(text)?.index ?? Infinity;
    }
    return place;
  };
}

/**
 * The matches `text.matchAll(expression)` gives, for an expression that never matches empty text.
 * `starts` (`g` flag) finds every place where a match can begin, `expression` needs the `y` flag, and
 * `mayMatch` returns false only for a place where no match begins.
 */
export function* matchesFrom(
  text: string,
  starts: RegExp,
  expression: RegExp,
  mayMatch: (start: number) => boolean,
): Generator<RegExpExecArray, void> {
  let from = 0;
  for (;;) {
    starts.lastIndex = from;
    const start = starts.exec(text)?.index;
    if (start === undefined) return;
    expression.lastIndex = start;
    const match = mayMatch(start) ? expression.exec(text) : null;
    from = start + (match?.[0].length ?? 1);
    if (match !== null) yield match;
  }
}

/** `text` with every match replaced, as `text.replace` does with a global expression. */
export function replaceMatches(
  text: string,
  matches: Iterable<RegExpExecArray>,
  replacement: (match: RegExpExecArray) => string,
): string {
  let output = "";
  let kept = 0;
  for (const match of matches) {
    output += text.slice(kept, match.index) + replacement(match);
    kept = match.index + match[0].length;
  }
  return output + text.slice(kept);
}

/** Below this length reading a text again costs less than preparing the checks. */
export const SHORT_TEXT = 1024;

/**
 * `text.matchAll(expression)` for an expression with the `g` flag that never matches empty text. In a
 * long text the starts that `check` refuses are left out.
 */
export function matchesOf(
  text: string,
  expression: RegExp,
  starts: RegExp,
  check: (text: string) => (start: number) => boolean,
): Iterable<RegExpExecArray> {
  if (text.length < SHORT_TEXT) return text.matchAll(expression);
  const here = new RegExp(expression.source, expression.flags.replace("g", "y"));
  return matchesFrom(text, starts, here, check(text));
}

/** `text.replace(expression, replacement)`, with the same shortcut for a long text as `matchesOf`. */
export function replaceEach(
  text: string,
  expression: RegExp,
  starts: RegExp,
  check: (text: string) => (start: number) => boolean,
  replacement: "" | "$1" | "$2" | ((whole: string, ...groups: string[]) => string),
): string {
  if (text.length < SHORT_TEXT) {
    return typeof replacement === "string"
      ? text.replace(expression, replacement)
      : text.replace(expression, replacement);
  }
  return replaceMatches(text, matchesOf(text, expression, starts, check), (match) => {
    if (typeof replacement !== "string") return replacement(...(match as unknown as [string]));
    return replacement === "" ? "" : match[replacement === "$1" ? 1 : 2]!;
  });
}

/**
 * Whether the bracket at a place can open a link: the next `]` is followed by `(` and an address of at
 * least `shortest` characters that ends in `)`. `addressEnd` finds what an address cannot contain.
 */
export function linkCheck(
  text: string,
  addressEnd = /\)/g,
  shortest = 1,
): (open: number) => boolean {
  const labelEnd = placeFinder(text, /\]/g);
  const nextEnd = placeFinder(text, addressEnd);
  return (open) => {
    const address = labelEnd(open + 1) + 2;
    if (text[address - 1] !== "(") return false;
    const end = nextEnd(address);
    return text[end] === ")" && end >= address + shortest;
  };
}
