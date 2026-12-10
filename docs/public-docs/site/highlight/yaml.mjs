/**
 * @module highlight/yaml
 *
 * YAML fences (`yaml`, `yml`), line by line. A mapping key is `t-p`; `# comments` (at a
 * line start or after a space) `t-c`; quoted scalars `t-s`; numbers, booleans and null
 * `t-n`; anchors and aliases (`&base`, `*base`) `t-v`; tags (`!Ref`) `t-k`; list dashes,
 * document markers and block-scalar indicators (`|`, `>-`) `t-o`. The lines of a block
 * scalar are `t-s`. Plain scalars stay plain.
 */

import { Cursor, languageFrom, SPACE } from "./_scan.mjs";

const KEY = /(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\n]|'')*'|[^\s#'"{}[\],&*!|>%@`:-][^\n#]*?|-[^\s#][^\n#]*?|[^\s#'"{}[\],&*!|>%@`][^\n#]*?)(?=[ \t]*:(?:[ \t]|$))/y;
const DASH = /-(?=[ \t]|$)/y;
const DOCUMENT = /(?:---|\.\.\.)(?=[ \t]|$)/y;
const COMMENT = /#[^\n]*/y;
const QUOTED = /"(?:[^"\\\n]|\\.)*"?|'(?:[^'\n]|'')*'?/y;
const ANCHOR = /[&*][^\s,[\]{}]+/y;
const TAG = /![^\s,[\]{}]*/y;
const BLOCK_SCALAR = /[|>][-+0-9]*(?=[ \t]*(?:#|$))/y;
const SCALAR = /[^\s#,[\]{}]+(?:[ \t]+[^\s#,[\]{}]+)*/y;
const LITERAL = /^(?:true|false|yes|no|on|off|null|~|[-+]?(?:\d[\d_]*(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?|0x[\da-fA-F]+|0o[0-7]+|[-+]?\.inf|\.nan)$/i;

function lexYaml(code, tokens) {
  let blockIndent = -1; // inside a block scalar, the indent of the line that opened it
  code.split("\n").forEach((line, index) => {
    if (index > 0) tokens.push(null, "\n");
    const indent = /^[ \t]*/.exec(line)[0].length;
    if (blockIndent >= 0 && (line.trim() === "" || indent > blockIndent)) return tokens.push("t-s", line);
    blockIndent = -1;
    if (lexLine(line, tokens)) blockIndent = indent;
  });
}

/** One line outside a block scalar; true when it opens one. */
function lexLine(line, tokens) {
  const cursor = new Cursor(line);
  let opensBlock = false;
  let match;
  if ((match = cursor.eat(SPACE))) tokens.push(null, match[0]);
  if ((match = cursor.eat(DOCUMENT))) tokens.push("t-o", match[0]);
  for (;;) {
    if ((match = cursor.eat(DASH))) tokens.push("t-o", match[0]);
    else break;
    if ((match = cursor.eat(SPACE))) tokens.push(null, match[0]);
  }
  if ((match = cursor.eat(KEY))) {
    tokens.push("t-p", match[0]);
    match = cursor.eat(/[ \t]*:/y);
    tokens.push(null, match[0]);
  }
  let wordStart = true;
  while (!cursor.done()) {
    if ((match = cursor.eat(SPACE))) {
      tokens.push(null, match[0]);
      wordStart = true;
      continue;
    }
    const start = wordStart;
    wordStart = false;
    if (start && (match = cursor.eat(COMMENT))) tokens.push("t-c", match[0]);
    else if ((match = cursor.eat(QUOTED))) tokens.push("t-s", match[0]);
    else if (start && (match = cursor.eat(ANCHOR))) tokens.push("t-v", match[0]);
    else if (start && (match = cursor.eat(TAG))) tokens.push("t-k", match[0]);
    else if (start && (match = cursor.eat(BLOCK_SCALAR))) {
      tokens.push("t-o", match[0]);
      opensBlock = true;
    } else if ((match = cursor.eat(SCALAR))) tokens.push(LITERAL.test(match[0]) ? "t-n" : null, match[0]);
    else {
      tokens.push(null, cursor.char());
      wordStart = true; // after `,` `[` `{` a new scalar starts
    }
  }
  return opensBlock;
}

export const language = languageFrom(["yaml", "yml"], lexYaml);
