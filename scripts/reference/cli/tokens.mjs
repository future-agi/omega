/**
 * Tokenizing one usage line of CLI help.
 *
 * `omega run --spec <file> [--policy a|b] [--var k="v"]…` becomes top-level tokens; a bracketed
 * group `[...]` or `(...)` stays ONE token (its text kept whole) so the caller can recurse into it.
 * Quotes and angle brackets protect spaces. Nothing here knows about Omega.
 */

const OPEN = { "[": "]", "(": ")", "<": ">" };

/** Split on spaces that are not inside quotes, [] () or <>. */
export function splitTop(text) {
  const out = [];
  let current = "";
  const stack = [];
  let quote = null;
  for (const ch of text) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if ((ch === '"' || ch === "'") && (current === "" || /[=\s([]$/.test(current) || stack.length > 0)) {
      quote = ch;
      current += ch;
      continue;
    }
    if (OPEN[ch] && !(ch === "(" && /\S$/.test(current) && !/[|\s]$/.test(current))) {
      stack.push(OPEN[ch]);
      current += ch;
      continue;
    }
    if (stack.length > 0 && ch === stack[stack.length - 1]) {
      stack.pop();
      current += ch;
      continue;
    }
    if (/\s/.test(ch) && stack.length === 0) {
      if (current) out.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current) out.push(current);
  return out;
}

/** True for `[...]`, `[...]…` and `(...)` tokens; returns the inner text and whether it repeats. */
export function groupInner(token) {
  const repeat = /(…|\.\.\.)$/.test(token);
  const body = token.replace(/(…|\.\.\.)$/, "");
  const first = body[0];
  if ((first === "[" && body.endsWith("]")) || (first === "(" && body.endsWith(")"))) {
    return { inner: body.slice(1, -1), optional: first === "[", repeat };
  }
  return undefined;
}

/** Remove a trailing `(parenthetical note)` that explains a usage line, returning both parts. */
export function splitTrailingNote(line) {
  const match = /^(.*\S)\s{2,}(\(.*\)|[A-Za-z].*)$/.exec(line);
  return match ? { usage: match[1], note: match[2] } : { usage: line, note: "" };
}

/**
 * Split `--a x|--b y|--c` (or `--a | --b`) at top-level pipes that are followed by a flag, outside
 * brackets and quotes.
 */
export function splitFlagAlternatives(text) {
  const out = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      if (i === 0 || /[=\s([|]/.test(text[i - 1])) quote = ch;
    } else if ("[(<".includes(ch)) depth += 1;
    else if ("])>".includes(ch)) depth = Math.max(0, depth - 1);
    else if (ch === "|" && depth === 0 && /^\s*--?[A-Za-z]/.test(text.slice(i + 1))) {
      out.push(text.slice(start, i));
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}
