/**
 * @module name-patterns
 *
 * Whether a name is like a pattern with `*` and `?`, as the options of `find`, `grep` and `tar` take them. Programs differ in what
 * else they allow, so a pattern with brackets, braces or a `\` is not certain either way.
 */

/** A pattern whose meaning is not certain here; an empty one stands for a word that the line does not tell. */
export const isUncertain = (pattern: string): boolean =>
  pattern === "" || pattern.length > 1_024 || /[[\]{}\\]/.test(pattern);

/** `*` stands for any text, also for one with a `/`. Each step goes on in `text`, or back to the last `*`, so the time is bounded. */
function isLike(pattern: string, text: string): boolean {
  let inPattern = 0;
  let inText = 0;
  let star = -1;
  let from = 0;
  while (inText < text.length) {
    const sign = pattern[inPattern];
    if (sign === "*") {
      star = inPattern;
      from = inText;
      inPattern += 1;
    } else if (sign !== undefined && (sign === "?" || sign === text[inText])) {
      inPattern += 1;
      inText += 1;
    } else if (star >= 0) {
      inPattern = star + 1;
      from += 1;
      inText = from;
    } else return false;
  }
  while (pattern[inPattern] === "*") inPattern += 1;
  return inPattern === pattern.length;
}

/** Whether `text` is like `pattern` for every program. */
export const isSurelyLike = (pattern: string, text: string): boolean =>
  !isUncertain(pattern) && isLike(pattern, text);

/** Whether `text` may be like `pattern` for one of them; some take no notice of large and small letters. */
export const mayBeLike = (pattern: string, text: string): boolean =>
  isUncertain(pattern) || isLike(pattern.toLowerCase(), text.toLowerCase());
