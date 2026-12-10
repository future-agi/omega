// Reading JavaScript and TypeScript source as tokens, without running or importing it: one concern. Comments are
// skipped; strings, template literals (with their `${…}` parts) and regular expressions are single tokens, so a
// bracket or a name inside them is never taken for code. It is a reader for finding where code is, not a parser:
// what it cannot read (an unclosed string) ends the token list there, and the locator then finds less, never more.

export type TokenKind = "name" | "string" | "template" | "regex" | "number" | "punct";

export interface Token {
  readonly kind: TokenKind;
  /** The token's text as written; for a string, its value without quotes (escapes kept as written). */
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** The token begins a new line (only spaces and comments since the previous token's line). */
  readonly lineStart: boolean;
}

// Preserve the lexer's code-unit ranges without letting mutable RegExp methods classify identifiers.
const nameStart = (char: string) => {
  const code = char.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36 || code >= 192;
};
const namePart = (char: string) => nameStart(char) || (char >= "0" && char <= "9");
/** After these a `/` starts a regular expression, not a division. */
const REGEX_AFTER_PUNCT = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^", "=>"]);
const REGEX_AFTER_NAME = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);
const PUNCT = ["=>", "...", "?.", "??", "===", "!==", "==", "!=", "<=", ">=", "&&", "||"];

export function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  let newline = true;
  /** Brace depths at which a template literal's `${` part opened: its `}` resumes the template. */
  const templates: number[] = [];
  let depth = 0;
  const push = (kind: TokenKind, value: string, start: number, end: number) => {
    tokens.push({ kind, text: value, start, end, lineStart: newline });
    newline = false;
  };
  while (index < text.length) {
    const char = text[index]!;
    if (char === "\n") { newline = true; index += 1; continue; }
    if (char === " " || char === "\t" || char === "\r" || char === "\f" || char === "\v" || char === "﻿") { index += 1; continue; }
    if (char === "/" && text[index + 1] === "/") { const end = text.indexOf("\n", index); index = end < 0 ? text.length : end; continue; }
    if (char === "/" && text[index + 1] === "*") {
      const end = text.indexOf("*/", index + 2);
      if (end < 0) return tokens;
      if (text.slice(index, end).includes("\n")) newline = true;
      index = end + 2;
      continue;
    }
    const start = index;
    if (char === '"' || char === "'") {
      const end = closeQuote(text, index + 1, char);
      if (end < 0) return tokens;
      push("string", text.slice(start + 1, end), start, end + 1);
      index = end + 1;
      continue;
    }
    if (char === "`" || (char === "}" && templates.length > 0 && templates[templates.length - 1] === depth)) {
      if (char === "}") { templates.pop(); depth -= 1; }
      const end = templateEnd(text, index + 1);
      if (end.at < 0) return tokens;
      push("template", text.slice(start, end.at + 1), start, end.at + 1);
      index = end.at + 1;
      if (end.opensPart) { depth += 1; templates.push(depth); }
      continue;
    }
    if (char === "/" && regexAllowed(tokens[tokens.length - 1])) {
      const end = regexEnd(text, index + 1);
      if (end < 0) return tokens;
      push("regex", text.slice(start, end), start, end);
      index = end;
      continue;
    }
    if (nameStart(char)) {
      let end = index + 1;
      while (end < text.length && namePart(text[end]!)) end += 1;
      push("name", text.slice(start, end), start, end);
      index = end;
      continue;
    }
    if (/[0-9]/.test(char) || (char === "." && /[0-9]/.test(text[index + 1] ?? ""))) {
      let end = index + 1;
      while (end < text.length && /[0-9A-Za-z_.]/.test(text[end]!)) end += 1;
      push("number", text.slice(start, end), start, end);
      index = end;
      continue;
    }
    const long = PUNCT.find((item) => text.startsWith(item, index));
    const punct = long ?? char;
    if (punct === "{") depth += 1;
    if (punct === "}") depth -= 1;
    push("punct", punct, start, start + punct.length);
    index += punct.length;
  }
  return tokens;
}

function closeQuote(text: string, from: number, quote: string): number {
  for (let index = from; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === "\\") { index += 1; continue; }
    if (char === quote) return index;
    if (char === "\n") return -1;
  }
  return -1;
}

/** Where a template literal piece ends: its closing backtick, or the `{` of a `${` part (which `}` resumes). */
function templateEnd(text: string, from: number): { readonly at: number; readonly opensPart: boolean } {
  for (let index = from; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === "\\") { index += 1; continue; }
    if (char === "`") return { at: index, opensPart: false };
    if (char === "$" && text[index + 1] === "{") return { at: index + 1, opensPart: true };
  }
  return { at: -1, opensPart: false };
}

function regexAllowed(previous: Token | undefined): boolean {
  if (previous === undefined) return true;
  if (previous.kind === "punct") return REGEX_AFTER_PUNCT.has(previous.text);
  return previous.kind === "name" && REGEX_AFTER_NAME.has(previous.text);
}

function regexEnd(text: string, from: number): number {
  let inClass = false;
  for (let index = from; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === "\\") { index += 1; continue; }
    if (char === "\n") return -1;
    if (inClass) { if (char === "]") inClass = false; continue; }
    if (char === "[") { inClass = true; continue; }
    if (char === "/") {
      let end = index + 1;
      while (end < text.length && /[a-z]/i.test(text[end]!)) end += 1;
      return end;
    }
  }
  return -1;
}

const OPEN: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}" };

/** The index of the token closing the bracket at `open` (a `(`, `[` or `{` token), or -1. */
export function matchBracket(tokens: readonly Token[], open: number): number {
  const stack: string[] = [];
  for (let index = open; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind !== "punct") continue;
    if (OPEN[token.text] !== undefined) stack.push(OPEN[token.text]!);
    else if (token.text === ")" || token.text === "]" || token.text === "}") {
      if (stack.pop() !== token.text) return -1;
      if (stack.length === 0) return index;
    }
  }
  return -1;
}

/** Tokens a statement continues with on its next line (so a line break there does not end it). */
const CONTINUES = new Set([".", "?.", "(", "[", "+", "-", "*", "/", "%", "&&", "||", "??", "?", ":", ",", "=>", "===", "!==", "==", "!=", "<", ">"]);

/**
 * The index of the last token of the declaration whose initializer starts after `from` (the `=`): its `;` at depth 0,
 * or, with no semicolon, the token before the next line that does not continue the expression.
 */
export function statementEnd(tokens: readonly Token[], from: number): number {
  for (let index = from + 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.kind === "punct" && OPEN[token.text] !== undefined) {
      const close = matchBracket(tokens, index);
      if (close < 0) return -1;
      index = close;
      const next = tokens[close + 1];
      if (next === undefined) return close;
      if (next.kind === "punct" && next.text === ";") return close + 1;
      if (next.lineStart && !(next.kind === "punct" && CONTINUES.has(next.text))) return close;
      continue;
    }
    if (token.kind === "punct" && token.text === ";") return index;
    const next = tokens[index + 1];
    if (next === undefined) return index;
    if (next.lineStart && !(next.kind === "punct" && CONTINUES.has(next.text)) && !(token.kind === "punct" && CONTINUES.has(token.text))) return index;
  }
  return tokens.length - 1;
}
