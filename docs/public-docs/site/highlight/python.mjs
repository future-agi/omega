/**
 * @module highlight/python
 *
 * Python fences (`python`, `py`). Keywords are `t-k` (the soft keywords `match`, `case`
 * and `type` are left plain, because they are common names); `True`, `False`, `None`
 * and numbers `t-n`; strings with any prefix (`f"…"`, `rb'…'`) and triple quotes `t-s`
 * (an f-string's `{…}` is not lexed inside); `# comments` `t-c`; decorators, the names
 * after `def` and `class`, and called names `t-f`.
 */

import { Cursor, languageFrom, NUMBER, SPACE } from "./_scan.mjs";

const KEYWORDS = new Set(
  ("and as assert async await break class continue def del elif else except finally for from global if import in is " +
    "lambda nonlocal not or pass raise return try while with yield").split(" ")
);
const LITERALS = new Set(["True", "False", "None"]);

const STRING = /(?:[rRbBuUfF]{1,2})?(?:"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:[^"\\\n]|\\[\s\S])*"?|'(?:[^'\\\n]|\\[\s\S])*'?)/y;
const COMMENT = /#[^\n]*/y;
const DECORATOR = /@[\p{ID_Start}_][\p{ID_Continue}.]*/uy;
const IDENT = /[\p{ID_Start}_][\p{ID_Continue}]*/uy;
const IMAGINARY_NUMBER = new RegExp(`${NUMBER.source}[jJ]?`, "y");
const OPERATOR = /->|:=|\*\*=?|\/\/=?|[=!<>]=|<<=?|>>=?|[-+*/%&|^~<>@]=?|=/y;
const CALL_AFTER = /[ \t]*\(/y;
const NEWLINE = /\n/y;

function lexPython(code, tokens) {
  const cursor = new Cursor(code);
  let lineStart = true;
  let last = "";
  while (!cursor.done()) {
    let match;
    if ((match = cursor.eat(NEWLINE))) {
      tokens.push(null, match[0]);
      lineStart = true;
      continue;
    }
    if ((match = cursor.eat(SPACE))) {
      tokens.push(null, match[0]);
      continue;
    }
    const startOfLine = lineStart;
    lineStart = false;
    if ((match = cursor.eat(COMMENT))) tokens.push("t-c", match[0]);
    else if ((match = cursor.eat(STRING))) tokens.push("t-s", match[0]);
    else if (startOfLine && (match = cursor.eat(DECORATOR))) tokens.push("t-f", match[0]);
    else if ((match = cursor.eat(IDENT))) tokens.push(classify(match[0], cursor, last), match[0]);
    else if (/[\d.]/.test(code[cursor.pos]) && (match = cursor.eat(IMAGINARY_NUMBER))) tokens.push("t-n", match[0]);
    else if ((match = cursor.eat(OPERATOR))) tokens.push("t-o", match[0]);
    else {
      match = [cursor.char()];
      tokens.push(null, match[0]);
    }
    last = match[0];
  }
}

function classify(word, cursor, last) {
  if (last === "def" || last === "class") return "t-f";
  const called = cursor.peek(CALL_AFTER) !== null;
  if (last === ".") return called ? "t-f" : null;
  if (KEYWORDS.has(word)) return "t-k";
  if (LITERALS.has(word)) return "t-n";
  return called ? "t-f" : null;
}

export const language = languageFrom(["python", "py"], lexPython);
