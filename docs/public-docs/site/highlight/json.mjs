/**
 * @module highlight/json
 *
 * JSON fences (`json`, `jsonc`, `json5`): a string followed by `:` is a key (`t-p`),
 * other strings are `t-s`, numbers and `true`/`false`/`null` are `t-n`, and `//` or
 * `/* *\/` comments (JSONC) are `t-c`. Brackets, commas and colons stay plain.
 */

import { Cursor, languageFrom, NUMBER, SPACE } from "./_scan.mjs";

const STRING = /"(?:[^"\\\n]|\\[\s\S])*"?|'(?:[^'\\\n]|\\[\s\S])*'?/y;
const KEY_AFTER = /\s*:/y;
const SIGNED_NUMBER = new RegExp(`[-+]?${NUMBER.source}`, "y");
const LITERAL = /(?:true|false|null|NaN|-?Infinity)(?![\w$])/y;
const COMMENT = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/y;
const WORD = /[A-Za-z_$][\w$]*/y;
const NEWLINES = /\n+/y;

function lexJson(code, tokens) {
  const cursor = new Cursor(code);
  while (!cursor.done()) {
    let match;
    if ((match = cursor.eat(SPACE) ?? cursor.eat(NEWLINES))) tokens.push(null, match[0]);
    else if ((match = cursor.eat(STRING))) tokens.push(cursor.peek(KEY_AFTER) ? "t-p" : "t-s", match[0]);
    else if ((match = cursor.eat(COMMENT))) tokens.push("t-c", match[0]);
    else if ((match = cursor.eat(LITERAL) ?? cursor.eat(SIGNED_NUMBER))) tokens.push("t-n", match[0]);
    else if ((match = cursor.eat(WORD))) tokens.push(cursor.peek(KEY_AFTER) ? "t-p" : null, match[0]); // JSON5 bare key
    else tokens.push(null, cursor.char());
  }
}

export const language = languageFrom(["json", "jsonc", "json5"], lexJson);
