/**
 * @module highlight/_js
 *
 * The JavaScript and TypeScript lexer, shared by highlight/javascript.mjs and
 * highlight/typescript.mjs (TypeScript adds its type keywords). Hand-written, no
 * dependencies, and deliberately small; it does not parse, it classifies:
 *
 *   - comments (`//`, `/* *\/`, a `#!` first line), strings, and template literals with
 *     `${ }` holes lexed as code (nested to any depth);
 *   - a regex literal where a value cannot stand (after `(`, `=`, `return`, …), else `/`
 *     is division;
 *   - an identifier is a property key before `:` in an object or type literal, a
 *     function where it is called or declared, a keyword, a literal, or plain;
 *   - `.name` is plain unless it is called (`.map(` is a function);
 *   - no JSX: `<Foo />` reads as operators and names.
 *
 * Whatever it cannot classify is pushed as plain text, so the output text always equals
 * the input (see highlight/_scan.mjs).
 */

import { Cursor, NUMBER, SPACE } from "./_scan.mjs";

const JS_KEYWORDS =
  "as async await break case catch class const continue debugger default delete do else export extends finally for from " +
  "function if import in instanceof let new of return static super switch this throw try typeof var void while with yield";
const TS_KEYWORDS =
  "abstract any asserts bigint boolean declare enum implements infer interface is keyof namespace never number object " +
  "override private protected public readonly satisfies string symbol type unique unknown";

export const JS_WORDS = new Set(JS_KEYWORDS.split(" "));
export const TS_WORDS = new Set([...JS_WORDS, ...TS_KEYWORDS.split(" ")]);

const LITERALS = new Set(["true", "false", "null", "undefined", "NaN", "Infinity"]);
/** Keywords whose next identifier is a declared or constructed name (class Foo, new Bar). */
const NAME_NEXT = new Set(["class", "function", "new", "extends", "implements", "interface", "type", "enum", "namespace"]);
/** Keywords that are values, so `/` after them divides. */
const VALUE_WORDS = new Set(["this", "super"]);

const IDENT = /[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*/uy;
const PRIVATE = /#[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*/uy;
const DECORATOR = /@[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D.]*/uy;
const LINE_COMMENT = /\/\/[^\n]*/y;
const BLOCK_COMMENT = /\/\*[\s\S]*?(?:\*\/|$)/y;
const STRING = /'(?:[^'\\\n]|\\[\s\S])*'?|"(?:[^"\\\n]|\\[\s\S])*"?/y;
const TEMPLATE_TEXT = /(?:[^`\\$]|\\[\s\S]|\$(?!\{))+/y;
const REGEX = /\/(?![*/])(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[dgimsuyv]*/y;
const OPERATOR = /=>|\.\.\.|\?\?=?|\?\.(?!\d)|[=!]==?|\*\*=?|&&=?|\|\|=?|<<=?|>>>?=?|[-+*%&|^~!?:<>/]=?|=/y;
/** After an identifier: optional spaces, an optional `?`, then `:` that is not `::`. */
const KEY_AFTER = /[ \t]*\??:(?!:)/y;
const CALL_AFTER = /[ \t]*(?:\?\.)?\(/y;

/**
 * Lex `code` as JavaScript (or TypeScript, with `words` = TS_WORDS) into `tokens`.
 *
 * @param {string} code
 * @param {import("./_scan.mjs").Tokens} tokens
 * @param {Set<string>} words  the keywords
 */
export function lexScript(code, tokens, words) {
  const cursor = new Cursor(code);
  if (code.startsWith("#!")) tokens.push("t-c", cursor.restOfLine());
  lexCode(cursor, tokens, words, false);
}

/**
 * Lex code until the end, or, inside a template hole (`inHole`), until the `}` that
 * closes it (consumed and pushed as `t-v`).
 */
function lexCode(cursor, tokens, words, inHole) {
  const code = cursor.code;
  const brackets = []; // open "{", "(", "[" in this hole or file
  let valueBefore = false; // the last significant token was a value, so "/" divides
  let last = ""; // the last significant token's text
  let lineStart = true; // only whitespace so far on this line
  let nameNext = false; // the previous keyword introduces a name

  while (!cursor.done()) {
    const ch = code[cursor.pos];
    if (ch === "\n") {
      tokens.push(null, "\n");
      cursor.pos += 1;
      lineStart = true;
      continue;
    }
    let match = cursor.eat(SPACE);
    if (match) {
      tokens.push(null, match[0]);
      continue;
    }
    const startOfLine = lineStart;
    lineStart = false;

    if ((match = cursor.eat(LINE_COMMENT) ?? cursor.eat(BLOCK_COMMENT))) {
      tokens.push("t-c", match[0]);
      continue;
    }
    if ((match = cursor.eat(STRING))) {
      tokens.push(keyAfter(cursor, brackets, last, startOfLine) ? "t-p" : "t-s", match[0]);
      ({ valueBefore, last, nameNext } = { valueBefore: true, last: match[0], nameNext: false });
      continue;
    }
    if (ch === "`") {
      lexTemplate(cursor, tokens, words);
      ({ valueBefore, last, nameNext } = { valueBefore: true, last: "`", nameNext: false });
      continue;
    }
    if ((match = cursor.eat(IDENT))) {
      const word = match[0];
      const cls = classify(word, cursor, words, { brackets, last, startOfLine, nameNext });
      tokens.push(cls, word);
      nameNext = cls === "t-k" && NAME_NEXT.has(word);
      valueBefore = cls !== "t-k" || VALUE_WORDS.has(word);
      last = word;
      continue;
    }
    if (/\d/.test(ch) || (ch === "." && /\d/.test(code[cursor.pos + 1] ?? ""))) {
      match = cursor.eat(NUMBER);
      if (match) {
        tokens.push("t-n", match[0]);
        ({ valueBefore, last, nameNext } = { valueBefore: true, last: match[0], nameNext: false });
        continue;
      }
    }
    if ((match = cursor.eat(PRIVATE))) {
      tokens.push(null, match[0]);
      ({ valueBefore, last, nameNext } = { valueBefore: true, last: match[0], nameNext: false });
      continue;
    }
    if ((match = cursor.eat(DECORATOR))) {
      tokens.push("t-f", match[0]);
      ({ valueBefore, last, nameNext } = { valueBefore: false, last: match[0], nameNext: false });
      continue;
    }
    nameNext = false;
    if (ch === "{" || ch === "(" || ch === "[") {
      brackets.push(ch);
      tokens.push(null, cursor.char());
      valueBefore = false;
      last = ch;
      continue;
    }
    if (ch === "}" || ch === ")" || ch === "]") {
      if (ch === "}" && inHole && brackets.length === 0) {
        tokens.push("t-v", cursor.char());
        return;
      }
      brackets.pop();
      tokens.push(null, cursor.char());
      valueBefore = true;
      last = ch;
      continue;
    }
    if (ch === "." && code[cursor.pos + 1] !== ".") {
      tokens.push(null, cursor.char());
      valueBefore = false;
      last = ".";
      continue;
    }
    if (ch === "," || ch === ";") {
      tokens.push(null, cursor.char());
      valueBefore = false;
      last = ch;
      continue;
    }
    if (ch === "/" && !valueBefore && (match = cursor.eat(REGEX))) {
      tokens.push("t-s", match[0]);
      valueBefore = true;
      last = match[0];
      continue;
    }
    if ((match = cursor.eat(OPERATOR))) {
      tokens.push("t-o", match[0]);
      valueBefore = false;
      last = match[0];
      continue;
    }
    tokens.push(null, cursor.char());
    valueBefore = false;
    last = ch;
  }
}

/** A template literal from its opening backtick; `${ }` holes are lexed as code. */
function lexTemplate(cursor, tokens, words) {
  const code = cursor.code;
  tokens.push("t-s", cursor.char());
  while (!cursor.done()) {
    const match = cursor.eat(TEMPLATE_TEXT);
    if (match) {
      tokens.push("t-s", match[0]);
      continue;
    }
    if (code[cursor.pos] === "`") {
      tokens.push("t-s", cursor.char());
      return;
    }
    if (code.startsWith("${", cursor.pos)) {
      tokens.push("t-v", "${");
      cursor.pos += 2;
      lexCode(cursor, tokens, words, true);
      continue;
    }
    tokens.push("t-s", cursor.char()); // a lone backslash at the very end
  }
}

/** Is the token just consumed a key (`name:` or `"name":`) in an object or type literal? */
function keyAfter(cursor, brackets, last, startOfLine) {
  const inner = brackets[brackets.length - 1];
  if (inner !== undefined && inner !== "{") return false;
  if (!(startOfLine || last === "{" || last === ",")) return false;
  return cursor.peek(KEY_AFTER) !== null;
}

function classify(word, cursor, words, { brackets, last, startOfLine, nameNext }) {
  const called = cursor.peek(CALL_AFTER) !== null;
  if (last === "." || last === "?.") return called ? "t-f" : null;
  const keyword = words.has(word);
  // `default:` and `case x:` at the start of a line are a switch, not an object key.
  if (!(keyword && startOfLine && (word === "default" || word === "case")) && keyAfter(cursor, brackets, last, startOfLine)) {
    return "t-p";
  }
  if (nameNext && !keyword) return "t-f";
  if (keyword) return "t-k";
  if (LITERALS.has(word)) return "t-n";
  return called ? "t-f" : null;
}
