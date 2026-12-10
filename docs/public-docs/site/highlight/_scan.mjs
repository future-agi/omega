/**
 * @module highlight/_scan
 *
 * What every highlighter in this directory shares: a cursor over the source, and a
 * token list that turns into HTML. Not registered itself (the `_` prefix).
 *
 * The contract of highlight/index.mjs is that the text of the HTML equals the source
 * byte for byte. The pieces here make that hold by construction:
 *
 *   - a `Cursor` only moves forward by what a match consumed, and `eat` never accepts an
 *     empty match, so a lexer loop that falls back to `cursor.char()` always terminates;
 *   - a lexer pushes every consumed chunk into `Tokens`, classed or not;
 *   - `Tokens.html()` escapes every chunk and never lets a `<span>` cross a newline, so
 *     the HTML can be cut into lines (for line numbers and notes) without unbalancing it.
 *
 * The classes a highlighter may use (styled by assets/css/61-code-tokens.css):
 *
 *   t-k  keyword            t-s  string, regex, heredoc body
 *   t-n  number, literal    t-c  comment
 *   t-f  function, command  t-p  property key, shell prompt
 *   t-o  operator           t-v  variable ($VAR, OMEGA_*, ${ } in templates, YAML anchor)
 *   t-fl flag (--name, -x)  t-add / t-del  added and removed diff lines
 */

import { escapeHtml } from "../lib/html.mjs";

/** The classes above; a highlighter that emits any other class is a bug (tests/code.test.mjs). */
export const TOKEN_CLASSES = ["t-k", "t-s", "t-n", "t-c", "t-f", "t-p", "t-o", "t-v", "t-fl", "t-add", "t-del"];

/** A forward-only position in `code`. Regexes passed in must be sticky (`y`). */
export class Cursor {
  constructor(code, pos = 0) {
    this.code = code;
    this.pos = pos;
  }

  done() {
    return this.pos >= this.code.length;
  }

  /** The match at the cursor (and move past it), or null. An empty match counts as none. */
  eat(re) {
    re.lastIndex = this.pos;
    const match = re.exec(this.code);
    if (!match || match[0] === "") return null;
    this.pos += match[0].length;
    return match;
  }

  /** The match at the cursor without moving, or null. */
  peek(re) {
    re.lastIndex = this.pos;
    return re.exec(this.code);
  }

  /** One character (a whole surrogate pair), consumed. */
  char() {
    const code = this.code.codePointAt(this.pos);
    const text = String.fromCodePoint(code);
    this.pos += text.length;
    return text;
  }

  /** The text from `pos` to the end of the current line (not the newline). */
  restOfLine() {
    const end = this.code.indexOf("\n", this.pos);
    const text = this.code.slice(this.pos, end < 0 ? this.code.length : end);
    this.pos += text.length;
    return text;
  }

  /** The source between `from` and the cursor. */
  since(from) {
    return this.code.slice(from, this.pos);
  }
}

/** The tokens of one block, in source order. Adjacent tokens of one class merge. */
export class Tokens {
  constructor() {
    this.list = [];
  }

  /** Add `text` with `cls` (null for plain text). Empty text adds nothing. */
  push(cls, text) {
    if (!text) return;
    const last = this.list[this.list.length - 1];
    if (last && last[0] === cls) last[1] += text;
    else this.list.push([cls ?? null, text]);
  }

  /** The concatenated source text (equals the input when the lexer is correct). */
  text() {
    return this.list.map((token) => token[1]).join("");
  }

  /** Escaped HTML; a classed token that spans lines is closed and reopened around each "\n". */
  html() {
    return this.list
      .map(([cls, text]) => {
        if (!cls) return escapeHtml(text);
        return text
          .split("\n")
          .map((part) => (part === "" ? "" : `<span class="${cls}">${escapeHtml(part)}</span>`))
          .join("\n");
      })
      .join("");
  }
}

/** A `language` for highlight/index.mjs from a lexer `(code, tokens) => void`. */
export function languageFrom(names, lex) {
  return {
    names,
    highlight(code) {
      const tokens = new Tokens();
      lex(code, tokens);
      return tokens.html();
    }
  };
}

/** Sticky regexes shared by more than one lexer. NUMBER has no sign: a lexer that wants one adds it. */
export const NUMBER = /(?:0[xX][\da-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*(?:\.\d[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?)n?/y;
export const SPACE = /[ \t\r\f\v]+/y;
export const NEWLINE = /\n/y;
